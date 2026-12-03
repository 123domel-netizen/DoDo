import { cloudEnabled, supabase } from "@/lib/supabase";
import { mapOrgRpcError } from "@/lib/orgsPlans";
import {
  filterChatListEntries,
  type BoardConversationRef,
} from "@/lib/chat/boardBridge";
import type {
  ChatAttachment,
  ChatDecision,
  ChatItemLink,
  ChatMemberInfo,
  ChatMessage,
  ChatNote,
  ChatOverviewEntry,
  ChatProfile,
  ChatReaction,
  ChatSearchResult,
  LinkPreview,
  MessagePayload,
  MessageRevision,
  PollVote,
  PublicChannelInfo,
  ThreadListEntry,
} from "@/lib/chat/types";

export const MESSAGES_PAGE_SIZE = 40;

/** Zagnieżdżone selecty: linki, załączniki, reakcje i głosy jednym zapytaniem. */
const MESSAGE_SELECT =
  "*, message_item_links(item_id, kind), message_attachments(*), " +
  "message_reactions(message_id, user_id, emoji), poll_votes(message_id, user_id, option_id)";

type Row = Record<string, unknown>;

export function rowToAttachment(row: Row): ChatAttachment {
  const pipeline =
    row.pipeline === "r2_sp" ? "r2_sp" : "legacy_supabase";
  const r2Key = (row.r2_key as string | null) ?? null;
  const r2KeyThumb = (row.r2_key_thumb as string | null) ?? null;
  const r2Status = (row.r2_status as string | null) ?? null;
  const spDriveItemId = (row.sp_drive_item_id as string | null) ?? null;
  const r2Ready = r2Status === "ready" && Boolean(r2Key);
  // Dual-read: R2 while ready; after retention cleanup fall back to SP id via bucketPath marker.
  const bucketPath = r2Ready
    ? (r2Key as string)
    : spDriveItemId && pipeline === "r2_sp"
      ? `sp:${spDriveItemId}`
      : (row.bucket_path as string);
  const thumbPath =
    r2Ready && r2KeyThumb
      ? r2KeyThumb
      : ((row.thumb_path as string | null) ?? null);
  return {
    id: row.id as string,
    messageId: row.message_id as string,
    bucketPath,
    thumbPath,
    fileName: (row.file_name as string) ?? "",
    mimeType: (row.mime_type as string) ?? "application/octet-stream",
    sizeBytes: (row.size_bytes as number) ?? 0,
    width: (row.width as number | null) ?? null,
    height: (row.height as number | null) ?? null,
    pipeline,
    r2Key,
    r2KeyThumb,
    r2Status,
    spStatus: (row.sp_status as string | null) ?? null,
    spDriveItemId,
    attachIntent:
      row.attach_intent === "editable" ? "editable" : "attachment",
    spShareUrl: (row.sp_share_url as string | null) ?? null,
    spWebUrl: (row.sp_web_url as string | null) ?? null,
    spShareScope:
      row.sp_share_scope === "organization"
        ? "organization"
        : row.sp_share_scope === "anonymous"
          ? "anonymous"
          : null,
  };
}

export function rowToReaction(row: Row): ChatReaction {
  return {
    messageId: row.message_id as string,
    userId: row.user_id as string,
    emoji: (row.emoji as string) ?? "",
  };
}

export function rowToVote(row: Row): PollVote {
  return {
    messageId: row.message_id as string,
    userId: row.user_id as string,
    optionId: (row.option_id as string) ?? "",
  };
}

export function rowToMessage(row: Row, withNested: boolean): ChatMessage {
  const rawPayload = ((row.payload as MessagePayload | null) ?? {}) as MessagePayload & {
    galleryId?: string;
  };
  // Legacy flat { galleryId } → { gallery: { galleryId } }
  const payload: MessagePayload =
    !rawPayload.gallery?.galleryId && typeof rawPayload.galleryId === "string"
      ? { ...rawPayload, gallery: { galleryId: rawPayload.galleryId } }
      : rawPayload;

  const msg: ChatMessage = {
    id: row.id as string,
    conversationId: row.conversation_id as string,
    authorUserId: row.author_user_id as string,
    kind: ((row.kind as string) ?? "text") as ChatMessage["kind"],
    body: (row.body as string) ?? "",
    payload,
    mentions: ((row.mentions as string[] | null) ?? []) as string[],
    threadRootId: (row.thread_root_id as string | null) ?? null,
    replyToMessageId: (row.reply_to_message_id as string | null) ?? null,
    createdAt: row.created_at as string,
    editedAt: (row.edited_at as string | null) ?? null,
    deletedAt: (row.deleted_at as string | null) ?? null,
    pinnedAt: (row.pinned_at as string | null) ?? null,
    pinnedBy: (row.pinned_by as string | null) ?? null,
    threadTitle: (row.thread_title as string | null) ?? null,
    threadArchivedAt: (row.thread_archived_at as string | null) ?? null,
  };
  if (withNested) {
    const links = (row.message_item_links as Row[] | null) ?? [];
    msg.links = links.map((l) => ({
      itemId: l.item_id as string,
      kind: (l.kind as ChatItemLink["kind"]) ?? "reference",
    }));
    const atts = (row.message_attachments as Row[] | null) ?? [];
    msg.attachments = atts.map(rowToAttachment);
    const reactions = (row.message_reactions as Row[] | null) ?? [];
    msg.reactions = reactions.map(rowToReaction);
    const votes = (row.poll_votes as Row[] | null) ?? [];
    msg.votes = votes.map(rowToVote);
  }
  return msg;
}

function rowToOverviewEntry(row: Row): ChatOverviewEntry {
  const last = row.last_message as Row | null;
  const members = (row.members as Row[] | null) ?? [];
  return {
    id: row.id as string,
    kind: row.kind as ChatOverviewEntry["kind"],
    name: (row.name as string | null) ?? null,
    description: (row.description as string | null) ?? null,
    isPublic: (row.is_public as boolean) ?? false,
    itemId: (row.item_id as string | null) ?? null,
    createdBy: row.created_by as string,
    lastMessageAt: (row.last_message_at as string | null) ?? null,
    createdAt: row.created_at as string,
    iconUrl: (row.icon_url as string | null) ?? null,
    myLastReadAt: (row.my_last_read_at as string | null) ?? null,
    myNotify: ((row.my_notify as string) ?? "all") as ChatOverviewEntry["myNotify"],
    myRole: ((row.my_role as string) ?? "member") as ChatOverviewEntry["myRole"],
    myPinnedAt: (row.my_pinned_at as string | null) ?? null,
    myMutedUntil: (row.my_muted_until as string | null) ?? null,
    myArchivedAt: (row.my_archived_at as string | null) ?? null,
    myMarkedUnread: (row.my_marked_unread as boolean) ?? false,
    unreadCount: Number(row.unread_count ?? 0),
    lastMessage: last
      ? {
          id: last.id as string,
          kind: ((last.kind as string) ?? "text") as ChatMessage["kind"],
          body: (last.body as string) ?? "",
          authorUserId: last.author_user_id as string,
          createdAt: last.created_at as string,
          deletedAt: (last.deleted_at as string | null) ?? null,
          threadRootId: (last.thread_root_id as string | null) ?? null,
          threadTitle: (last.thread_title as string | null) ?? null,
        }
      : null,
    members: members.map((m) => ({
      userId: m.userId as string,
      role: ((m.role as string) ?? "member") as ChatMemberInfo["role"],
      displayName: (m.displayName as string) ?? "",
      avatarUrl: (m.avatarUrl as string | null) ?? null,
      lastReadAt: (m.lastReadAt as string | null) ?? null,
    })),
  };
}

