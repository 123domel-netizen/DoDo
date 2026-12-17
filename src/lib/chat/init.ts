import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import { uid } from "@/lib/factory";
import { useStore } from "@/state/store";
import {
  onRouteChange,
  parseAppHash,
  pushRouteHash,
  setRouteHash,
} from "@/lib/navigation";
import * as api from "@/lib/chat/api";
import {
  addBoardConversationRef,
  emitBoardChatEvent,
  forwardBoardTopicConversationTouch,
  getBoardConversationRef,
  isBoardTopicConversationChange,
} from "@/lib/chat/boardBridge";
import { uploadAttachmentsForMessage, uploadChannelIcon } from "@/lib/chat/upload";
import {
  channelPresetIconUrl,
  findChannelPreset,
} from "@/lib/chat/channelPresets";
import { playIncomingMessageAlert } from "@/lib/chat/notifySound";
import {
  clearChatNotifyDigest,
  formatChatNotifyDigest,
  pushChatNotifyDigest,
} from "@/lib/chat/notifyDigest";
import { isMuted } from "@/lib/chat/feed";
import {
  getChatCatchUpDiagnostics,
  getNeedsChatCatchUp,
  handleConversationRealtimeUpdate,
  installChatCatchUpDomListeners,
  reconcileConversationMessages,
  noteChatMessageInsert,
  noteChatRealtimeStatus,
  noteOverviewApplied,
  resetChatCatchUpSession,
  runChatCatchUp,
  runPeriodicOverviewRefresh,
  scheduleVisibleCatchUp,
  setChatCatchUpRuntime,
} from "@/lib/chat/chatCatchUp";
import {
  enqueuePingFromRow,
  type ChatPingRow,
} from "@/lib/chat/pingAlerts";
import { chatPushHintFromPayload } from "@/lib/chat/pushHint";
import { hasActivePushSubscription, showLocalNotification, syncExistingPushSubscription } from "@/lib/push";
import { useChatStore, switchChatPersistUser } from "@/lib/chat/store";
import { mergeMessages } from "@/lib/chat/feed";
import { firstUrl } from "@/lib/chat/markdown";
import { rememberRecentThread } from "@/lib/chat/recentThreads";
import {
  requestSidePanelTab,
  type SidePanelTab,
} from "@/lib/sidePanelTab";
import type {
  ChatItemLink,
  ChatMessage,
  ChatReaction,
  MessageKind,
  MessagePayload,
  PollOption,
  ChatChecklistItem,
} from "@/lib/chat/types";
import {
  CHAT_OVERVIEW_REALTIME_DEBOUNCE_MS,
  CHAT_OVERVIEW_STALE_MS,
  CHAT_RECONCILE_INTERVAL_MS,
} from "@/lib/chat/refreshConstants";

/**
 * CHAT1-CORE: orkiestracja czatu — auth, realtime, outbox, mark-read.
 * Świadomie NIEZALEŻNE od lib/cloud.ts (Sync v2 jest snapshotowy; czat jest
 * append-only ze strumieniem) — jedyny punkt styku to authUserId w głównym store.
 */

let booted = false;
let currentUserId: string | null = null;
let channel: RealtimeChannel | null = null;
let overviewTimer: ReturnType<typeof setTimeout> | null = null;
let resubscribeTimer: ReturnType<typeof setTimeout> | null = null;
let reconcileInterval: ReturnType<typeof setInterval> | null = null;
/** Inkrementowane przy teardown — ignoruj stare callbacki statusu kanału. */
let channelGeneration = 0;
const readTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingReadAt = new Map<string, string>();

const MAX_SEND_ATTEMPTS = 3;
const RECONCILE_INTERVAL_MS = CHAT_RECONCILE_INTERVAL_MS;
const OVERVIEW_REALTIME_DEBOUNCE_MS = CHAT_OVERVIEW_REALTIME_DEBOUNCE_MS;
const OVERVIEW_STALE_MS = CHAT_OVERVIEW_STALE_MS;

let chatRealtimeLostAt: number | null = null;

function documentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

// ---------------------------------------------------------------------------
// Odświeżanie danych
// ---------------------------------------------------------------------------

export async function refreshChat() {
  if (!api.chatAvailable() || !currentUserId) return;
  const [profiles, overview] = await Promise.all([
    api.fetchProfiles(),
    api.fetchOverview(),
  ]);
  const st = useChatStore.getState();
  st.setProfiles(profiles);
  st.setOverview(overview);
  noteOverviewApplied();
}

function bindChatCatchUpRuntime() {
  setChatCatchUpRuntime({
    getUserId: () => currentUserId,
    chatAvailable: () => api.chatAvailable(),
    documentVisible,
    fetchOverviewResult: () => api.fetchOverviewResult(),
    fetchNewerMessages: (conversationId, after) =>
      api.fetchNewerMessages(conversationId, after),
    loadConversationMessages,
    getOverview: () => useChatStore.getState().overview,
    setOverview: (overview) => useChatStore.getState().setOverview(overview),
    getActiveConversationId: () => useChatStore.getState().activeConversationId,
    getConvMessages: (id) => useChatStore.getState().messagesByConv[id] ?? [],
    applyIncoming: (msg) => {
      useChatStore.getState().applyIncomingMessage(msg, documentVisible());
    },
    upsertConvMessages: (id, messages) => {
      useChatStore.getState().upsertConvMessages(id, messages);
    },
    hasBoardRef: (id) => Boolean(getBoardConversationRef(id)),
  });
}

async function refreshOverview(opts?: { force?: boolean }) {
  if (!api.chatAvailable() || !currentUserId) return;
  if (opts?.force || getNeedsChatCatchUp()) {
    await runChatCatchUp({ source: "manual", includeOverview: true });
    return;
  }
  await runPeriodicOverviewRefresh();
}

export function scheduleOverviewRefresh(delayMs = OVERVIEW_REALTIME_DEBOUNCE_MS) {
  if (overviewTimer) clearTimeout(overviewTimer);
  overviewTimer = setTimeout(() => {
    overviewTimer = null;
    void refreshOverview();
  }, delayMs);
}

/** Test/diagnostics */
export function getChatOverviewRefreshDiagnostics() {
  const catchUp = getChatCatchUpDiagnostics();
  return {
    lastOverviewAt: catchUp.lastOverviewAt,
    overviewInFlight: catchUp.inFlight,
    reconcileIntervalMs: RECONCILE_INTERVAL_MS,
    staleMs: OVERVIEW_STALE_MS,
    chatRealtimeLostAt,
    needsChatCatchUp: catchUp.needsChatCatchUp,
    channelStatus: catchUp.channelStatus,
    lastInsertAt: catchUp.lastInsertAt,
    lastInsertConversationId: catchUp.lastInsertConversationId,
    lastInsertMessageId: catchUp.lastInsertMessageId,
    lastCatchUpSkip: catchUp.lastCatchUpSkip,
    visible: catchUp.visible,
    crossTabBlocked: catchUp.crossTabBlocked,
  };
}

async function reconcileChatLive(opts?: { forceOverview?: boolean }) {
  const force = Boolean(opts?.forceOverview);
  const diag = getChatCatchUpDiagnostics();
  const overviewStale =
    force ||
    getNeedsChatCatchUp() ||
    !diag.lastOverviewAt ||
    Date.now() - diag.lastOverviewAt >= OVERVIEW_STALE_MS;
  await runChatCatchUp({
    source: "interval",
    includeOverview: overviewStale,
  });
}

function startReconcileInterval() {
  if (reconcileInterval) clearInterval(reconcileInterval);
  reconcileInterval = setInterval(() => {
    if (!documentVisible() || !currentUserId) return;
    void reconcileChatLive();
  }, RECONCILE_INTERVAL_MS);
}

function stopReconcileInterval() {
  if (reconcileInterval) clearInterval(reconcileInterval);
  reconcileInterval = null;
}

// ---------------------------------------------------------------------------
// Mark-read (lokalnie od razu, RPC z debounce)
// ---------------------------------------------------------------------------

export function markRead(conversationId: string) {
  clearChatNotifyDigest(conversationId);
  const at = new Date().toISOString();
  useChatStore.getState().markReadLocal(conversationId, at);
  pendingReadAt.set(conversationId, at);

  const existing = readTimers.get(conversationId);
  if (existing) clearTimeout(existing);
  readTimers.set(
    conversationId,
    setTimeout(() => {
      readTimers.delete(conversationId);
      const latest = pendingReadAt.get(conversationId);
      pendingReadAt.delete(conversationId);
      if (latest) void api.markConversationRead(conversationId, latest);
    }, 800),
  );
}

