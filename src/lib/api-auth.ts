import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { decideAccess } from "@/lib/access";

export function getUserScopedSupabase(request: Request) {
  const projectUrl = process.env["SUPABASE_URL"];
  const publishableKey = process.env["SUPABASE_PUBLISHABLE_KEY"];
  if (!projectUrl || !publishableKey) {
    throw new Error("Missing backend configuration.");
  }

  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token || token.split(".").length !== 3) {
    return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) } as const;
  }

  const fetchWithUserToken: typeof fetch = (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    if (
      publishableKey.startsWith("sb_") &&
      headers.get("Authorization") === `Bearer ${publishableKey}`
    ) {
      headers.delete("Authorization");
    }
    headers.set("apikey", publishableKey);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };

  const supabase = createClient<Database>(projectUrl, publishableKey, {
    global: { fetch: fetchWithUserToken },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });

  return { supabase, token } as const;
}

export async function assertAppOwner(
  supabase: ReturnType<typeof createClient<Database>>,
  email: string
) {
  const { data: settings, error } = await supabase
    .from("app_settings")
    .select("owner_email")
    .eq("id", true)
    .maybeSingle();
  if (error || !settings) return false;

  const decision = decideAccess(settings.owner_email, email);
  if (!decision.allowed) return false;
  if (!decision.shouldClaim) return true;

  const { data: claimed, error: claimError } = await supabase
    .from("app_settings")
    .update({ owner_email: email })
    .eq("id", true)
    .is("owner_email", null)
    .select("id")
    .maybeSingle();
  return !claimError && claimed !== null;
}