export function chatAvailable(): boolean {
  return cloudEnabled && Boolean(supabase);
}

/**
 * Wiersze overview → wpisy listy Czatu. Rozmowy Tablic (`board_topic`) są
 * odrzucane tutaj niezależnie od filtra w SQL (obrona w głąb): lista Czatu
 * nigdy nie może zawierać wątków Tablic.
 */
export function mapOverviewRows(rows: Row[]): ChatOverviewEntry[] {
  return filterChatListEntries(rows.map(rowToOverviewEntry));
}

export async function fetchOverviewResult(): Promise<
  { ok: true; overview: ChatOverviewEntry[] } | { ok: false; error: string }
> {
  if (!supabase) return { ok: false, error: "no-supabase" };
  const { data, error } = await supabase.rpc("get_conversation_overview");
  if (error) {
    console.warn("[chat] overview fetch failed:", error.message);
    return { ok: false, error: error.message };
  }
  return { ok: true, overview: mapOverviewRows((data as Row[]) ?? []) };
}

export async function fetchOverview(): Promise<ChatOverviewEntry[]> {
  const result = await fetchOverviewResult();
  return result.ok ? result.overview : [];
}

/**
 * Czy rozmowa jest wątkiem tematu Tablicy? Używane dla wiadomości z realtime,
 * gdy rozmowy nie ma ani w overview (z założenia), ani w rejestrze Tablic
 * (temat utworzony właśnie przez inną osobę).
 */
export async function resolveBoardConversation(
  conversationId: string,
): Promise<BoardConversationRef | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("conversations")
    .select("kind, board_topic_id, board_topics(board_id)")
    .eq("id", conversationId)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as Row;
  if (row.kind !== "board_topic" || !row.board_topic_id) return null;
  const topic = row.board_topics as Row | Row[] | null;
  const topicRow = Array.isArray(topic) ? topic[0] : topic;
  const boardId = topicRow?.board_id as string | undefined;
  if (!boardId) return null;
  return { boardId, topicId: row.board_topic_id as string };
}

/** Liczba wiadomości w rozmowach od `sinceIso` (do rankingu „Ulubione”). */
export async function fetchMessageCountsSince(
  sinceIso: string,
): Promise<Record<string, number>> {
  if (!supabase) return {};
  const { data, error } = await supabase
    .from("messages")
    .select("conversation_id")
    .gte("created_at", sinceIso)
    .is("deleted_at", null)
    .limit(5000);
  if (error) {
    console.warn("[chat] activity counts failed:", error.message);
    return {};
  }
  const out: Record<string, number> = {};
  for (const row of (data as Row[]) ?? []) {
    const id = row.conversation_id as string;
    out[id] = (out[id] ?? 0) + 1;
  }
  return out;
}

/** Kolumny potrzebne w UI obecności / awatarów — nigdy select("*"). */
export const PROFILES_SELECT = "user_id,display_name,avatar_url,last_seen_at";

function rowToProfile(row: Row): ChatProfile {
  return {
    userId: row.user_id as string,
    displayName: (row.display_name as string) ?? "",
    avatarUrl: (row.avatar_url as string | null) ?? null,
    lastSeenAt: (row.last_seen_at as string | null) ?? null,
  };
}

/** Bootstrap: jawne kolumny (RLS i tak ogranicza widoczność). */
export async function fetchProfiles(): Promise<Record<string, ChatProfile>> {
  if (!supabase) return {};
  const { data, error } = await supabase.from("profiles").select(PROFILES_SELECT);
  if (error) {
    console.warn("[chat] profiles fetch failed:", error.message);
    return {};
  }
  const out: Record<string, ChatProfile> = {};
  for (const row of (data as Row[]) ?? []) {
    out[row.user_id as string] = rowToProfile(row);
  }
  return out;
}

/** Dociągnij tylko wskazane profile (obecność / brakujące awatary). */
export async function fetchProfilesByIds(
  userIds: string[],
): Promise<Record<string, ChatProfile>> {
  if (!supabase || userIds.length === 0) return {};
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return {};
  const { data, error } = await supabase
    .from("profiles")
    .select(PROFILES_SELECT)
    .in("user_id", unique);
  if (error) {
    console.warn("[chat] profiles-by-ids fetch failed:", error.message);
    return {};
  }
  const out: Record<string, ChatProfile> = {};
  for (const row of (data as Row[]) ?? []) {
    out[row.user_id as string] = rowToProfile(row);
  }
  return out;
}

/** Zwraca tylko brakujące względem cache. */
export async function fetchMissingProfiles(
  have: Record<string, ChatProfile>,
  needIds: string[],
): Promise<Record<string, ChatProfile>> {
  const missing = needIds.filter((id) => id && !have[id]);
  return fetchProfilesByIds(missing);
}

/** Heartbeat obecności (online = last_seen_at < 5 min temu). */
export async function updateMyPresence(userId: string): Promise<void> {
  if (!supabase) return;
  await supabase
    .from("profiles")
    .update({ last_seen_at: new Date().toISOString() })
    .eq("user_id", userId);
}

export async function fetchMessagesPage(
  conversationId: string,
  before?: { createdAt: string },
): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
  if (!supabase) return { messages: [], hasMore: false };
  // Rooty + odpowiedzizi w wątkach — w głównym feedzie odpowiedzi to kompaktowe adnotacje.
  let query = supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(MESSAGES_PAGE_SIZE);
  if (before) query = query.lt("created_at", before.createdAt);

  const { data, error } = await query;
  if (error) {
    console.warn("[chat] messages fetch failed:", error.message);
    return { messages: [], hasMore: false };
  }
  const rows = (data as unknown as Row[]) ?? [];
  const messages = rows.map((r) => rowToMessage(r, true)).reverse();
  return { messages, hasMore: rows.length === MESSAGES_PAGE_SIZE };
}

export type MessageCursor = { createdAt: string; id?: string };

/**
 * Filtr PostgREST: strictly after (createdAt, id).
 * Cudzysłowy wokół ISO — dwukropek w timestampie psuje `.or()`.
 */