// ---------------------------------------------------------------------------
// Otwieranie rozmów / wątków / paginacja
// ---------------------------------------------------------------------------

/** Załaduj pierwszą stronę feedu bez zmiany aktywnej rozmowy (dyskusje itemów). */
export async function loadConversationMessages(conversationId: string) {
  const { messages, hasMore } = await api.fetchMessagesPage(conversationId);
  useChatStore.getState().upsertConvMessages(conversationId, messages, hasMore);
  const rootIds = messages.filter((m) => !m.threadRootId).map((m) => m.id);
  const counts = await api.fetchReplyCounts(rootIds);
  if (Object.keys(counts).length) useChatStore.getState().setReplyCounts(counts);
}

export async function openConversation(conversationId: string) {
  const st = useChatStore.getState();
  useStore.getState().setEditing(null);
  st.setHubTab("chat");
  st.setPanelMode("conversation");
  st.setRegistryFocus(null);
  st.setMediaConversationId(null);
  st.setActiveConversation(conversationId);
  markRead(conversationId);
  await loadConversationMessages(conversationId);
  void loadPinnedMessages(conversationId);
}

/** Desktop hub: otwórz decyzję/notatkę w prawym panelu. */
export function openRegistryInPanel(focus: {
  kind: "decision" | "note";
  id: string;
  conversationId: string;
  messageId: string | null;
  title?: string;
  body: string;
  note?: string;
  createdBy: string;
  at: string;
  groupId?: string | null;
  tagIds?: string[];
}) {
  const st = useChatStore.getState();
  useStore.getState().setEditing(null);
  st.setHubTab(focus.kind === "decision" ? "decisions" : "notes");
  st.setRegistryFocus({
    ...focus,
    title:
      focus.title?.trim() ||
      (focus.kind === "note"
        ? focus.body.trim().split(/\n/)[0]?.trim().slice(0, 120) || "Notatka"
        : ""),
    note: focus.note ?? "",
    groupId: focus.groupId ?? null,
    tagIds: focus.tagIds ?? [],
  });
  st.setMediaConversationId(null);
  st.setPanelMode(focus.kind === "decision" ? "decision" : "note");
}

/** Desktop hub: podgląd mediów rozmowy w prawym panelu. */
export function openMediaInPanel(conversationId: string) {
  const st = useChatStore.getState();
  useStore.getState().setEditing(null);
  st.setHubTab("media");
  st.setRegistryFocus(null);
  st.setActiveConversation(conversationId);
  st.setMediaConversationId(conversationId);
  st.setPanelMode("media");
  markRead(conversationId);
  void loadConversationMessages(conversationId);
}

/** Wróć do listy zadań w prawym panelu, zachowując kontekst hubu (aktywna rozmowa). */
export function showTodoInPanel(tab?: SidePanelTab) {
  if (tab) requestSidePanelTab(tab);
  useChatStore.getState().setPanelMode("todo");
}

/** Zamknij detal hubu w prawym panelu (twarde czyszczenie kontekstu). */
export function closeChatDetailPanel() {
  const st = useChatStore.getState();
  st.setPanelMode("todo");
  st.setRegistryFocus(null);
  st.setMediaConversationId(null);
  st.setActiveConversation(null);
  st.setActiveThread(null);
  setRouteHash({ view: "chat" });
}

export async function loadPinnedMessages(conversationId: string) {
  const pinned = await api.fetchPinnedMessages(conversationId);
  useChatStore.getState().setPinnedMessages(conversationId, pinned);
}

/** Przypnij/odepnij wątek (optimistic; realtime UPDATE dosynchronizuje innych). */
export async function pinThreadMessage(msg: ChatMessage, pinned: boolean) {
  const st = useChatStore.getState();
  if (msg.sendState) return;
  const optimistic: ChatMessage = {
    ...msg,
    pinnedAt: pinned ? new Date().toISOString() : null,
    pinnedBy: pinned ? st.userId : null,
  };
  st.markMessageState(optimistic);
  const { error } = await api.setMessagePinned(msg.id, pinned);
  if (error) {
    console.warn("[chat] pin thread failed:", error);
    st.markMessageState(msg);
  }
}

/** Zapisz nazwę wątku na rootcie (optimistic). */
export async function saveThreadTitle(
  msg: ChatMessage,
  title: string,
): Promise<{ error?: string }> {
  const cleaned = title.trim().slice(0, 200);
  if (!cleaned) return { error: "Podaj nazwę wątku." };
  const rootId = msg.threadRootId ?? msg.id;
  const st = useChatStore.getState();
  const root =
    (st.messagesByConv[msg.conversationId] ?? []).find((m) => m.id === rootId) ??
    (st.threadByRoot[rootId] ?? []).find((m) => m.id === rootId) ??
    msg;
  const optimistic: ChatMessage = { ...root, threadTitle: cleaned, threadRootId: null };
  st.markMessageState(optimistic);
  const { error } = await api.setThreadTitle(rootId, cleaned);
  if (error) {
    console.warn("[chat] set thread title failed:", error);
    st.markMessageState(root);
    return { error };
  }
  return {};
}

export async function archiveThread(
  msg: ChatMessage,
  archived: boolean,
): Promise<{ error?: string }> {
  const rootId = msg.threadRootId ?? msg.id;
  const st = useChatStore.getState();
  const root =
    (st.messagesByConv[msg.conversationId] ?? []).find((m) => m.id === rootId) ??
    msg;
  const optimistic: ChatMessage = {
    ...root,
    threadArchivedAt: archived ? new Date().toISOString() : null,
  };
  st.markMessageState(optimistic);
  const { error } = await api.setThreadArchived(rootId, archived);
  if (error) {
    st.markMessageState(root);
    return { error };
  }
  return {};
}

/** Usuń pusty wątek z listy (nazwa/pin) — wiadomość w czacie zostaje. */
export async function dissolveThread(msg: ChatMessage): Promise<{ error?: string }> {
  const rootId = msg.threadRootId ?? msg.id;
  const st = useChatStore.getState();
  const root =
    (st.messagesByConv[msg.conversationId] ?? []).find((m) => m.id === rootId) ??
    msg;
  const optimistic: ChatMessage = {
    ...root,
    threadTitle: null,
    pinnedAt: null,
    pinnedBy: null,
    threadArchivedAt: null,
  };
  st.markMessageState(optimistic);
  const { error } = await api.dissolveEmptyThread(rootId);
  if (error) {
    st.markMessageState(root);
    return { error };
  }
  return {};
}

/**
 * Przypisz samodzielną wiadomość (root bez odpowiedzi) do istniejącego wątku,
 * potem otwórz ten wątek.
 */
export async function attachMessageToExistingThread(
  msg: ChatMessage,
  threadRootId: string,
): Promise<{ error?: string }> {
  if (msg.id === threadRootId) {
    return { error: "Nie można przypisać wiadomości do samej siebie." };
  }
  if (msg.threadRootId) {
    return { error: "Wiadomość jest już w wątku." };
  }

  const st = useChatStore.getState();
  if ((st.replyCounts[msg.id] ?? 0) > 0) {
    return { error: "Ta wiadomość ma już odpowiedzi — otwórz jej wątek." };
  }

  const previous: ChatMessage = { ...msg };
  const previousReplyCount = st.replyCounts[threadRootId] ?? 0;
  const previousLast = st.threadLastReply[threadRootId];
  const optimistic: ChatMessage = {
    ...msg,
    threadRootId,
    threadTitle: null,
    pinnedAt: null,
    pinnedBy: null,
    threadArchivedAt: null,
  };

  st.markMessageState(optimistic);
  useChatStore.setState((s) => {
    const { [msg.id]: _drop, ...restThreads } = s.threadByRoot;
    const nextLast = (() => {
      if (previousLast && msg.createdAt < previousLast.at) {
        return s.threadLastReply;
      }
      return {
        ...s.threadLastReply,
        [threadRootId]: {
          at: msg.createdAt,
          authorUserId: msg.authorUserId,
        },
      };
    })();
    return {
      threadByRoot: restThreads,
      replyCounts: {
        ...s.replyCounts,
        [threadRootId]: previousReplyCount + 1,
        [msg.id]: 0,
      },
      threadLastReply: nextLast,
    };
  });

  const { error } = await api.attachMessageToThread(msg.id, threadRootId);
  if (error) {
    useChatStore.getState().markMessageState(previous);
    useChatStore.setState((s) => ({
      replyCounts: {
        ...s.replyCounts,
        [threadRootId]: previousReplyCount,
      },
      threadLastReply: previousLast
        ? { ...s.threadLastReply, [threadRootId]: previousLast }
        : (() => {
            const { [threadRootId]: _, ...rest } = s.threadLastReply;
            return rest;
          })(),
    }));
    return { error };
  }

  await openThread(threadRootId);
  return {};
}

