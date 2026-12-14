// Połączenie konta Google Calendar.
// POST { action: "start" } z sesją użytkownika → adres zgody.
// GET ?code&state — powrót z Google, bez JWT (weryfikacja po state).
//
// Sekrety: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_TOKEN_ENCRYPTION_KEY,
// opcjonalnie GOOGLE_OAUTH_REDIRECT_URL i GOOGLE_APP_URL.

import { corsPreflight, json } from "../_shared/cors.ts";
import { encryptSecret } from "../_shared/googleCrypto.ts";
import { exchangeAuthCode, fetchGoogleEmail } from "../_shared/googleApi.ts";
import { AuthError, createServiceClient, createUserClient } from "../_shared/supabase.ts";

const SCOPE = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");

function redirectUri(): string {
  const configured = Deno.env.get("GOOGLE_OAUTH_REDIRECT_URL");
  if (configured) return configured;
  const base = Deno.env.get("SUPABASE_URL") ?? "";
  return `${base}/functions/v1/google-oauth`;
}

function appUrl(result: "connected" | "error"): string {
  const base = Deno.env.get("GOOGLE_APP_URL") ?? "https://dodo-c39.pages.dev";
  const url = new URL(base);
  url.searchParams.set("google", result);
  return url.toString();
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return corsPreflight();
  const url = new URL(req.url);
  if (req.method === "GET") return handleCallback(url);

  try {
    const { userId } = await createUserClient(req);
    const body = await req.json().catch(() => ({}));
    if (body.action !== "start") return json({ error: "unknown_action" }, 400);
    const admin = createServiceClient();
    const state = crypto.randomUUID();
    const { error } = await admin.from("google_oauth_states").insert({
      state_token: state,
      user_id: userId,
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    });
    if (error) return json({ error: error.message }, 500);
    const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    auth.searchParams.set("client_id", Deno.env.get("GOOGLE_CLIENT_ID") ?? "");
    auth.searchParams.set("redirect_uri", redirectUri());
    auth.searchParams.set("response_type", "code");
    auth.searchParams.set("scope", SCOPE);
    auth.searchParams.set("access_type", "offline");
    auth.searchParams.set("prompt", "consent");
    auth.searchParams.set("include_granted_scopes", "true");
    auth.searchParams.set("state", state);
    return json({ url: auth.toString() });
  } catch (error) {
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    return json({ error: error instanceof Error ? error.message : "oauth_failed" }, 500);
  }
});

async function handleCallback(url: URL): Promise<Response> {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return Response.redirect(appUrl("error"), 302);
  const admin = createServiceClient();
  const { data: row } = await admin
    .from("google_oauth_states")
    .select("*")
    .eq("state_token", state)
    .maybeSingle();
  await admin.from("google_oauth_states").delete().eq("state_token", state);
  if (!row || new Date(row.expires_at).getTime() < Date.now()) {
    return Response.redirect(appUrl("error"), 302);
  }
  try {
    const tokens = await exchangeAuthCode(code, redirectUri());
    const email = await fetchGoogleEmail(tokens.accessToken);
    const encrypted = await encryptSecret(tokens.refreshToken);
    const now = new Date().toISOString();
    const { data: existing } = await admin
      .from("google_accounts")
      .select("id, google_email")
      .eq("user_id", row.user_id)
      .maybeSingle();
    let accountId = existing?.id as string | undefined;
    if (!existing || existing.google_email !== email) {
      if (existing) await admin.from("google_accounts").delete().eq("user_id", row.user_id);
      accountId = crypto.randomUUID();
    }
    const { error } = await admin.from("google_accounts").upsert({
      id: accountId,
      user_id: row.user_id,
      google_email: email,
      refresh_token_encrypted: encrypted,
      access_token: await encryptSecret(tokens.accessToken),
      access_token_expires_at: tokens.expiresAt,
      scopes: SCOPE.split(" "),
      connected_at: now,
      updated_at: now,
    });
    if (error) return Response.redirect(appUrl("error"), 302);
    await admin.from("google_sync_settings").upsert({
      user_id: row.user_id,
      calendar_enabled: true,
      tasks_enabled: false,
      calendar_id: "primary",
      updated_at: now,
    });
    await admin.from("google_sync_state").upsert({
      user_id: row.user_id,
      cron_enabled: false,
      verify_passed: false,
      last_sync_error: null,
      last_run_stop: null,
      updated_at: now,
    });
    return Response.redirect(appUrl("connected"), 302);
  } catch {
    return Response.redirect(appUrl("error"), 302);
  }
}
