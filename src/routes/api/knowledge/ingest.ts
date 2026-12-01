import { generateEmbeddings } from "@lovable.dev/ai-gateway";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertAppOwner, getUserScopedSupabase } from "@/lib/api-auth";
import {
  chunkDocumentSections,
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
  MAX_EXTRACTED_CHARACTERS,
  serializeEmbeddingVector,
  SUPPORTED_DOCUMENT_EXTENSIONS,
  type DocumentSection,
} from "@/lib/knowledge";

const EMBEDDING_MODEL = "google/gemini-embedding-2" as const;
const sectionSchema = z.object({
  content: z.string().max(MAX_EXTRACTED_CHARACTERS),
  metadata: z.record(z.string(), z.union([z.string().max(500), z.number()])),
});

const ingestSchema = z
  .object({
    sourceId: z.string().uuid(),
    storagePath: z.string().min(1).max(1024),
    fileName: z
      .string()
      .min(1)
      .max(255)
      .refine(
        (name) =>
          name.trim().length > 0 && !name.includes("/") && !name.includes("\\")
      ),
    contentType: z.string().max(255),
    sections: z.array(sectionSchema).min(1).max(500),
  })
  .superRefine((body, context) => {
    const totalCharacters = body.sections.reduce(
      (total, section) => total + section.content.length,
      0
    );
    if (totalCharacters > MAX_EXTRACTED_CHARACTERS) {
      context.addIssue({
        code: "custom",
        message: "Document text exceeds the processing limit.",
      });
    }
  });

export const Route = createFileRoute("/api/knowledge/ingest")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let auth;
        try {
          auth = getUserScopedSupabase(request);
        } catch {
          return Response.json({ error: "Server misconfigured." }, { status: 500 });
        }
        if ("error" in auth) return auth.error;

        const { supabase, token } = auth;
        const { data: claimsData } = await supabase.auth.getClaims(token);
        const claims = (claimsData?.claims ?? {}) as Record<string, unknown>;
        const userId = claims["sub"];
        const email = claims["email"];
        if (typeof userId !== "string" || typeof email !== "string") {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        if (!(await assertAppOwner(supabase, email))) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const parsed = ingestSchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) {
          return Response.json({ error: "Invalid document submission." }, { status: 400 });
        }

        const body = parsed.data;
        const lowerName = body.fileName.toLowerCase();
        const supported = SUPPORTED_DOCUMENT_EXTENSIONS.some((extension) =>
          lowerName.endsWith(extension)
        );
        const safeName = body.fileName.replaceAll("/", "_");
        if (
          !supported ||
          body.storagePath !== `${userId}/${body.sourceId}/${safeName}`
        ) {
          return Response.json({ error: "Unsupported document." }, { status: 400 });
        }

        const sections = body.sections as DocumentSection[];
        const chunks = chunkDocumentSections(sections);
        if (chunks.length === 0) {
          return Response.json({ error: "No readable text was found." }, { status: 400 });
        }

        const { error: sourceError } = await supabase
          .from("knowledge_sources")
          .upsert(
            {
              id: body.sourceId,
              user_id: userId,
              file_name: body.fileName,
              content_type: body.contentType,
              storage_path: body.storagePath,
              status: "processing",
              processing_error: null,
              enabled: true,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "id" }
          );
        if (sourceError) {
          return Response.json({ error: "The document could not be saved." }, { status: 500 });
        }

        try {
          const { error: deleteError } = await supabase
            .from("knowledge_chunks")
            .delete()
            .eq("source_id", body.sourceId);
          if (deleteError) throw deleteError;

          const embeddings: string[] = [];
          for (let offset = 0; offset < chunks.length; offset += 40) {
            const batch = chunks.slice(offset, offset + 40);
            const result = await generateEmbeddings({
              model: EMBEDDING_MODEL,
              input: batch.map((chunk) => chunk.content),
              dimensions: KNOWLEDGE_EMBEDDING_DIMENSIONS,
              encoding_format: "float",
              user: userId,
            });
            for (const item of result.data) {
              embeddings.push(serializeEmbeddingVector(item.embedding));
            }
          }
          if (embeddings.length !== chunks.length) {
            throw new Error("The embedding service returned an incomplete result.");
          }

          const rows = chunks.map((chunk, index) => {
            const embedding = embeddings[index];
            if (!embedding) throw new Error("A document chunk is missing its embedding.");
            return {
              user_id: userId,
              source_id: body.sourceId,
              content: chunk.content,
              embedding,
              file_name: body.fileName,
              metadata: chunk.metadata,
              chunk_order: chunk.chunkOrder,
            };
          });
          const { error: chunkError } = await supabase
            .from("knowledge_chunks")
            .insert(rows);
          if (chunkError) throw chunkError;

          const { error: readyError } = await supabase
            .from("knowledge_sources")
            .update({ status: "ready", processing_error: null, updated_at: new Date().toISOString() })
            .eq("id", body.sourceId);
          if (readyError) throw readyError;

          return Response.json({ sourceId: body.sourceId, chunkCount: rows.length });
        } catch {
          await supabase
            .from("knowledge_sources")
            .update({
              status: "error",
              processing_error: "Document processing failed.",
              updated_at: new Date().toISOString(),
            })
            .eq("id", body.sourceId);
          console.error("[knowledge ingest] document processing failed");
          return Response.json(
            { error: "Document processing failed. Try attaching it again." },
            { status: 500 }
          );
        }
      },
    },
  },
});