/** Wyłącz odpowiedź z wątku — wraca jako normalna wiadomość w feedzie. */
export async function detachMessageFromExistingThread(
  msg: ChatMessage,
): Promise<{ error?: string }> {
  const rootId = msg.threadRootId;
  if (!rootId) {
    return { error: "To nie jest odpowiedź w wątku." };
  }

  const st = useChatStore.getState();
  const previous: ChatMessage = { ...msg };
  const previousReplyCount = st.replyCounts[rootId] ?? 0;
  const previousThread = st.threadByRoot[rootId] ?? [];
  const optimistic: ChatMessage = { ...msg, threadRootId: null };

  st.markMessageState(optimistic);
  useChatStore.setState((s) => {
    const thread = (s.threadByRoot[rootId] ?? []).filter((m) => m.id !== msg.id);
    return {
      threadByRoot: { ...s.threadByRoot, [rootId]: thread },
      replyCounts: {
        ...s.replyCounts,
        [rootId]: Math.max(0, previousReplyCount - 1),
      },
    };
  });

  const { error } = await api.detachMessageFromThread(msg.id);
  if (error) {
    useChatStore.getState().markMessageState(previous);
    useChatStore.setState((s) => ({
      threadByRoot: { ...s.threadByRoot, [rootId]: previousThread },
      replyCounts: {
        ...s.replyCounts,
        [rootId]: previousReplyCount,
      },
    }));
    return { error };
  }
  return {};
}

export async function loadOlderMessages(conversationId: string) {
  const list = useChatStore.getState().messagesByConv[conversationId] ?? [];
  const oldest = list.find((m) => !m.sendState);
  if (!oldest) return;
  const { messages, hasMore } = await api.fetchMessagesPage(conversationId, {
    createdAt: oldest.createdAt,
  });
  useChatStore.getState().upsertConvMessages(conversationId, messages, hasMore);
  const rootIds = messages.filter((m) => !m.threadRootId).map((m) => m.id);
  const counts = await api.fetchReplyCounts(rootIds);
  if (Object.keys(counts).length) useChatStore.getState().setReplyCounts(counts);
}

export async function openThread(rootId: string) {
  const st = useChatStore.getState();
  const convId = st.activeConversationId;
  st.setActiveThread(rootId);

  // Od razu seeduj cache z feedu — bez tego pierwsza odpowiedź nie ma gdzie
  // wylądować w UI (patchEverywhere wymaga istniejącej listy wątku / tworzy
  // ją dopiero po sendzie, a widok czytał pusty fallback).
  const feed = [
    ...(convId ? st.messagesByConv[convId] ?? [] : []),
    ...(st.focusFeed?.conversationId === convId ? st.focusFeed.messages : []),
  ];
  const root = feed.find((m) => m.id === rootId);
  const existing = st.threadByRoot[rootId];
  if (!existing?.length) {
    st.setThreadMessages(rootId, root ? [root] : []);
  }

  if (convId) {
    const cur =
      typeof window !== "undefined"
        ? parseAppHash(window.location.hash)
        : null;
    const already =
      cur?.view === "conversation" &&
      cur.conversationId === convId &&
      cur.threadRootId === rootId;
    if (!already) {
      pushRouteHash({
        view: "conversation",
        conversationId: convId,
        threadRootId: rootId,
      });
    }
    rememberRecentThread(
      root ?? {
        id: rootId,
        conversationId: convId,
        title: "Wątek",
      },
    );
    useChatStore.getState().markThreadSeen(rootId);
  }

  const msgs = await api.fetchThreadMessages(rootId);
  const pending = (useChatStore.getState().threadByRoot[rootId] ?? []).filter(
    (m) => Boolean(m.sendState),
  );
  const base = msgs.length > 0 ? msgs : root ? [root] : [];
  useChatStore.getState().setThreadMessages(rootId, mergeMessages(base, pending));
  const resolvedRoot = base.find((m) => m.id === rootId);
  if (resolvedRoot) {
    rememberRecentThread(resolvedRoot);
    useChatStore.getState().markThreadSeen(rootId);
  }
}

// ---------------------------------------------------------------------------
// Wysyłka + outbox (idempotentna dzięki UUID klienta)
// ---------------------------------------------------------------------------

export interface SendOptions {
  conversationId: string;
  body: string;
  kind?: MessageKind;
  payload?: MessagePayload;
  mentions?: string[];
  threadRootId?: string | null;
  replyToMessageId?: string | null;
}

export function buildOutgoingMessage(opts: SendOptions, userId: string): ChatMessage {
  return {
    id: uid(),
    conversationId: opts.conversationId,
    authorUserId: userId,
    kind: opts.kind ?? "text",
    body: opts.body.trim(),
    payload: opts.payload ?? {},
    mentions: opts.mentions ?? [],
    threadRootId: opts.threadRootId ?? null,
    replyToMessageId: opts.replyToMessageId ?? null,
    createdAt: new Date().toISOString(),
    editedAt: null,
    deletedAt: null,
    pinnedAt: null,
    pinnedBy: null,
    threadTitle: null,
    threadArchivedAt: null,
    links: [],
    attachments: [],
    reactions: [],
    votes: [],
    sendState: "pending",
  };
}

export function sendChatMessage(opts: SendOptions): ChatMessage | null {
  const st = useChatStore.getState();
  if (!st.userId) return null;
  const body = opts.body.trim();
  // GIF i galeria niosą treść w payloadzie; pozostałe kindy wymagają tekstu.
  if (!body && opts.kind !== "gif" && opts.kind !== "gallery") return null;

  const msg = buildOutgoingMessage({ ...opts, body }, st.userId);
  st.enqueueOutbox({ message: msg, attempts: 0 });
  st.applyIncomingMessage(msg, true);
  void flushOutbox();
  return msg;
}

/** Ankieta: pytanie w body, opcje w payload.poll (głosy w poll_votes). */
export function sendPollMessage(
  conversationId: string,
  question: string,
  optionLabels: string[],
  threadRootId: string | null = null,
): ChatMessage | null {
  const options: PollOption[] = optionLabels
    .map((label) => label.trim())
    .filter(Boolean)
    .map((label) => ({ id: uid(), label }));
  if (options.length < 2) return null;
  return sendChatMessage({
    conversationId,
    body: question,
    kind: "poll",
    payload: { poll: { options } },
    threadRootId,
  });
}

