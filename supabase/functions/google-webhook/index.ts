// Webhook Google Calendar. Uznaje tylko channel id zapisany przy użytkowniku.
// Nie czyta user id z ciała żądania.
// verify_jwt = false — Google nie wysyła sesji Supabase.

import { redactSecrets } from "../_shared/googleCrypto.ts";
import { syncByChannel } from "../_shared/googleSyncEngine.ts";
import { createServiceClient } from "../_shared/supabase.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok", { status: 200 });
  const channelId = req.headers.get("x-goog-channel-id");
  const resourceId = req.headers.get("x-goog-resource-id");
  const channelToken = req.headers.get("x-goog-channel-token");
  if (!channelId || !resourceId || !channelToken) return new Response("ok", { status: 200 });
  try {
    await syncByChannel(createServiceClient(), channelId, resourceId, channelToken);
  } catch (error) {
    console.error(
      "[google-webhook]",
      redactSecrets(error instanceof Error ? error.message : String(error)),
    );
  }
  return new Response("ok", { status: 200 });
});