export function newerMessagesOrFilter(after: MessageCursor): string | null {
  if (!after.id) return null;
  const ts = after.createdAt.replace(/"/g, "");
  const id = after.id.replace(/"/g, "");
  return `created_at.gt."${ts}",and(created_at.eq."${ts}",id.gt."${id}")`;
}

/** Nowsze wiadomości (feed kontekstowy / catch-up). Cursor (createdAt, id). */
export async function fetchNewerMessages(
  conversationId: string,
  after: MessageCursor,
  limit = MESSAGES_PAGE_SIZE,
): Promise<{ messages: ChatMessage[]; hasMore: boolean; ok: boolean }> {
  if (!supabase) return { messages: [], hasMore: false, ok: false };
  let query = supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .eq("conversation_id", conversationId);
  const orFilter = newerMessagesOrFilter(after);
  query = orFilter
    ? query.or(orFilter)
    : query.gt("created_at", after.createdAt);
  const { data, error } = await query
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(limit);
  if (error) {
    console.warn("[chat] newer fetch failed:", error.message);
    return { messages: [], hasMore: false, ok: false };
  }
  const rows = (data as unknown as Row[]) ?? [];
  return {
    messages: rows.map((r) => rowToMessage(r, true)),
    hasMore: rows.length === limit,
    ok: true,
  };
}

export const CONTEXT_WINDOW = 10;

/**
 * Okno kontekstowe wokół wiadomości: kotwica + do 10 przed i 10 po
 * (skok do decyzji/notatki/wyniku wyszukiwania bez dociągania całej historii).
 */
export async function fetchMessagesAround(
  conversationId: string,
  messageId: string,
): Promise<{
  messages: ChatMessage[];
  hasOlder: boolean;
  hasNewer: boolean;
  /** Wiadomość-kotwica w głównym feedzie (root, gdy cel był odpowiedzią w wątku). */
  pivotId: string;
} | null> {
  if (!supabase) return null;
  const { data: anchorRow } = await supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .eq("id", messageId)
    .maybeSingle();
  if (!anchorRow) return null;
  const anchor = rowToMessage(anchorRow as unknown as Row, true);

  // Kotwica = sama wiadomość (odpowiedź w wątku też jest w głównym feedzie jako adnotacja).
  const pivot = anchor;

  const [olderRes, newerRes] = await Promise.all([
    supabase
      .from("messages")
      .select(MESSAGE_SELECT)
      .eq("conversation_id", conversationId)
      .lt("created_at", pivot.createdAt)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(CONTEXT_WINDOW),
    supabase
      .from("messages")
      .select(MESSAGE_SELECT)
      .eq("conversation_id", conversationId)
      .gt("created_at", pivot.createdAt)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(CONTEXT_WINDOW),
  ]);
  const olderRows = ((olderRes.data as unknown as Row[]) ?? []).map((r) =>
    rowToMessage(r, true),
  );
  const newerRows = ((newerRes.data as unknown as Row[]) ?? []).map((r) =>
    rowToMessage(r, true),
  );
  const hasOlder = olderRows.length === CONTEXT_WINDOW;
  return {
    messages: [...olderRows.reverse(), pivot, ...newerRows],
    hasOlder,
    hasNewer: newerRows.length === CONTEXT_WINDOW,
    pivotId: pivot.id,
  };
}

export async function fetchThreadMessages(rootId: string): Promise<ChatMessage[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .or(`id.eq.${rootId},thread_root_id.eq.${rootId}`)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) {
    console.warn("[chat] thread fetch failed:", error.message);
    return [];
  }
  return ((data as unknown as Row[]) ?? []).map((r) => rowToMessage(r, true));
}

export async function fetchMessageById(id: string): Promise<ChatMessage | null> {
  if (!supabase) return null;
  const { data } = await supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .eq("id", id)
    .maybeSingle();
  return data ? rowToMessage(data as unknown as Row, true) : null;
}

/** Liczby odpowiedzi w wątkach dla widocznych rootów (jedno zapytanie). */
export async function fetchReplyCounts(
  rootIds: string[],
): Promise<
  Record<string, { count: number; lastAt: string; lastAuthorUserId: string }>
> {
  if (!supabase || !rootIds.length) return {};
  const { data, error } = await supabase
    .from("messages")
    .select("thread_root_id, created_at, author_user_id")
    .in("thread_root_id", rootIds)
    .is("deleted_at", null);
  if (error) return {};
  const peeks: Record<
    string,
    { count: number; lastAt: string; lastAuthorUserId: string }
  > = {};
  for (const row of (data as Row[]) ?? []) {
    const id = row.thread_root_id as string;
    const at = row.created_at as string;
    const author = row.author_user_id as string;
    const prev = peeks[id];
    if (!prev) {
      peeks[id] = { count: 1, lastAt: at, lastAuthorUserId: author };
      continue;
    }
    prev.count += 1;
    if (at > prev.lastAt) {
      prev.lastAt = at;
      prev.lastAuthorUserId = author;
    }
  }
  return peeks;
}

/** Insert idempotentny — duplikat id (retry outboxa) traktujemy jak sukces. */
export async function insertMessage(msg: ChatMessage): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.from("messages").insert({
    id: msg.id,
    conversation_id: msg.conversationId,
    author_user_id: msg.authorUserId,
    kind: msg.kind,
    body: msg.body,
    payload: msg.payload,
    mentions: msg.mentions,
    thread_root_id: msg.threadRootId,
    reply_to_message_id: msg.replyToMessageId,
  });
  if (error && error.code !== "23505") return { error: error.message };
  return {};
}

export async function updateMessageBody(
  id: string,
  body: string,
  mentions: string[],
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("messages")
    .update({ body, mentions, edited_at: new Date().toISOString() })
    .eq("id", id);
  return error ? { error: error.message } : {};
}

/** Nadpisanie payloadu (np. dopięcie linkPreview po wysyłce). */
export async function updateMessagePayload(
  id: string,
  payload: MessagePayload,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.from("messages").update({ payload }).eq("id", id);
  return error ? { error: error.message } : {};
}

export async function softDeleteMessage(
  id: string,
  byUserId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("messages")
    .update({ deleted_at: new Date().toISOString(), deleted_by: byUserId })
    .eq("id", id);
  return error ? { error: error.message } : {};
}

// ---------------------------------------------------------------------------
// Reakcje / ankiety
// ---------------------------------------------------------------------------

export async function addReaction(r: ChatReaction): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.from("message_reactions").insert({
    message_id: r.messageId,
    user_id: r.userId,
    emoji: r.emoji,
  });
  if (error && error.code !== "23505") return { error: error.message };
  return {};
}

export async function removeReaction(r: ChatReaction): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("message_reactions")
    .delete()
    .eq("message_id", r.messageId)
    .eq("user_id", r.userId)
    .eq("emoji", r.emoji);
  return error ? { error: error.message } : {};
}

/** Usuń wszystkie reakcje użytkownika na wiadomości (1 reakcja / user). */
export async function removeMyReactionsOnMessage(
  messageId: string,
  userId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("message_reactions")
    .delete()
    .eq("message_id", messageId)
    .eq("user_id", userId);
  return error ? { error: error.message } : {};
}

export async function upsertPollVote(v: PollVote): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("poll_votes")
    .upsert(
      { message_id: v.messageId, user_id: v.userId, option_id: v.optionId },
      { onConflict: "message_id,user_id" },
    );
  return error ? { error: error.message } : {};
}

export async function deletePollVote(
  messageId: string,
  userId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("poll_votes")
    .delete()
    .eq("message_id", messageId)
    .eq("user_id", userId);
  return error ? { error: error.message } : {};
}