/** Mini checklista: tytuł w body, punkty w payload.checklist.items. */
export function sendChecklistMessage(
  conversationId: string,
  title: string,
  itemLabels: string[],
  threadRootId: string | null = null,
): ChatMessage | null {
  const items: ChatChecklistItem[] = itemLabels
    .map((text) => text.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((text) => ({ id: uid(), text: text.slice(0, 120), done: false }));
  if (!title.trim() || items.length < 1) return null;
  return sendChatMessage({
    conversationId,
    body: title.trim().slice(0, 200),
    kind: "checklist",
    payload: { checklist: { items } },
    threadRootId,
  });
}

export function sendGifMessage(
  conversationId: string,
  url: string,
  threadRootId: string | null = null,
): ChatMessage | null {
  return sendChatMessage({
    conversationId,
    body: "",
    kind: "gif",
    payload: { gif: { url } },
    threadRootId,
  });
}

/** Wiadomość głosowa: nagranie jako załącznik — zawsze legacy Storage (nie R2). */
export async function sendVoiceMessage(
  conversationId: string,
  file: File,
  durationSec: number,
  threadRootId: string | null = null,
): Promise<{ error?: string }> {
  return sendChatMessageWithFiles({
    conversationId,
    body: "",
    kind: "voice",
    payload: { voice: { durationSec } },
    threadRootId,
    files: [file],
    forceLegacy: true,
    attachMode: "file",
  });
}

/**
 * Wysyłka z załącznikami — wymaga online (upload do Storage/R2 po INSERT wiersza;
 * plików nie da się bezpiecznie persystować w outboxie JSON).
 */
export async function sendChatMessageWithFiles(
  opts: SendOptions & {
    files: File[];
    attachMode?: "photo" | "file";
    officeMode?: "attachment" | "editable";
    forceLegacy?: boolean;
    orgId?: string | null;
    orgMediaPipeline?: string | null;
  },
): Promise<{ error?: string }> {
  const st = useChatStore.getState();
  if (!st.userId) return { error: "Brak zalogowanego użytkownika." };
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return { error: "Załączniki wymagają połączenia z internetem." };
  }
  const msg = buildOutgoingMessage(opts, st.userId);
  if (!msg.body && !opts.files.length) return {};

  const officeMode = opts.officeMode ?? "attachment";
  // Placeholdery od razu — użytkownik widzi kafle plików + „Wysyłanie…”.
  msg.attachments = opts.files.map((f) => ({
    id: `pending-${uid()}`,
    messageId: msg.id,
    bucketPath: "pending:",
    thumbPath: null,
    fileName: f.name,
    mimeType: f.type || "application/octet-stream",
    sizeBytes: f.size,
    width: null,
    height: null,
    attachIntent: officeMode === "editable" ? "editable" : "attachment",
  }));

  // Bez outboxu: flushOutbox mógłby potem nadpisać wiadomość bez załączników.
  st.applyIncomingMessage(msg, true);

  const { error } = await api.insertMessage(msg);
  if (error) {
    markFailed(msg);
    return { error };
  }

  const { attachments, errors } = await uploadAttachmentsForMessage(
    msg.conversationId,
    msg.id,
    opts.files,
    {
      orgId: opts.orgId,
      orgMediaPipeline: opts.orgMediaPipeline,
      attachMode: opts.attachMode ?? "file",
      officeMode,
      forceLegacy: opts.forceLegacy === true || opts.kind === "voice",
    },
  );

  if (attachments.length === 0 && errors.length > 0) {
    const errText = errors.join("\n");
    const failed: ChatMessage = {
      ...msg,
      attachments: [],
      sendState: "failed",
      sendError: errText,
    };
    useChatStore.getState().markMessageState(failed);
    return { error: errText };
  }

  useChatStore.getState().markMessageState({
    ...msg,
    attachments,
    sendState: undefined,
    sendError: undefined,
  });
  void enrichLinkPreview({ ...msg, attachments });
  return errors.length ? { error: errors.join("\n") } : {};
}

// ---------------------------------------------------------------------------
// Podgląd linków (OG scraping przez funkcję Edge, dopinany po wysyłce)
// ---------------------------------------------------------------------------

const enrichedPreviewIds = new Set<string>();

async function enrichLinkPreview(msg: ChatMessage) {
  if (msg.kind !== "text" || msg.payload.linkPreview) return;
  if (msg.attachments?.length) return;
  const url = firstUrl(msg.body);
  if (!url || enrichedPreviewIds.has(msg.id)) return;
  enrichedPreviewIds.add(msg.id);

  const preview = await api.fetchLinkPreview(url);
  if (!preview) return;
  const payload: MessagePayload = { ...msg.payload, linkPreview: preview };
  const { error } = await api.updateMessagePayload(msg.id, payload);
  if (error) return;
  useChatStore.getState().markMessageState({ ...msg, payload, sendState: undefined });
}

let flushing = false;

export async function flushOutbox() {
  if (flushing || !api.chatAvailable() || !currentUserId) return;
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  flushing = true;
  try {
    // snapshot — nowe wpisy w trakcie złapie kolejny flush
    const entries = [...useChatStore.getState().outbox].filter(
      (e) => e.message.sendState !== "failed",
    );
    for (const entry of entries) {
      const st = useChatStore.getState();
      try {
        const { error } = await api.insertMessage(entry.message);
        if (error) {
          // Błąd logiczny (RLS/walidacja) — retry nic nie da.
          console.warn("[chat] send rejected:", error);
          markFailed(entry.message);
          continue;
        }
        st.removeFromOutbox(entry.message.id);
        st.markMessageState({ ...entry.message, sendState: undefined });
        void enrichLinkPreview(entry.message);
      } catch (err) {
        // Błąd sieci — zostaw w outboxie; po limicie prób oznacz failed.
        const attempts = entry.attempts + 1;
        if (attempts >= MAX_SEND_ATTEMPTS) {
          markFailed(entry.message);
        } else {
          st.updateOutbox(entry.message.id, { attempts });
        }
        console.warn("[chat] send deferred:", err);
      }
    }
  } finally {
    flushing = false;
  }
}

function markFailed(msg: ChatMessage) {
  const st = useChatStore.getState();
  const failed: ChatMessage = { ...msg, sendState: "failed" };
  st.updateOutbox(msg.id, { message: failed, attempts: MAX_SEND_ATTEMPTS });
  st.markMessageState(failed);
}

export function retryFailedMessage(messageId: string) {
  const st = useChatStore.getState();
  const entry = st.outbox.find((e) => e.message.id === messageId);
  if (!entry) return;
  const pending: ChatMessage = { ...entry.message, sendState: "pending" };
  st.updateOutbox(messageId, { message: pending, attempts: 0 });
  st.markMessageState(pending);
  void flushOutbox();
}

export function discardFailedMessage(messageId: string) {
  const st = useChatStore.getState();
  const entry = st.outbox.find((e) => e.message.id === messageId);
  st.removeFromOutbox(messageId);
  if (entry) {
    st.markMessageState({
      ...entry.message,
      deletedAt: new Date().toISOString(),
      sendState: undefined,
    });
  }
}

// ---------------------------------------------------------------------------
// Edycja / kasowanie (optimistic, LWW na własnym wierszu)
// ---------------------------------------------------------------------------

export async function editChatMessage(
  msg: ChatMessage,
  body: string,
  mentions: string[] = msg.mentions,
) {
  const st = useChatStore.getState();
  st.markMessageState({ ...msg, body, mentions, editedAt: new Date().toISOString() });
  const { error } = await api.updateMessageBody(msg.id, body, mentions);
  if (error) console.warn("[chat] edit failed:", error);
}

// ---------------------------------------------------------------------------
// Reakcje / głosy w ankietach (optimistic + realtime dosynchronizuje resztę)
// ---------------------------------------------------------------------------

export async function toggleReaction(msg: ChatMessage, emoji: string) {
  const st = useChatStore.getState();
  if (!st.userId || msg.sendState) return;
  const userId = st.userId;
  const reaction: ChatReaction = { messageId: msg.id, userId, emoji };
  const myReactions = (msg.reactions ?? []).filter((r) => r.userId === userId);
  const mineSame = myReactions.some((r) => r.emoji === emoji);
  const mineOthers = myReactions.filter((r) => r.emoji !== emoji);

  if (mineSame) {
    // Ponowne kliknięcie tej samej emotki = cofnięcie.
    st.applyReactionChange(reaction, true);
    const { error } = await api.removeReaction(reaction);
    if (error) {
      console.warn("[chat] reaction failed:", error);
      st.applyReactionChange(reaction, false);
    }
    return;
  }

  // Jedna reakcja na użytkownika: usuń poprzednie, dodaj nową.
  for (const prev of mineOthers) {
    st.applyReactionChange(prev, true);
  }
  st.applyReactionChange(reaction, false);

  if (mineOthers.length > 0) {
    const { error: clearErr } = await api.removeMyReactionsOnMessage(msg.id, userId);
    if (clearErr) {
      console.warn("[chat] reaction clear failed:", clearErr);
      for (const prev of mineOthers) st.applyReactionChange(prev, false);
      st.applyReactionChange(reaction, true);
      return;
    }
  }

  const { error } = await api.addReaction(reaction);
  if (error) {
    console.warn("[chat] reaction failed:", error);
    st.applyReactionChange(reaction, true);
    for (const prev of mineOthers) st.applyReactionChange(prev, false);
  }
}

/** Głos w ankiecie: ta sama opcja = cofnięcie głosu, inna = zmiana. */
export async function votePoll(msg: ChatMessage, optionId: string) {
  const st = useChatStore.getState();
  if (!st.userId || msg.sendState) return;
  const current = (msg.votes ?? []).find((v) => v.userId === st.userId);
  if (current && current.optionId === optionId) {
    st.applyVoteChange({ messageId: msg.id, userId: st.userId, optionId }, true);
    const { error } = await api.deletePollVote(msg.id, st.userId);
    if (error) st.applyVoteChange(current, false);
    return;
  }
  const vote = { messageId: msg.id, userId: st.userId, optionId };
  st.applyVoteChange(vote, false);
  const { error } = await api.upsertPollVote(vote);
  if (error) {
    console.warn("[chat] vote failed:", error);
    if (current) st.applyVoteChange(current, false);
    else st.applyVoteChange(vote, true);
  }
}

