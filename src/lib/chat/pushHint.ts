/** Identyfikatory z payloadu Web Push. Bez zależności, żeby mógł je czytać service worker. */

export interface ChatPushHint {
  conversationId: string;
  messageId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asUuid(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
}

function conversationIdFromUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const match = url.match(/#\/czat\/([0-9a-f-]{36})/i);
  return match ? asUuid(match[1]) : null;
}

/** Rozmowa czatu z pusha. Adres tablicy nie jest rozmową czatu. */
export function chatPushHintFromPayload(data: {
  conversationId?: unknown;
  messageId?: unknown;
  url?: unknown;
} | null | undefined): ChatPushHint | null {
  if (!data) return null;
  const conversationId = asUuid(data.conversationId) ?? conversationIdFromUrl(data.url);
  if (!conversationId) return null;
  return { conversationId, messageId: asUuid(data.messageId) };
}