/** Wspólne odhaczenie punktu mini-checklisty w payloadzie wiadomości. */
export async function toggleChecklistItem(
  messageId: string,
  itemId: string,
): Promise<{ items?: { id: string; text: string; done: boolean }[]; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { data, error } = await supabase.rpc("toggle_message_checklist_item", {
    p_message_id: messageId,
    p_item_id: itemId,
  });
  if (error) return { error: error.message };
  const items = (data as { items?: { id: string; text: string; done: boolean }[] } | null)
    ?.items;
  return { items };
}

// ---------------------------------------------------------------------------
// Historia edycji / decyzje / wzmianki / media
// ---------------------------------------------------------------------------

export async function fetchRevisions(messageId: string): Promise<MessageRevision[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("message_revisions")
    .select("*")
    .eq("message_id", messageId)
    .order("edited_at", { ascending: false });
  if (error) return [];
  return ((data as Row[]) ?? []).map((r) => ({
    id: r.id as string,
    messageId: r.message_id as string,
    body: (r.body as string) ?? "",
    editedAt: r.edited_at as string,
    editedBy: (r.edited_by as string | null) ?? null,
  }));
}

export type RegistryKind = "decision" | "note";

export interface RegistryLabels {
  groupId: string | null;
  tagIds: string[];
}

function rowToDecision(r: Row, labels?: RegistryLabels): ChatDecision {
  return {
    id: r.id as string,
    conversationId: r.conversation_id as string,
    messageId: (r.message_id as string | null) ?? null,
    body: (r.body as string) ?? "",
    note: ((r.note as string | null) ?? "").toString(),
    createdBy: r.created_by as string,
    decidedAt: r.decided_at as string,
    groupId: labels?.groupId ?? null,
    tagIds: labels?.tagIds ?? [],
  };
}

export async function fetchDecisions(conversationId: string): Promise<ChatDecision[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("decisions")
    .select("*")
    .eq("conversation_id", conversationId)
    .order("decided_at", { ascending: false });
  if (error) return [];
  const rows = (data as Row[]) ?? [];
  const labels = await fetchRegistryLabels(
    "decision",
    rows.map((r) => r.id as string),
  );
  return rows.map((r) => rowToDecision(r, labels[r.id as string]));
}

/** Decyzje ze wskazanych rozmów (hub — lista globalna w ramach membership). */
const DECISIONS_SELECT =
  "id,conversation_id,message_id,body,note,created_by,decided_at";

export async function fetchDecisionsForConversations(
  conversationIds: string[],
): Promise<ChatDecision[]> {
  if (!supabase || conversationIds.length === 0) return [];
  const { data, error } = await supabase
    .from("decisions")
    .select(DECISIONS_SELECT)
    .in("conversation_id", conversationIds)
    .order("decided_at", { ascending: false })
    .limit(100);
  if (error) return [];
  const rows = (data as Row[]) ?? [];
  const labels = await fetchRegistryLabels(
    "decision",
    rows.map((r) => r.id as string),
  );
  return rows.map((r) => rowToDecision(r, labels[r.id as string]));
}

export async function addDecision(input: {
  conversationId: string;
  messageId: string | null;
  body: string;
  note?: string;
  createdBy: string;
}): Promise<{ decision?: ChatDecision; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const body = input.body.trim();
  if (!body) return { error: "Pusta treść nie może być decyzją." };

  const tryInsert = async (withNote: boolean) =>
    supabase!
      .from("decisions")
      .insert(
        withNote
          ? {
              conversation_id: input.conversationId,
              message_id: input.messageId,
              body,
              note: input.note ?? "",
              created_by: input.createdBy,
            }
          : {
              conversation_id: input.conversationId,
              message_id: input.messageId,
              body,
              created_by: input.createdBy,
            },
      )
      .select()
      .single();

  let { data, error } = await tryInsert(true);
  if (error && /note|schema cache|column/i.test(error.message)) {
    ({ data, error } = await tryInsert(false));
  }
  if (error) {
    console.warn("[chat] addDecision failed:", error.message);
    return { error: error.message };
  }
  return { decision: rowToDecision(data as Row, { groupId: null, tagIds: [] }) };
}

export async function updateDecision(
  id: string,
  patch: { body?: string; note?: string },
): Promise<{ decision?: ChatDecision; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const updates: Record<string, string> = {};
  if (patch.body !== undefined) updates.body = patch.body;
  if (patch.note !== undefined) updates.note = patch.note;
  if (!Object.keys(updates).length) return { error: "Brak zmian." };
  const { data, error } = await supabase
    .from("decisions")
    .update(updates)
    .eq("id", id)
    .select()
    .single();
  if (error) return { error: error.message };
  const labels = await fetchRegistryLabels("decision", [id]);
  return { decision: rowToDecision(data as Row, labels[id]) };
}

export async function deleteDecision(id: string): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.from("decisions").delete().eq("id", id);
  if (!error) await deleteRegistryLabels("decision", id);
  return error ? { error: error.message } : {};
}

function rowToNote(r: Row, labels?: RegistryLabels): ChatNote {
  const body = (r.body as string) ?? "";
  const titleRaw = ((r.title as string | null) ?? "").trim();
  return {
    id: r.id as string,
    conversationId: r.conversation_id as string,
    messageId: (r.message_id as string | null) ?? null,
    title: titleRaw || body.trim().split(/\n/)[0]?.trim().slice(0, 120) || "Notatka",
    body,
    createdBy: r.created_by as string,
    notedAt: r.noted_at as string,
    groupId: labels?.groupId ?? null,
    tagIds: labels?.tagIds ?? [],
  };
}

export async function fetchNotes(conversationId: string): Promise<ChatNote[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("notes")
    .select("*")
    .eq("conversation_id", conversationId)
    .order("noted_at", { ascending: false });
  if (error) return [];
  const rows = (data as Row[]) ?? [];
  const labels = await fetchRegistryLabels(
    "note",
    rows.map((r) => r.id as string),
  );
  return rows.map((r) => rowToNote(r, labels[r.id as string]));
}

/** Notatki ze wskazanych rozmów (hub — lista globalna w ramach membership). */
const NOTES_SELECT =
  "id,conversation_id,message_id,title,body,created_by,noted_at";

export async function fetchNotesForConversations(
  conversationIds: string[],
): Promise<ChatNote[]> {
  if (!supabase || conversationIds.length === 0) return [];
  const { data, error } = await supabase
    .from("notes")
    .select(NOTES_SELECT)
    .in("conversation_id", conversationIds)
    .order("noted_at", { ascending: false })
    .limit(100);
  if (error) return [];
  const rows = (data as Row[]) ?? [];
  const labels = await fetchRegistryLabels(
    "note",
    rows.map((r) => r.id as string),
  );
  return rows.map((r) => rowToNote(r, labels[r.id as string]));
}

/** Tytuł notatki z pierwszej linii treści (zapis z wiadomości). */
export function deriveNoteTitle(body: string): string {
  return body.trim().split(/\n/)[0]?.trim().slice(0, 120) || "Notatka";
}