/** Odhacz / odznacz punkt mini-checklisty (wspólny stan w payloadzie). */
export async function toggleChecklistItem(msg: ChatMessage, itemId: string) {
  const st = useChatStore.getState();
  if (!st.userId || msg.sendState || msg.kind !== "checklist") return;
  const prevItems = msg.payload.checklist?.items ?? [];
  const optimistic = prevItems.map((it) =>
    it.id === itemId ? { ...it, done: !it.done } : it,
  );
  st.markMessageState({
    ...msg,
    payload: { ...msg.payload, checklist: { items: optimistic } },
  });
  const { items, error } = await api.toggleChecklistItem(msg.id, itemId);
  if (error) {
    console.warn("[chat] checklist toggle failed:", error);
    st.markMessageState(msg);
    return;
  }
  if (items) {
    const latest =
      useChatStore.getState().messagesByConv[msg.conversationId]?.find((m) => m.id === msg.id) ??
      useChatStore.getState().threadByRoot[msg.threadRootId ?? ""]?.find((m) => m.id === msg.id) ??
      msg;
    st.markMessageState({
      ...latest,
      payload: { ...latest.payload, checklist: { items } },
    });
  }
}

// ---------------------------------------------------------------------------
// Prefs rozmowy: ulubione / wyciszenie / oznacz nieprzeczytane
// ---------------------------------------------------------------------------

export async function pinConversation(conversationId: string, pinned: boolean) {
  useChatStore.getState().patchOverviewEntry(conversationId, {
    myPinnedAt: pinned ? new Date().toISOString() : null,
  });
  const { error } = await api.setConversationPinned(conversationId, pinned);
  if (error) console.warn("[chat] pin failed:", error);
  scheduleOverviewRefresh(400);
}

export async function archiveConversation(conversationId: string, archived: boolean) {
  const entry = useChatStore.getState().overview.find((c) => c.id === conversationId);
  const myUserId = useChatStore.getState().userId;
  if (
    archived &&
    entry &&
    entry.kind === "dm" &&
    entry.members.length === 1 &&
    entry.members[0]?.userId === myUserId
  ) {
    return { error: "Notatnika nie można archiwizować." };
  }
  const prevArchivedAt = entry?.myArchivedAt ?? null;
  useChatStore.getState().patchOverviewEntry(conversationId, {
    myArchivedAt: archived ? new Date().toISOString() : null,
  });
  const { error } = await api.setConversationArchived(conversationId, archived);
  if (error) {
    console.warn("[chat] archive failed:", error);
    useChatStore.getState().patchOverviewEntry(conversationId, {
      myArchivedAt: prevArchivedAt,
    });
  }
  scheduleOverviewRefresh(400);
  return { error };
}

export const MUTE_PRESETS: { label: string; minutes: number | null }[] = [
  { label: "1 godzina", minutes: 60 },
  { label: "8 godzin", minutes: 8 * 60 },
  { label: "24 godziny", minutes: 24 * 60 },
  { label: "7 dni", minutes: 7 * 24 * 60 },
  { label: "Na zawsze", minutes: null },
];

/** minutes = null → na zawsze; unmute przez muteConversationOff. */
export async function muteConversation(conversationId: string, minutes: number | null) {
  const until =
    minutes === null
      ? "infinity"
      : new Date(Date.now() + minutes * 60_000).toISOString();
  useChatStore.getState().patchOverviewEntry(conversationId, { myMutedUntil: until });
  const { error } = await api.setConversationMute(conversationId, until);
  if (error) console.warn("[chat] mute failed:", error);
  scheduleOverviewRefresh(400);
}

export async function unmuteConversation(conversationId: string) {
  useChatStore.getState().patchOverviewEntry(conversationId, { myMutedUntil: null });
  const { error } = await api.setConversationMute(conversationId, null);
  if (error) console.warn("[chat] unmute failed:", error);
  scheduleOverviewRefresh(400);
}

/** Przekaż wątek do innej rozmowy (autor = przekazujący). */
export async function forwardChatThread(
  msg: ChatMessage,
  targetConversationId: string,
): Promise<{ error?: string; newRootId?: string }> {
  const rootId = msg.threadRootId ?? msg.id;
  const { data, error } = await api.forwardMessageThread(rootId, targetConversationId);
  if (error) return { error };
  scheduleOverviewRefresh(200);
  void loadConversationMessages(targetConversationId);
  return { newRootId: data?.newRootId };
}

/** Przenieś wątek (voice + załączniki); stub w źródle. */
export async function moveChatThread(
  msg: ChatMessage,
  targetConversationId: string,
): Promise<{ error?: string; rootId?: string }> {
  const rootId = msg.threadRootId ?? msg.id;
  const fromId = msg.conversationId;
  const { data, error } = await api.moveMessageThread(rootId, targetConversationId);
  if (error) return { error };

  useChatStore.setState((s) => {
    const drop = (list: ChatMessage[]) =>
      list.filter((m) => m.id !== rootId && m.threadRootId !== rootId);
    const messagesByConv = { ...s.messagesByConv };
    if (messagesByConv[fromId]) {
      messagesByConv[fromId] = drop(messagesByConv[fromId]);
    }
    const pinnedByConv = { ...s.pinnedByConv };
    if (pinnedByConv[fromId]) {
      pinnedByConv[fromId] = drop(pinnedByConv[fromId]);
    }
    const threadByRoot = { ...s.threadByRoot };
    delete threadByRoot[rootId];
    let focusFeed = s.focusFeed;
    if (focusFeed?.conversationId === fromId) {
      focusFeed = { ...focusFeed, messages: drop(focusFeed.messages) };
    }
    return { messagesByConv, pinnedByConv, threadByRoot, focusFeed };
  });

  scheduleOverviewRefresh(200);
  void loadConversationMessages(fromId);
  void loadConversationMessages(targetConversationId);
  return { rootId: data?.rootId ?? rootId };
}

export async function markUnread(conversationId: string) {
  useChatStore.getState().patchOverviewEntry(conversationId, { myMarkedUnread: true });
  const { error } = await api.markConversationUnread(conversationId);
  if (error) console.warn("[chat] mark unread failed:", error);
}

// ---------------------------------------------------------------------------
// Skok do wiadomości (cytat / decyzja / notatka / wynik wyszukiwania):
// wiadomość w załadowanym feedzie → flash; poza nim → okno kontekstowe ±10
// doładowywane w obie strony (bez dociągania całej historii).
// ---------------------------------------------------------------------------

export async function jumpToMessage(conversationId: string, messageId: string) {
  const st = useChatStore.getState();

  const focus = st.focusFeed;
  if (focus?.conversationId === conversationId) {
    const inFocus = focus.messages.find(
      (m) => m.id === messageId || m.threadRootId === messageId,
    );
    if (inFocus) {
      st.setFlashMessage(inFocus.threadRootId ?? messageId);
      return;
    }
  }

  const tail = st.messagesByConv[conversationId] ?? [];
  const inTail = tail.find((m) => m.id === messageId);
  if (inTail) {
    st.setFocusFeed(null);
    st.setFlashMessage(messageId);
    return;
  }

  const ctx = await api.fetchMessagesAround(conversationId, messageId);
  if (!ctx || !ctx.messages.length) return;
  const after = useChatStore.getState();
  after.setFocusFeed({
    conversationId,
    anchorId: ctx.pivotId,
    messages: ctx.messages,
    hasOlder: ctx.hasOlder,
    hasNewer: ctx.hasNewer,
  });
  after.setFlashMessage(ctx.pivotId);
  const rootIds = ctx.messages.filter((m) => !m.threadRootId).map((m) => m.id);
  const counts = await api.fetchReplyCounts(rootIds);
  if (Object.keys(counts).length) useChatStore.getState().setReplyCounts(counts);
}

let focusLoading = false;

export async function loadOlderFocus() {
  const focus = useChatStore.getState().focusFeed;
  if (!focus || !focus.hasOlder || focusLoading) return;
  focusLoading = true;
  try {
    const oldest = focus.messages[0];
    if (!oldest) return;
    const { messages, hasMore } = await api.fetchMessagesPage(focus.conversationId, {
      createdAt: oldest.createdAt,
    });
    useChatStore.getState().prependFocusMessages(messages, hasMore);
  } finally {
    focusLoading = false;
  }
}

