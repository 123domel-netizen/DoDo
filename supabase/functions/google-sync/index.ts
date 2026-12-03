// Synchronizacja Kalendarza Google.
// Klient woła z sesją: status | preview | execute | push | disconnect.
// Cron woła bez sesji, nagłówkiem x-google-cron-secret, body { action: "cron" }.
// Cron w bazie nie jest zakładany tą migracją — funkcja i tak obsługuje tylko
// użytkowników z cron_enabled po czystym przebiegu.
//
// verify_jwt = false, bo cron i klient dzielą wejście. Sesję sprawdzamy sami.

import { corsPreflight, json } from "../_shared/cors.ts";
import { redactSecrets } from "../_shared/googleCrypto.ts";
import {
  disconnectGoogle,
  googleStatus,
  pushGoogleItems,
  runGoogleSync,
  syncCronUsers,
} from "../_shared/googleSyncEngine.ts";
import { AuthError, createServiceClient, createUserClient } from "../_shared/supabase.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return corsPreflight();
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const body = await req.json().catch(() => ({}));
  const admin = createServiceClient();

  if (body.action === "cron") {
    const secret = req.headers.get("x-google-cron-secret");
    const expected = Deno.env.get("GOOGLE_CRON_SECRET") ?? "";
    if (!expected || secret !== expected) return json({ error: "forbidden" }, 403);
    const result = await syncCronUsers(admin);
    return json({ ok: true, ...result });
  }

  try {
    const { userId, supabase } = await createUserClient(req);
    if (body.action === "status") return json(await googleStatus(admin, userId));
    if (body.action === "disconnect") {
      await disconnectGoogle(admin, userId);
      return json({ ok: true });
    }
    if (body.action === "preview") return json(await runGoogleSync(admin, userId, "preview"));
    if (body.action === "execute") return json(await runGoogleSync(admin, userId, "execute"));
    if (body.action === "push") {
      const itemIds = Array.isArray(body.itemIds) ? body.itemIds.filter((id: unknown) => typeof id === "string") : [];
      return json(await pushGoogleItems(admin, userId, itemIds));
    }
    if (body.action === "hide-guest-event") {
      const itemId = typeof body.itemId === "string" ? body.itemId : "";
      const { data, error } = await supabase.rpc("hide_google_guest_event", { p_item_id: itemId });
      if (error) return json({ ok: false, error: error.message }, 400);
      return json(data ?? { ok: false, error: "hide_failed" });
    }
    return json({ error: "unknown_action" }, 400);
  } catch (error) {
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    return json({ error: redactSecrets(error instanceof Error ? error.message : "sync_failed") }, 500);
  }
});