export async function addNote(input: {
  conversationId: string;
  messageId: string | null;
  title?: string;
  body: string;
  createdBy: string;
}): Promise<{ note?: ChatNote; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const body = input.body.trim();
  if (!body) return { error: "Pusta treść nie może być notatką." };
  const title = (input.title?.trim() || deriveNoteTitle(body)).slice(0, 120);

  const tryInsert = async (withTitle: boolean) =>
    supabase!
      .from("notes")
      .insert(
        withTitle
          ? {
              conversation_id: input.conversationId,
              message_id: input.messageId,
              title,
              body,
              created_by: input.createdBy,
            }
          : {
              conversation_id: input.conversationId,
              message_id: input.messageId,
              body,
              created_by: input.createdBy,
            },
      )
      .select()
      .single();

  let { data, error } = await tryInsert(true);
  // Stara baza bez kolumny title (przed 0022) — zapis bez tytułu.
  if (
    error &&
    /title|schema cache|column/i.test(error.message)
  ) {
    ({ data, error } = await tryInsert(false));
  }
  if (error) {
    console.warn("[chat] addNote failed:", error.message);
    return { error: error.message };
  }
  return { note: rowToNote(data as Row, { groupId: null, tagIds: [] }) };
}

export async function updateNote(
  id: string,
  patch: { title?: string; body?: string },
): Promise<{ note?: ChatNote; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const updates: Record<string, string> = {};
  if (patch.title !== undefined) updates.title = patch.title.trim().slice(0, 120);
  if (patch.body !== undefined) updates.body = patch.body;
  if (!Object.keys(updates).length) return { error: "Brak zmian." };
  const { data, error } = await supabase
    .from("notes")
    .update(updates)
    .eq("id", id)
    .select()
    .single();
  if (error) return { error: error.message };
  const labels = await fetchRegistryLabels("note", [id]);
  return { note: rowToNote(data as Row, labels[id]) };
}

export async function deleteNote(id: string): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.from("notes").delete().eq("id", id);
  if (!error) await deleteRegistryLabels("note", id);
  return error ? { error: error.message } : {};
}

// ---------------------------------------------------------------------------
// Prywatne etykiety (grupa + tagi) decyzji / notatek
// ---------------------------------------------------------------------------

export async function fetchRegistryLabels(
  kind: RegistryKind,
  entityIds: string[],
): Promise<Record<string, RegistryLabels>> {
  if (!supabase || entityIds.length === 0) return {};
  const { data, error } = await supabase
    .from("user_registry_labels")
    .select("entity_id, group_id, tag_ids")
    .eq("kind", kind)
    .in("entity_id", entityIds);
  if (error) {
    // Tabela może jeszcze nie istnieć przed migracją 0026.
    if (!/schema cache|does not exist|relation/i.test(error.message)) {
      console.warn("[chat] fetchRegistryLabels:", error.message);
    }
    return {};
  }
  const out: Record<string, RegistryLabels> = {};
  for (const row of (data as Row[]) ?? []) {
    const id = row.entity_id as string;
    out[id] = {
      groupId: (row.group_id as string | null) ?? null,
      tagIds: Array.isArray(row.tag_ids) ? (row.tag_ids as string[]) : [],
    };
  }
  return out;
}