export async function loadNewerFocus() {
  const focus = useChatStore.getState().focusFeed;
  if (!focus || !focus.hasNewer || focusLoading) return;
  focusLoading = true;
  try {
    const newest = focus.messages[focus.messages.length - 1];
    if (!newest) return;
    const { messages, hasMore } = await api.fetchNewerMessages(focus.conversationId, {
      createdAt: newest.createdAt,
    });
    useChatStore.getState().appendFocusMessages(messages, hasMore);
  } finally {
    focusLoading = false;
  }
}

/** Wyjście z okna kontekstowego z powrotem do ogona rozmowy. */
export function returnToLatest(conversationId: string) {
  const st = useChatStore.getState();
  st.setFocusFeed(null);
  st.setFlashMessage(null);
  if (!(st.messagesByConv[conversationId] ?? []).length) {
    void loadConversationMessages(conversationId);
  }
}

export async function deleteChatMessage(msg: ChatMessage) {
  const st = useChatStore.getState();
  if (msg.sendState) {
    discardFailedMessage(msg.id);
    return;
  }
  if (!st.userId) return;
  const deletedAt = new Date().toISOString();
  st.markMessageState({ ...msg, deletedAt });
  const mirrors = Object.values(st.messagesByConv).flatMap((list) =>
    list.filter(
      (m) =>
        !m.deletedAt &&
        m.payload?.boardMirror?.role === "reply" &&
        m.payload.boardMirror.sourceMessageId === msg.id,
    ),
  );
  for (const mirror of mirrors) {
    useChatStore.getState().markMessageState({ ...mirror, deletedAt });
  }
  const { error } = await api.softDeleteMessage(msg.id, st.userId);
  if (error) {
    console.warn("[chat] delete failed:", error);
    return;
  }
  // SharePoint: przenieś foldery do _Usuniete (późniejszy purge). Nie blokuj UI.
  void import("@/lib/chat/galleryApi")
    .then(({ markSpDeletedForMessage }) => markSpDeletedForMessage(msg.id))
    .then((res) => {
      if (res.error) console.warn("[chat] sp mark deleted:", res.error);
      else if (res.data?.errors?.length) {
        console.warn("[chat] sp mark deleted partial:", res.data.errors);
      }
    })
    .catch((e) => console.warn("[chat] sp mark deleted:", e));
}

// ---------------------------------------------------------------------------
// Tworzenie rozmów
// ---------------------------------------------------------------------------

export async function startDm(memberIds: string[]): Promise<string | null> {
  const { id, error } = await api.createConversation("dm", { memberIds });
  if (error || !id) {
    console.warn("[chat] dm create failed:", error);
    return null;
  }
  await refreshOverview();
  return id;
}

/**
 * Idempotentnie tworzy / odzyskuje prywatny Notatnik (solo-DM).
 * RPC dokleja callera → memberIds: [] daje dm_key = userId.
 */
export async function ensureSelfNotes(): Promise<string | null> {
  const myUserId = useChatStore.getState().userId;
  if (!myUserId) return null;
  const existing = useChatStore
    .getState()
    .overview.find(
      (e) =>
        e.kind === "dm" &&
        e.members.length === 1 &&
        e.members[0]?.userId === myUserId,
    );
  if (existing) {
    if (existing.myArchivedAt) {
      await archiveConversation(existing.id, false);
    }
    return existing.id;
  }
  const { id, error } = await api.createConversation("dm", { memberIds: [] });
  if (error || !id) {
    console.warn("[chat] self notes create failed:", error);
    return null;
  }
  await refreshOverview();
  return id;
}

/** Otwórz Notatnik (utwórz jeśli brak). */
export type SelfNotesOpenIntent = "compose" | "gallery";

export async function openSelfNotes(opts?: {
  intent?: SelfNotesOpenIntent;
}): Promise<string | null> {
  const st = useChatStore.getState();
  if (opts?.intent) st.setPendingOpenIntent(opts.intent);
  const id = await ensureSelfNotes();
  if (!id) {
    useChatStore.getState().setPendingOpenIntent(null);
    return null;
  }
  await openConversation(id);
  const after = useChatStore.getState();
  after.setHubCollapsed(false);
  if (opts?.intent) after.setActiveThread(null);
  return id;
}

export async function createChannel(
  name: string,
  isPublic: boolean,
  memberIds: string[],
): Promise<string | null> {
  const { id, error } = await api.createConversation("channel", {
    name,
    isPublic,
    memberIds,
  });
  if (error || !id) {
    console.warn("[chat] channel create failed:", error);
    return null;
  }
  await refreshOverview();
  return id;
}

export async function inviteMember(
  conversationId: string,
  userId: string,
): Promise<{ error?: string }> {
  const { error } = await api.inviteToConversation(conversationId, userId);
  if (!error) await refreshOverview();
  return { error };
}

export async function removeMember(
  conversationId: string,
  userId: string,
): Promise<{ error?: string }> {
  const { error } = await api.removeFromConversation(conversationId, userId);
  if (!error) await refreshOverview();
  return { error };
}

export async function setChannelMemberRole(
  conversationId: string,
  userId: string,
  role: "admin" | "member",
): Promise<{ error?: string }> {
  const { error } = await api.setMemberRole(conversationId, userId, role);
  if (!error) await refreshOverview();
  return { error };
}

export async function setChannelIcon(
  conversationId: string,
  file: File | null,
): Promise<{ error?: string }> {
  if (file) {
    const { path, error } = await uploadChannelIcon(conversationId, file);
    if (error || !path) return { error: error ?? "Upload nieudany." };
    const { error: updErr } = await api.updateConversationIcon(conversationId, path);
    if (updErr) return { error: updErr };
  } else {
    const { error } = await api.updateConversationIcon(conversationId, null);
    if (error) return { error };
  }
  await refreshOverview();
  return {};
}

/** Ustaw ikonę z biblioteki propozycji (`preset:{id}`) albo wyczyść. */
export async function setChannelIconPreset(
  conversationId: string,
  presetId: string | null,
): Promise<{ error?: string }> {
  const iconUrl = presetId ? channelPresetIconUrl(presetId) : null;
  if (presetId && !findChannelPreset(presetId)) {
    return { error: "Nieznana propozycja ikony." };
  }
  const { error } = await api.updateConversationIcon(conversationId, iconUrl);
  if (error) return { error };
  await refreshOverview();
  return {};
}

export async function setChannelName(
  conversationId: string,
  name: string,
): Promise<{ error?: string }> {
  const trimmed = name.trim();
  const { error } = await api.updateConversationName(conversationId, trimmed);
  if (error) return { error };
  useChatStore.getState().patchOverviewEntry(conversationId, { name: trimmed });
  await refreshOverview();
  return {};
}

export async function setChannelPublic(
  conversationId: string,
  isPublic: boolean,
): Promise<{ error?: string }> {
  const { error } = await api.updateConversationPublic(conversationId, isPublic);
  if (error) return { error };
  useChatStore.getState().patchOverviewEntry(conversationId, { isPublic });
  await refreshOverview();
  return {};
}

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------

function incomingAlreadySeen(msg: ChatMessage): boolean {
  const st = useChatStore.getState();
  if ((st.messagesByConv[msg.conversationId] ?? []).some((m) => m.id === msg.id)) return true;
  if (
    st.focusFeed?.conversationId === msg.conversationId &&
    st.focusFeed.messages.some((m) => m.id === msg.id)
  ) {
    return true;
  }
  return st.overview.find((c) => c.id === msg.conversationId)?.lastMessage?.id === msg.id;
}

function handleIncomingMessage(msg: ChatMessage) {
  const st = useChatStore.getState();
  const visible = documentVisible();
  const seen = incomingAlreadySeen(msg);
  // Zawsze zapisz wiadomość w feedzie (również komentarze Tablic — osadzone
  // ConversationView czyta z messagesByConv); overview jej nie zawiera.
  const known = st.applyIncomingMessage(msg, visible);

  // Komentarz tematu Tablicy: NIE jest rozmową czatu — bez odświeżania listy,
  // bez dźwięku/powiadomienia czatu; obsługuje go moduł Tablice.
  const boardRef = getBoardConversationRef(msg.conversationId);
  if (boardRef) {
    emitBoardChatEvent({ type: "message", message: msg, ref: boardRef });
    return;
  }
  if (!known) {
    if (!seen) void handleUnknownConversationMessage(msg);
    return;
  }
  if (!seen) finishIncomingMessage(msg, visible);
}