export async function upsertRegistryLabels(
  kind: RegistryKind,
  entityId: string,
  patch: { groupId?: string | null; tagIds?: string[] },
): Promise<{ labels?: RegistryLabels; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Brak zalogowanego użytkownika." };

  const existing = (await fetchRegistryLabels(kind, [entityId]))[entityId];
  const next: RegistryLabels = {
    groupId: patch.groupId !== undefined ? patch.groupId : (existing?.groupId ?? null),
    tagIds: patch.tagIds !== undefined ? patch.tagIds : (existing?.tagIds ?? []),
  };

  const { error } = await supabase.from("user_registry_labels").upsert(
    {
      user_id: user.id,
      kind,
      entity_id: entityId,
      group_id: next.groupId,
      tag_ids: next.tagIds,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,kind,entity_id" },
  );
  if (error) {
    console.warn("[chat] upsertRegistryLabels:", error.message);
    return { error: error.message };
  }
  return { labels: next };
}

async function deleteRegistryLabels(
  kind: RegistryKind,
  entityId: string,
): Promise<void> {
  if (!supabase) return;
  await supabase
    .from("user_registry_labels")
    .delete()
    .eq("kind", kind)
    .eq("entity_id", entityId);
}

// ---------------------------------------------------------------------------
// Przypinanie wątków / lista wątków
// ---------------------------------------------------------------------------

export async function setMessagePinned(
  messageId: string,
  pinned: boolean,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("set_message_pinned", {
    p_message_id: messageId,
    p_pinned: pinned,
  });
  return error ? { error: error.message } : {};
}

export async function setThreadTitle(
  messageId: string,
  title: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("set_thread_title", {
    p_message_id: messageId,
    p_title: title,
  });
  return error ? { error: error.message } : {};
}

export async function setThreadArchived(
  messageId: string,
  archived: boolean,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("set_thread_archived", {
    p_message_id: messageId,
    p_archived: archived,
  });
  return error ? { error: error.message } : {};
}

/** Usuń pusty wątek z listy (bez odpowiedzi): czyści nazwę, pin i archiwum. */
export async function dissolveEmptyThread(
  messageId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("dissolve_empty_thread", {
    p_message_id: messageId,
  });
  if (!error) return {};
  if (/has replies|archive instead/i.test(error.message)) {
    return { error: "Wątek ma odpowiedzi — zarchiwizuj go zamiast usuwać." };
  }
  return { error: error.message };
}

/** Przypisz samodzielną wiadomość do istniejącego wątku (SECURITY DEFINER). */
export async function attachMessageToThread(
  messageId: string,
  threadRootId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("attach_message_to_thread", {
    p_message_id: messageId,
    p_thread_root_id: threadRootId,
  });
  if (!error) return {};
  if (/already has thread replies/i.test(error.message)) {
    return { error: "Ta wiadomość ma już odpowiedzi — otwórz jej wątek." };
  }
  if (/already a thread reply/i.test(error.message)) {
    return { error: "Wiadomość jest już w wątku." };
  }
  if (/not a thread root/i.test(error.message)) {
    return { error: "Wybrany cel nie jest wątkiem." };
  }
  if (/different conversation/i.test(error.message)) {
    return { error: "Wątek jest w innej rozmowie." };
  }
  return { error: error.message };
}

/** Wyłącz odpowiedź z wątku → wraca do feedu głównego. */
export async function detachMessageFromThread(
  messageId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("detach_message_from_thread", {
    p_message_id: messageId,
  });
  if (!error) return {};
  if (/not a thread reply/i.test(error.message)) {
    return { error: "To nie jest odpowiedź w wątku." };
  }
  return { error: error.message };
}

/** Przypięte wątki rozmowy (najnowsze przypięcia pierwsze). */
export async function fetchPinnedMessages(
  conversationId: string,
): Promise<ChatMessage[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .eq("conversation_id", conversationId)
    .not("pinned_at", "is", null)
    .is("thread_archived_at", null)
    .is("deleted_at", null)
    .order("pinned_at", { ascending: false })
    .limit(100);
  if (error) return [];
  return ((data as unknown as Row[]) ?? []).map((r) => rowToMessage(r, true));
}

/** Wątki rozmowy: rooty z odpowiedziami + nazwane / przypięte (nawet bez odpowiedzi). */
export async function fetchThreadsList(
  conversationId: string,
): Promise<ThreadListEntry[]> {
  if (!supabase) return [];

  const [{ data: replyRows, error: replyErr }, { data: namedRows, error: namedErr }] =
    await Promise.all([
      supabase
        .from("messages")
        .select("thread_root_id")
        .eq("conversation_id", conversationId)
        .not("thread_root_id", "is", null)
        .is("deleted_at", null),
      supabase
        .from("messages")
        .select(MESSAGE_SELECT)
        .eq("conversation_id", conversationId)
        .is("thread_root_id", null)
        .is("deleted_at", null)
        .or("pinned_at.not.is.null,thread_title.not.is.null,thread_archived_at.not.is.null"),
    ]);

  if (replyErr && namedErr) return [];

  const counts = new Map<string, number>();
  for (const row of (replyRows as Row[] | null) ?? []) {
    const id = row.thread_root_id as string;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  const byId = new Map<string, ChatMessage>();
  for (const r of (namedRows as unknown as Row[] | null) ?? []) {
    const msg = rowToMessage(r, true);
    if (msg.pinnedAt || msg.threadTitle?.trim() || msg.threadArchivedAt) {
      byId.set(msg.id, msg);
    }
  }

  const missingIds = [...counts.keys()].filter((id) => !byId.has(id));
  if (missingIds.length) {
    const { data: rootRows, error: rootErr } = await supabase
      .from("messages")
      .select(MESSAGE_SELECT)
      .in("id", missingIds);
    if (!rootErr) {
      for (const r of (rootRows as unknown as Row[]) ?? []) {
        const msg = rowToMessage(r, true);
        byId.set(msg.id, msg);
      }
    }
  }

  const list: ThreadListEntry[] = [...byId.values()].map((root) => ({
    root,
    replyCount: counts.get(root.id) ?? 0,
  }));

  list.sort((a, b) => {
    const aa = a.root.threadArchivedAt ? 1 : 0;
    const ba = b.root.threadArchivedAt ? 1 : 0;
    if (aa !== ba) return aa - ba; // aktywne najpierw
    const ap = a.root.pinnedAt ? 1 : 0;
    const bp = b.root.pinnedAt ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return (b.root.createdAt || "").localeCompare(a.root.createdAt || "");
  });

  return list;
}

/** Wątki ze wskazanych rozmów (hub). */
export async function fetchThreadsForConversations(
  conversationIds: string[],
): Promise<(ThreadListEntry & { conversationId: string })[]> {
  if (!supabase || conversationIds.length === 0) return [];
  const ids = conversationIds.slice(0, 40);
  const { data, error } = await supabase
    .from("messages")
    .select("thread_root_id, conversation_id")
    .in("conversation_id", ids)
    .not("thread_root_id", "is", null)
    .is("deleted_at", null);
  if (error) return [];
  const counts = new Map<string, { conversationId: string; count: number }>();
  for (const row of (data as Row[]) ?? []) {
    const rootId = row.thread_root_id as string;
    const conversationId = row.conversation_id as string;
    const prev = counts.get(rootId);
    counts.set(rootId, {
      conversationId,
      count: (prev?.count ?? 0) + 1,
    });
  }
  if (!counts.size) return [];
  const { data: rootRows, error: rootErr } = await supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .in("id", [...counts.keys()])
    .order("created_at", { ascending: false })
    .limit(80);
  if (rootErr) return [];
  return ((rootRows as unknown as Row[]) ?? [])
    .map((r) => {
      const root = rowToMessage(r, true);
      const meta = counts.get(root.id);
      return {
        root,
        replyCount: meta?.count ?? 0,
        conversationId: meta?.conversationId ?? root.conversationId,
      };
    })
    .filter((t) => !t.root.threadArchivedAt);
}

/** Przypięte wątki ze wskazanych rozmów (hub). */
export async function fetchPinnedMessagesForConversations(
  conversationIds: string[],
): Promise<ChatMessage[]> {
  if (!supabase || conversationIds.length === 0) return [];
  const ids = conversationIds.slice(0, 40);
  const { data, error } = await supabase
    .from("messages")
    .select(MESSAGE_SELECT)
    .in("conversation_id", ids)
    .not("pinned_at", "is", null)
    .is("thread_archived_at", null)
    .is("deleted_at", null)
    .order("pinned_at", { ascending: false })
    .limit(50);
  if (error) return [];
  return ((data as unknown as Row[]) ?? []).map((r) => rowToMessage(r, true));
}

/** Wiadomości, w których mnie oznaczono (filtr wzmianek). */
export async function fetchMyMentions(userId: string): Promise<ChatMessage[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("messages")
    .select("*")
    .contains("mentions", [userId])
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) return [];
  return ((data as Row[]) ?? []).map((r) => rowToMessage(r, false));
}

export interface ConversationAttachment extends ChatAttachment {
  createdAt: string;
}

/** Wszystkie załączniki rozmowy (zakładka Media). */
export async function fetchConversationAttachments(
  conversationId: string,
): Promise<ConversationAttachment[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("message_attachments")
    .select("*, messages!inner(conversation_id, deleted_at)")
    .eq("messages.conversation_id", conversationId)
    .is("messages.deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) return [];
  return ((data as Row[]) ?? []).map((r) => ({
    ...rowToAttachment(r),
    createdAt: r.created_at as string,
  }));
}

const ATTACHMENTS_HUB_SELECT =
  "id,message_id,bucket_path,thumb_path,file_name,mime_type,size_bytes,width,height,pipeline,r2_key,r2_key_thumb,r2_status,sp_drive_item_id,created_at,messages!inner(conversation_id,deleted_at)";

/** Załączniki ze wskazanych rozmów (hub Media). */
export async function fetchAttachmentsForConversations(
  conversationIds: string[],
): Promise<(ConversationAttachment & { conversationId: string })[]> {
  if (!supabase || conversationIds.length === 0) return [];
  const ids = conversationIds.slice(0, 40);
  const { data, error } = await supabase
    .from("message_attachments")
    .select(ATTACHMENTS_HUB_SELECT)
    .in("messages.conversation_id", ids)
    .is("messages.deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) return [];
  return ((data as Row[]) ?? []).map((r) => {
    const msg = r.messages as Row | Row[] | null;
    const msgRow = Array.isArray(msg) ? msg[0] : msg;
    return {
      ...rowToAttachment(r),
      createdAt: r.created_at as string,
      conversationId: (msgRow?.conversation_id as string) ?? "",
    };
  });
}

export interface HubGalleryRow {
  id: string;
  title: string;
  conversationId: string;
  itemCount: number;
  status: string;
  createdAt: string;
}

/** Galerie ze wskazanych rozmów (hub Media → Galerie). */
export async function fetchGalleriesForConversations(
  conversationIds: string[],
): Promise<HubGalleryRow[]> {
  if (!supabase || conversationIds.length === 0) return [];
  const ids = conversationIds.slice(0, 40);
  const { data, error } = await supabase
    .from("galleries")
    .select("id, title, conversation_id, item_count, status, created_at")
    .in("conversation_id", ids)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) return [];
  return ((data as Row[]) ?? []).map((r) => ({
    id: r.id as string,
    title: ((r.title as string) || "Galeria").trim() || "Galeria",
    conversationId: r.conversation_id as string,
    itemCount: Number(r.item_count ?? 0),
    status: (r.status as string) ?? "ready",
    createdAt: r.created_at as string,
  }));
}

/** Wiadomości z linkami (zakładka Media → Linki); URL-e wyciąga klient. */
export async function fetchConversationLinkMessages(
  conversationId: string,
): Promise<ChatMessage[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("messages")
    .select("*")
    .eq("conversation_id", conversationId)
    .is("deleted_at", null)
    .ilike("body", "%http%")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) return [];
  return ((data as Row[]) ?? []).map((r) => rowToMessage(r, false));
}

// ---------------------------------------------------------------------------
// Rozmowy
// ---------------------------------------------------------------------------

export async function createConversation(
  kind: "channel" | "dm",
  opts: { name?: string; isPublic?: boolean; memberIds: string[] },
): Promise<{ id?: string; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { data, error } = await supabase.rpc("create_conversation", {
    p_kind: kind,
    p_name: opts.name ?? null,
    p_is_public: opts.isPublic ?? false,
    p_member_ids: opts.memberIds,
  });
  if (error) return { error: mapOrgRpcError(error.message) };
  return { id: (data as Row).id as string };
}

export async function ensureItemConversation(
  itemId: string,
): Promise<{ id?: string; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { data, error } = await supabase.rpc("ensure_item_conversation", {
    p_item_id: itemId,
  });
  if (error) return { error: error.message };
  return { id: (data as Row).id as string };
}

export async function fetchItemConversationId(itemId: string): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase
    .from("conversations")
    .select("id")
    .eq("item_id", itemId)
    .eq("kind", "item")
    .maybeSingle();
  return (data?.id as string | undefined) ?? null;
}

export async function fetchPublicChannels(): Promise<PublicChannelInfo[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("conversations")
    .select("id, name, description, icon_url")
    .eq("kind", "channel")
    .eq("is_public", true)
    .is("archived_at", null);
  if (error) return [];
  return ((data as Row[]) ?? []).map((r) => ({
    id: r.id as string,
    name: (r.name as string) ?? "Kanał",
    description: (r.description as string | null) ?? null,
    iconUrl: (r.icon_url as string | null) ?? null,
  }));
}

export async function inviteToConversation(
  conversationId: string,
  userId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("invite_to_conversation", {
    p_conversation_id: conversationId,
    p_user_id: userId,
  });
  return error ? { error: friendlyAdminError(error.message) } : {};
}

export async function removeFromConversation(
  conversationId: string,
  userId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("remove_from_conversation", {
    p_conversation_id: conversationId,
    p_user_id: userId,
  });
  return error ? { error: friendlyAdminError(error.message) } : {};
}

export async function setMemberRole(
  conversationId: string,
  userId: string,
  role: "admin" | "member",
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("set_member_role", {
    p_conversation_id: conversationId,
    p_user_id: userId,
    p_role: role,
  });
  return error ? { error: friendlyAdminError(error.message) } : {};
}

export async function updateConversationIcon(
  conversationId: string,
  iconUrl: string | null,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("conversations")
    .update({ icon_url: iconUrl })
    .eq("id", conversationId);
  return error ? { error: error.message } : {};
}

export async function updateConversationName(
  conversationId: string,
  name: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const trimmed = name.trim();
  if (!trimmed) return { error: "Nazwa nie może być pusta." };
  if (trimmed.length > 80) return { error: "Nazwa może mieć max 80 znaków." };
  const { error } = await supabase
    .from("conversations")
    .update({ name: trimmed })
    .eq("id", conversationId)
    .eq("kind", "channel");
  return error ? { error: friendlyAdminError(error.message) } : {};
}

export async function updateConversationPublic(
  conversationId: string,
  isPublic: boolean,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("conversations")
    .update({ is_public: isPublic })
    .eq("id", conversationId)
    .eq("kind", "channel");
  return error ? { error: friendlyAdminError(error.message) } : {};
}

function friendlyAdminError(message: string): string {
  if (message.includes("last admin") || message.includes("at least one admin")) {
    return "Kanał musi mieć przynajmniej jednego administratora.";
  }
  if (message.includes("cannot leave as the last admin")) {
    return "Nie możesz opuścić kanału jako ostatni administrator — najpierw nadaj uprawnienia komuś innemu.";
  }
  if (message.includes("not an admin")) {
    return "Tylko administrator kanału może to zrobić.";
  }
  return mapOrgRpcError(message);
}

export async function joinChannel(conversationId: string): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("join_channel", {
    p_conversation_id: conversationId,
  });
  return error ? { error: mapOrgRpcError(error.message) } : {};
}

export async function leaveConversation(
  conversationId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("leave_conversation", {
    p_conversation_id: conversationId,
  });
  return error ? { error: friendlyAdminError(error.message) } : {};
}

export async function markConversationRead(
  conversationId: string,
  atIso: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("mark_conversation_read", {
    p_conversation_id: conversationId,
    p_at: atIso,
  });
  return error ? { error: error.message } : {};
}

export async function markConversationUnread(
  conversationId: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("mark_conversation_unread", {
    p_conversation_id: conversationId,
  });
  return error ? { error: error.message } : {};
}

export async function setConversationPinned(
  conversationId: string,
  pinned: boolean,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("set_conversation_pinned", {
    p_conversation_id: conversationId,
    p_pinned: pinned,
  });
  return error ? { error: error.message } : {};
}

export async function setConversationArchived(
  conversationId: string,
  archived: boolean,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("set_conversation_archived", {
    p_conversation_id: conversationId,
    p_archived: archived,
  });
  if (error) return { error: error.message };
  // Legacy: kanał mógł mieć tylko cm.archived_at; RPC (przed 0073) czyściło
  // wyłącznie channel_archived_at — wtedy restore „nic nie robiło” po refreshu.
  if (!archived) {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (user) {
      const { error: clearErr } = await supabase
        .from("conversation_members")
        .update({ archived_at: null })
        .eq("conversation_id", conversationId)
        .eq("user_id", user.id);
      if (clearErr) {
        console.warn("[chat] clear own archived_at failed:", clearErr.message);
      }
    }
  }
  return {};
}

/** null = wyłącz wyciszenie; "infinity" = na zawsze; inaczej ISO końca. */
export async function setConversationMute(
  conversationId: string,
  mutedUntil: string | null,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.rpc("set_conversation_mute", {
    p_conversation_id: conversationId,
    p_muted_until: mutedUntil,
  });
  return error ? { error: error.message } : {};
}

export async function setConversationNotify(
  conversationId: string,
  userId: string,
  notify: "all" | "mentions" | "none",
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase
    .from("conversation_members")
    .update({ notify })
    .eq("conversation_id", conversationId)
    .eq("user_id", userId);
  return error ? { error: error.message } : {};
}