/**
 * Rozmowy nie ma w overview. To albo nowa rozmowa czatu (→ odśwież listę),
 * albo komentarz tematu Tablicy utworzonego przed chwilą (→ zarejestruj i
 * przekaż modułowi Tablice; Tablice nigdy nie trafiają do overview).
 */
async function handleUnknownConversationMessage(msg: ChatMessage) {
  const ref = await api.resolveBoardConversation(msg.conversationId);
  if (ref) {
    addBoardConversationRef(msg.conversationId, ref);
    emitBoardChatEvent({ type: "message", message: msg, ref });
    return;
  }
  scheduleOverviewRefresh();
  finishIncomingMessage(msg, documentVisible());
}

function finishIncomingMessage(msg: ChatMessage, visible: boolean) {
  const st = useChatStore.getState();
  // patrzę na tę rozmowę → od razu przeczytane
  if (
    visible &&
    st.activeConversationId === msg.conversationId &&
    msg.authorUserId !== st.userId &&
    !msg.threadRootId
  ) {
    markRead(msg.conversationId);
  }
  maybePlayIncomingAlert(msg, visible);
}

/** Ping + wibracja + (w tle) lokalny toast OS, gdy nie jesteśmy w tej rozmowie. */
function maybePlayIncomingAlert(msg: ChatMessage, visible: boolean) {
  const st = useChatStore.getState();
  if (!st.userId || msg.authorUserId === st.userId) return;
  if (msg.kind === "system" || msg.deletedAt) return;

  const entry = st.overview.find((c) => c.id === msg.conversationId);
  if (entry) {
    if (entry.myArchivedAt) return;
    if (isMuted(entry)) return;
    if (entry.myNotify === "none") return;
    if (entry.myNotify === "mentions" && !msg.mentions.includes(st.userId)) return;
  }

  const viewingLive =
    visible &&
    st.activeConversationId === msg.conversationId &&
    !msg.threadRootId;
  if (viewingLive) return;

  // Otwarta aplikacja (inna rozmowa / hub): dźwięk + wibracja w karcie.
  if (visible) {
    playIncomingMessageAlert();
    return;
  }

  // Karta w tle: Web Push z serwera (jeśli jest subskrypcja) albo lokalny toast ze stackiem.
  void (async () => {
    if (await hasActivePushSubscription()) return;
    playIncomingMessageAlert();
    const author =
      st.profiles[msg.authorUserId]?.displayName ||
      entry?.members.find((m) => m.userId === msg.authorUserId)?.displayName ||
      "Ktoś";
    const title =
      entry?.kind === "channel"
        ? `#${entry.name ?? "kanał"}`
        : entry?.kind === "item"
          ? "Dyskusja"
          : author;
    const bodyPreview =
      msg.kind === "gif"
        ? "GIF"
        : msg.kind === "voice"
          ? "Wiadomość głosowa"
          : msg.kind === "poll"
            ? "Ankieta"
            : msg.kind === "checklist"
              ? `Checklista: ${msg.body || "…"}`
              : (msg.body || "Nowa wiadomość").replace(/\s+/g, " ").trim().slice(0, 100);
    const line =
      entry?.kind === "dm" ? bodyPreview : `${author}: ${bodyPreview}`;
    const digest = pushChatNotifyDigest(msg.conversationId, title, line);
    const formatted = formatChatNotifyDigest(digest);
    showLocalNotification(formatted.title, formatted.body, {
      tag: `chat-${msg.conversationId}`,
      url: `/#/czat/${msg.conversationId}`,
    });
  })();
}

function teardownRealtime() {
  channelGeneration += 1;
  if (resubscribeTimer) {
    clearTimeout(resubscribeTimer);
    resubscribeTimer = null;
  }
  if (channel && supabase) {
    void supabase.removeChannel(channel);
    channel = null;
  }
}

async function ensureRealtimeAuth() {
  if (!supabase) return;
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (token) {
    await supabase.realtime.setAuth(token);
  }
}

function scheduleRealtimeResubscribe(userId: string) {
  if (resubscribeTimer || currentUserId !== userId) return;
  resubscribeTimer = setTimeout(() => {
    resubscribeTimer = null;
    if (currentUserId !== userId) return;
    void setupRealtime(userId);
  }, 1500);
}

async function setupRealtime(userId: string) {
  if (!supabase) return;
  teardownRealtime();
  const gen = channelGeneration;
  await ensureRealtimeAuth();
  if (gen !== channelGeneration || currentUserId !== userId) return;

  channel = supabase
    .channel(`chat-${userId}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "messages" },
      (payload) => {
        const msg = api.rowToMessage(payload.new as Record<string, unknown>, false);
        noteChatMessageInsert({
          conversationId: msg.conversationId,
          messageId: msg.id,
        });
        handleIncomingMessage(msg);
      },
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "messages" },
      (payload) => {
        // edycja/soft delete — merge zachowuje znane zagnieżdżenia
        useChatStore
          .getState()
          .markMessageState(api.rowToMessage(payload.new as Record<string, unknown>, false));
      },
    )
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "message_attachments" },
      (payload) => {
        const att = api.rowToAttachment(payload.new as Record<string, unknown>);
        useChatStore.getState().attachToMessage(att);
      },
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "message_reactions" },
      (payload) => {
        const row = (payload.eventType === "DELETE" ? payload.old : payload.new) as
          | Record<string, unknown>
          | null;
        if (!row?.message_id) return;
        useChatStore.getState().applyReactionChange(
          {
            messageId: row.message_id as string,
            userId: row.user_id as string,
            emoji: (row.emoji as string) ?? "",
          },
          payload.eventType === "DELETE",
        );
      },
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "poll_votes" },
      (payload) => {
        const row = (payload.eventType === "DELETE" ? payload.old : payload.new) as
          | Record<string, unknown>
          | null;
        if (!row?.message_id) return;
        useChatStore.getState().applyVoteChange(
          {
            messageId: row.message_id as string,
            userId: row.user_id as string,
            optionId: (row.option_id as string) ?? "",
          },
          payload.eventType === "DELETE",
        );
      },
    )
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "message_item_links" },
      (payload) => {
        const row = payload.new as Record<string, unknown>;
        const link: ChatItemLink = {
          itemId: row.item_id as string,
          kind: ((row.kind as string) ?? "reference") as ChatItemLink["kind"],
        };
        useChatStore.getState().linkToMessage(row.message_id as string, link);
      },
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "conversations" },
      (payload) => {
        const changed = (payload.new ?? payload.old) as Record<string, unknown> | null;
        if (!changed?.id) return;
        const kind = (changed.kind as string | null | undefined) ?? null;
        const conversationId = changed.id as string;
        if (isBoardTopicConversationChange(kind, conversationId)) {
          // Tablice: membership → scheduleReload. Czat: zero overview.
          forwardBoardTopicConversationTouch(conversationId);
          return;
        }
        void (async () => {
          if (payload.eventType === "UPDATE") {
            const row = payload.new as Record<string, unknown>;
            const action = await handleConversationRealtimeUpdate({
              kind,
              conversationId: row.id as string,
              lastMessageAt:
                (row.last_message_at as string | null | undefined) ?? null,
            });
            if (action === "catch-up-messages") return;
            const prev = (payload.old ?? null) as Record<string, unknown> | null;
            const entry = useChatStore
              .getState()
              .overview.find((c) => c.id === (row.id as string));
            const archivedChanged =
              (row.archived_at ?? null) !== (prev?.archived_at ?? null) ||
              (row.channel_archived_at ?? null) !== (prev?.channel_archived_at ?? null);
            const nameChanged =
              !entry || entry.name !== ((row.name as string | null) ?? null);
            if (entry && !nameChanged && !archivedChanged) return;
          }
          scheduleOverviewRefresh();
        })();
      },
    )
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "conversation_members" },
      (payload) => {
        const row = (payload.new ?? payload.old) as Record<string, unknown> | null;
        if (!row) return;
        const boardRef = getBoardConversationRef(row.conversation_id as string);
        if (boardRef) {
          // Stan odczytu tematu Tablicy (też z innego urządzenia) — nie czat.
          emitBoardChatEvent({
            type: "membership",
            conversationId: row.conversation_id as string,
            ref: boardRef,
          });
          return;
        }
        if ((row.user_id as string) === currentUserId) {
          scheduleOverviewRefresh();
          return;
        }
        // Odczyt innych członków → odśwież ptaszki w liście rozmów.
        const convId = row.conversation_id as string | undefined;
        if (!convId) return;
        const st = useChatStore.getState();
        const entry = st.overview.find((c) => c.id === convId);
        if (!entry) return;
        const lastReadAt = (row.last_read_at as string | null | undefined) ?? null;
        const userId = row.user_id as string;
        st.patchOverviewEntry(convId, {
          members: entry.members.map((m) =>
            m.userId === userId ? { ...m, lastReadAt } : m,
          ),
        });
      },
    )
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "chat_pings",
        filter: `target_user_id=eq.${userId}`,
      },
      (payload) => {
        const row = payload.new as ChatPingRow | null;
        if (!row?.id) return;
        enqueuePingFromRow(row, userId);
      },
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "profiles" },
      (payload) => {
        const row = payload.new as Record<string, unknown> | null;
        if (!row?.user_id) return;
        const id = row.user_id as string;
        const st = useChatStore.getState();
        // Aktualizuj tylko znane / własne — bez pełnego katalogu.
        if (!st.profiles[id] && id !== userId) return;
        const next = {
          userId: id,
          displayName: (row.display_name as string) ?? st.profiles[id]?.displayName ?? "",
          avatarUrl:
            (row.avatar_url as string | null | undefined) ??
            st.profiles[id]?.avatarUrl ??
            null,
          lastSeenAt:
            (row.last_seen_at as string | null | undefined) ??
            st.profiles[id]?.lastSeenAt ??
            null,
        };
        st.setProfiles({ ...st.profiles, [id]: next });
      },
    )
    .subscribe((status) => {
      if (gen !== channelGeneration) return;
      if (status === "SUBSCRIBED") {
        noteChatRealtimeStatus("SUBSCRIBED");
        void runChatCatchUp({
          source: "realtime-reconnect",
          includeOverview: getNeedsChatCatchUp(),
        });
        return;
      }
      if (
        status === "CHANNEL_ERROR" ||
        status === "TIMED_OUT" ||
        status === "CLOSED"
      ) {
        console.warn("[chat] realtime status:", status);
        noteChatRealtimeStatus(status);
        if (chatRealtimeLostAt == null) chatRealtimeLostAt = Date.now();
        scheduleRealtimeResubscribe(userId);
      }
    });
}

// ---------------------------------------------------------------------------
// Obecność online (heartbeat co 2 min przy widocznej karcie; online = < 5 min)
// ---------------------------------------------------------------------------

const PRESENCE_INTERVAL_MS = 60_000;
let presenceTimer: ReturnType<typeof setInterval> | null = null;

async function presenceBeat() {
  if (!currentUserId || !api.chatAvailable() || !documentVisible()) return;
  await api.updateMyPresence(currentUserId);
  // Tylko last_seen znanych profili — bez select(*) całej tabeli.
  const knownIds = Object.keys(useChatStore.getState().profiles);
  if (knownIds.length > 0) {
    const patch = await api.fetchProfilesByIds(knownIds);
    if (Object.keys(patch).length > 0) {
      const st = useChatStore.getState();
      st.setProfiles({ ...st.profiles, ...patch });
    }
  }
}

function startPresence() {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = setInterval(() => void presenceBeat(), PRESENCE_INTERVAL_MS);
  void presenceBeat();
}

function stopPresence() {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

async function handleChatUser(userId: string | null) {
  teardownRealtime();
  stopPresence();
  stopReconcileInterval();
  if (overviewTimer) {
    clearTimeout(overviewTimer);
    overviewTimer = null;
  }
  resetChatCatchUpSession();
  chatRealtimeLostAt = null;
  currentUserId = userId;
  bindChatCatchUpRuntime();
  await switchChatPersistUser(userId);
  if (!userId || !api.chatAvailable()) return;
  await refreshChat();
  await setupRealtime(userId);
  startPresence();
  startReconcileInterval();
  void flushOutbox();
  void syncExistingPushSubscription();
}

const PUSH_INGEST_MS = 200;
const pushIngestTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Push już dotarł do systemu. Dociągnij tylko nowe wiersze tej rozmowy,
 * bez odświeżania całej listy czatu.
 */
export function notePushedChatMessage(conversationId: string, messageId: string | null): void {
  const prev = pushIngestTimers.get(conversationId);
  if (prev) clearTimeout(prev);
  pushIngestTimers.set(
    conversationId,
    setTimeout(() => {
      pushIngestTimers.delete(conversationId);
      void ingestPushedChatMessage(conversationId, messageId);
    }, PUSH_INGEST_MS),
  );
}

async function ingestPushedChatMessage(
  conversationId: string,
  messageId: string | null,
): Promise<void> {
  if (!api.chatAvailable() || !currentUserId) return;
  const st = useChatStore.getState();
  if (messageId) {
    const inFeed = (st.messagesByConv[conversationId] ?? []).some((m) => m.id === messageId);
    const inFocus =
      st.focusFeed?.conversationId === conversationId &&
      st.focusFeed.messages.some((m) => m.id === messageId);
    if (inFeed || inFocus) return;
  }
  const feedLoaded = (st.messagesByConv[conversationId] ?? []).length > 0;
  const active = st.activeConversationId === conversationId;
  if (feedLoaded || active) {
    await reconcileConversationMessages(conversationId);
    return;
  }
  const entry = st.overview.find((c) => c.id === conversationId);
  const cursor = entry?.lastMessage
    ? { createdAt: entry.lastMessage.createdAt, id: entry.lastMessage.id }
    : null;
  if (cursor) {
    const { messages, ok } = await api.fetchNewerMessages(conversationId, cursor, 15);
    if (!ok) return;
    applyPushedMessages(messages);
    return;
  }
  if (!messageId) return;
  const msg = await api.fetchMessageById(messageId);
  if (msg && msg.conversationId === conversationId) applyPushedMessages([msg]);
}

/** Sam wpis na listę. Dźwięk zostaje przy powiadomieniu systemu, bez drugiej syreny. */
function applyPushedMessages(messages: ChatMessage[]): void {
  const visible = documentVisible();
  let unknown = false;
  for (const msg of messages) {
    const known = useChatStore.getState().applyIncomingMessage(msg, visible);
    if (!known) unknown = true;
  }
  if (unknown) scheduleOverviewRefresh();
}

export function initChat() {
  if (booted) return;
  booted = true;
  if (!api.chatAvailable() || !supabase) return;
  bindChatCatchUpRuntime();
  installChatCatchUpDomListeners();

  // Punkt styku z resztą aplikacji: authUserId w głównym store.
  useStore.subscribe((state) => {
    if (state.authUserId !== currentUserId) {
      void handleChatUser(state.authUserId);
    }
  });
  const initial = useStore.getState().authUserId;
  if (initial) void handleChatUser(initial);

  const sb = supabase;
  sb.auth.onAuthStateChange((event, session) => {
    if (
      (event === "SIGNED_IN" || event === "TOKEN_REFRESHED") &&
      session?.access_token
    ) {
      void sb.realtime.setAuth(session.access_token);
    }
  });

  if (typeof window !== "undefined") {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
        const data = event.data as {
          type?: string;
          conversationId?: unknown;
          messageId?: unknown;
          url?: unknown;
        } | null;
        if (data?.type !== "chat-push") return;
        const hint = chatPushHintFromPayload(data);
        if (!hint) return;
        notePushedChatMessage(hint.conversationId, hint.messageId);
      });
    }
    window.addEventListener("online", () => {
      void flushOutbox();
      if (currentUserId) {
        teardownRealtime();
        void setupRealtime(currentUserId);
      }
      scheduleVisibleCatchUp("visibility");
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void flushOutbox();
        void presenceBeat();
      }
    });
  }

  // Deep-linki (#/czat/..., #/wpis/...).
  onRouteChange((route) => {
    if (route.view === "conversation") {
      useChatStore.getState().setHubTab("chat");
      useChatStore.getState().setPanelMode("conversation");
      void openConversation(route.conversationId).then(() => {
        if (route.threadRootId) void openThread(route.threadRootId);
        else if (useChatStore.getState().activeThreadRootId) {
          // Hash bez /watek/ → zamknij wątek (np. przycisk wstecz).
          useChatStore.getState().setActiveThread(null);
        }
      });
    } else if (route.view === "chat") {
      useChatStore.getState().setHubTab("chat");
      useChatStore.getState().setPanelMode("todo");
      useChatStore.getState().setRegistryFocus(null);
      useChatStore.getState().setActiveConversation(null);
    } else if (route.view === "item") {
      useChatStore.getState().setPanelMode("todo");
      useStore.getState().setEditing(route.itemId);
    }
  });
}