export async function createItemLink(
  messageId: string,
  itemId: string,
  kind: ChatItemLink["kind"],
  createdBy: string,
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { error } = await supabase.from("message_item_links").insert({
    message_id: messageId,
    item_id: itemId,
    kind,
    created_by: createdBy,
  });
  if (error && error.code !== "23505") return { error: error.message };
  return {};
}

export interface ItemSourceLink {
  messageId: string;
  conversationId: string;
  kind: ChatItemLink["kind"];
}

/** Linki zwrotne: skąd powstał item (sekcja „Źródło" w edytorze). */
export async function fetchItemLinks(itemId: string): Promise<ItemSourceLink[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("message_item_links")
    .select("message_id, kind, messages(conversation_id)")
    .eq("item_id", itemId);
  if (error) return [];
  const out: ItemSourceLink[] = [];
  for (const row of (data as Row[]) ?? []) {
    const msg = row.messages as Row | null;
    if (!msg) continue;
    out.push({
      messageId: row.message_id as string,
      conversationId: msg.conversation_id as string,
      kind: (row.kind as ChatItemLink["kind"]) ?? "reference",
    });
  }
  return out;
}

export interface RecentItemLink {
  messageId: string;
  itemId: string;
  kind: ChatItemLink["kind"];
  conversationId: string;
  createdAt: string;
  createdBy: string;
}

/** Ostatnie powiązania wiadomość ↔ wpis (hub „Powiązania”). */
export async function fetchRecentItemLinks(limit = 50): Promise<RecentItemLink[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("message_item_links")
    .select(
      "message_id, item_id, kind, created_at, created_by, messages!inner(conversation_id, deleted_at)",
    )
    .is("messages.deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return [];
  const out: RecentItemLink[] = [];
  for (const row of (data as Row[]) ?? []) {
    const msg = row.messages as Row | Row[] | null;
    const msgRow = Array.isArray(msg) ? msg[0] : msg;
    if (!msgRow?.conversation_id) continue;
    out.push({
      messageId: row.message_id as string,
      itemId: row.item_id as string,
      kind: (row.kind as ChatItemLink["kind"]) ?? "reference",
      conversationId: msgRow.conversation_id as string,
      createdAt: (row.created_at as string) ?? new Date().toISOString(),
      createdBy: (row.created_by as string) ?? "",
    });
  }
  return out;
}

export async function searchAll(query: string): Promise<ChatSearchResult[]> {
  if (!supabase || !query.trim()) return [];
  const { data, error } = await supabase.rpc("search_all", {
    p_query: query.trim(),
    p_limit: 20,
  });
  if (error) {
    console.warn("[chat] search failed:", error.message);
    return [];
  }
  return (((data as Row[]) ?? [])).map((r) => ({
    resultType: r.result_type as ChatSearchResult["resultType"],
    id: r.id as string,
    conversationId: (r.conversation_id as string | null) ?? null,
    itemId: (r.item_id as string | null) ?? null,
    title: (r.title as string | null) ?? null,
    snippet: (r.snippet as string | null) ?? null,
    createdAt: r.created_at as string,
    rank: Number(r.rank ?? 0),
  }));
}

export type ForwardMoveResult = {
  newRootId?: string;
  rootId?: string;
  stubId?: string;
  targetConversationId?: string;
  toConversationId?: string;
  fromConversationId?: string;
  count?: number;
};

/** Przekaż wątek (root + odpowiedzi) — nowe wiadomości, autor = caller. */
export async function forwardMessageThread(
  rootId: string,
  targetConversationId: string,
): Promise<{ data?: ForwardMoveResult; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { data, error } = await supabase.rpc("forward_message_thread", {
    p_root_id: rootId,
    p_target_conversation_id: targetConversationId,
  });
  if (error) return { error: mapOrgRpcError(error.message) };
  return { data: (data as ForwardMoveResult) ?? undefined };
}

/** Przenieś wątek (te same id) + stub w źródle; voice/załączniki przez Storage. */
export async function moveMessageThread(
  rootId: string,
  targetConversationId: string,
): Promise<{ data?: ForwardMoveResult; error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  const { data, error } = await supabase.rpc("move_message_thread", {
    p_root_id: rootId,
    p_target_conversation_id: targetConversationId,
  });
  if (error) return { error: mapOrgRpcError(error.message) };
  return { data: (data as ForwardMoveResult) ?? undefined };
}

/** Podgląd linku przez funkcję Edge (OG scraping po stronie serwera). */
export async function fetchLinkPreview(url: string): Promise<LinkPreview | null> {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.functions.invoke("link-preview", {
      body: { url },
    });
    if (error || !data) return null;
    const d = data as Row;
    if (!d.title && !d.description && !d.imageUrl) return null;
    return {
      url,
      title: (d.title as string | null) ?? null,
      description: (d.description as string | null) ?? null,
      imageUrl: (d.imageUrl as string | null) ?? null,
      siteName: (d.siteName as string | null) ?? null,
    };
  } catch {
    return null;
  }
}

function mapPingClientError(raw: string): string {
  if (raw.includes("ping rate limited") || raw.includes("Odczekaj chwil")) {
    return "Odczekaj chwilę przed kolejnym PINGiem.";
  }
  if (raw.includes("ping no targets") || raw.includes("przynajmniej")) {
    return "Wybierz przynajmniej jedną osobę.";
  }
  if (raw.includes("ping too many")) {
    return "Za dużo odbiorców PINGa (maks. 20).";
  }
  if (raw.includes("ping invalid target") || raw.includes("Nie można wysłać")) {
    return "Nie można wysłać PINGa do tej osoby.";
  }
  if (raw.includes("ping notebook")) {
    return "PING nie działa w Notatniku.";
  }
  if (raw.includes("archived") || raw.includes("zarchiwizowana")) {
    return "Ta rozmowa jest zarchiwizowana.";
  }
  if (raw.includes("not a conversation member") || raw.includes("Brak dostępu")) {
    return "Brak dostępu do tej rozmowy.";
  }
  return raw || "Nie udało się wysłać PINGa.";
}

/** Pilny PING do wskazanych osób (edge send-ping → RPC + Web Push). */
export async function sendPing(
  conversationId: string,
  targetIds: string[],
): Promise<{ error?: string }> {
  if (!supabase) return { error: "Brak chmury." };
  if (!targetIds.length) return { error: "Wybierz przynajmniej jedną osobę." };
  try {
    const { data, error } = await supabase.functions.invoke("send-ping", {
      body: { conversationId, targetIds },
    });
    if (error) {
      // Edge często pakuje treść błędu w body odpowiedzi.
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === "function") {
        try {
          const body = (await ctx.json()) as { error?: string };
          if (body?.error) return { error: mapPingClientError(body.error) };
        } catch {
          /* ignore */
        }
      }
      return { error: mapPingClientError(error.message) };
    }
    const d = data as { error?: string; ok?: boolean } | null;
    if (d?.error) return { error: mapPingClientError(d.error) };
    return {};
  } catch (e) {
    return {
      error: mapPingClientError(e instanceof Error ? e.message : "Nie udało się wysłać PINGa."),
    };
  }
}
