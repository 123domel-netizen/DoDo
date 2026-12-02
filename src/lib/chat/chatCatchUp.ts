/**
 * CHATREFRESH1: catch-up czatu po dropie Realtime.
 * Nie wraca do pollingu overview 25 s i nie rusza snapshotu kalendarza.
 */

import {
  broadcastCloudPull,
  getCloudPullTabId,
  subscribeCloudPullBroadcast,
  tryAcquireAutoPullLeadership,
  type CloudPullBroadcastMessage,
} from "@/lib/cloudPullCrossTab";
import { CHAT_CATCHUP_DEBOUNCE_MS } from "@/lib/chat/refreshConstants";
import type { ChatMessage, ChatOverviewEntry } from "@/lib/chat/types";
import type { MessageCursor } from "@/lib/chat/api";

export type ChatRealtimeStatus =
  | "SUBSCRIBED"
  | "CHANNEL_ERROR"
  | "TIMED_OUT"
  | "CLOSED"
  | "idle";

export type ChatCatchUpSource =
  | "focus"
  | "visibility"
  | "realtime-reconnect"
  | "interval"
  | "last-message-at"
  | "manual";

export type ChatCatchUpSkipReason =
  | "hidden"
  | "single-flight"
  | "cross-tab"
  | "not-needed"
  | "no-user"
  | "board-topic"
  | "fresh";

export interface ChatCatchUpDiagnostics {
  channelStatus: ChatRealtimeStatus;
  needsChatCatchUp: boolean;
  lastInsertAt: number | null;
  lastInsertConversationId: string | null;
  lastInsertMessageId: string | null;
  lastCatchUpSource: ChatCatchUpSource | null;
  lastCatchUpSkip: ChatCatchUpSkipReason | null;
  lastCatchUpAt: number | null;
  lastOverviewAt: number;
  visible: boolean;
  crossTabBlocked: boolean;
  inFlight: boolean;
}

type FetchOverviewResult =
  | { ok: true; overview: ChatOverviewEntry[] }
  | { ok: false; error: string };

type FetchNewerResult = {
  ok: boolean;
  messages: ChatMessage[];
  hasMore: boolean;
};

export interface ChatCatchUpRuntime {
  getUserId: () => string | null;
  chatAvailable: () => boolean;
  documentVisible: () => boolean;
  fetchOverviewResult: () => Promise<FetchOverviewResult>;
  fetchNewerMessages: (
    conversationId: string,
    after: MessageCursor,
  ) => Promise<FetchNewerResult>;
  loadConversationMessages?: (conversationId: string) => Promise<void>;
  getOverview: () => ChatOverviewEntry[];
  setOverview: (overview: ChatOverviewEntry[]) => void;
  getActiveConversationId: () => string | null;
  getConvMessages: (conversationId: string) => ChatMessage[];
  applyIncoming: (msg: ChatMessage) => void;
  upsertConvMessages: (conversationId: string, messages: ChatMessage[]) => void;
  hasBoardRef: (conversationId: string) => boolean;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

let runtime: ChatCatchUpRuntime | null = null;
let needsChatCatchUp = false;
let channelStatus: ChatRealtimeStatus = "idle";
let lastInsertAt: number | null = null;
let lastInsertConversationId: string | null = null;
let lastInsertMessageId: string | null = null;
let lastCatchUpSource: ChatCatchUpSource | null = null;
let lastCatchUpSkip: ChatCatchUpSkipReason | null = null;
let lastCatchUpAt: number | null = null;
let lastOverviewAt = 0;
let inFlight = false;
let crossTabBlocked = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingRun: Promise<unknown> | null = null;
let broadcastUnsub: (() => void) | null = null;
let domUnsub: (() => void) | null = null;

function nowMs(): number {
  return runtime?.now?.() ?? Date.now();
}

function isVisible(): boolean {
  return runtime?.documentVisible() ?? true;
}

function logDev(message: string, detail?: Record<string, unknown>): void {
  try {
    if (!import.meta.env?.DEV) return;
  } catch {
    return;
  }
  if (detail) console.info(`[chat-catchup] ${message}`, detail);
  else console.info(`[chat-catchup] ${message}`);
}

export function setChatCatchUpRuntime(next: ChatCatchUpRuntime | null): void {
  runtime = next;
}

/** Reset flag i kursorów przy zmianie użytkownika — bez zdejmowania listenerów DOM. */
export function resetChatCatchUpSession(): void {
  if (debounceTimer != null) {
    (runtime?.clearTimeoutFn ?? clearTimeout)(debounceTimer);
    debounceTimer = null;
  }
  pendingRun = null;
  needsChatCatchUp = false;
  channelStatus = "idle";
  lastInsertAt = null;
  lastInsertConversationId = null;
  lastInsertMessageId = null;
  lastCatchUpSource = null;
  lastCatchUpSkip = null;
  lastCatchUpAt = null;
  lastOverviewAt = 0;
  inFlight = false;
  crossTabBlocked = false;
}

export function resetChatCatchUpForTests(): void {
  disposeChatCatchUp();
  resetChatCatchUpSession();
  runtime = null;
}

export function disposeChatCatchUp(): void {
  if (debounceTimer != null) {
    (runtime?.clearTimeoutFn ?? clearTimeout)(debounceTimer);
    debounceTimer = null;
  }
  broadcastUnsub?.();
  broadcastUnsub = null;
  domUnsub?.();
  domUnsub = null;
}

export function getNeedsChatCatchUp(): boolean {
  return needsChatCatchUp;
}

export function getChatCatchUpDiagnostics(): ChatCatchUpDiagnostics {
  return {
    channelStatus,
    needsChatCatchUp,
    lastInsertAt,
    lastInsertConversationId,
    lastInsertMessageId,
    lastCatchUpSource,
    lastCatchUpSkip,
    lastCatchUpAt,
    lastOverviewAt,
    visible: isVisible(),
    crossTabBlocked,
    inFlight,
  };
}

export function noteChatRealtimeStatus(status: ChatRealtimeStatus): void {
  channelStatus = status;
  if (
    status === "CHANNEL_ERROR" ||
    status === "TIMED_OUT" ||
    status === "CLOSED"
  ) {
    needsChatCatchUp = true;
    logDev("drop", { status, needsChatCatchUp: true });
    return;
  }
  if (status === "SUBSCRIBED") {
    logDev("subscribed", { needsChatCatchUp, cleared: false });
  }
}

export function noteChatMessageInsert(input: {
  conversationId: string;
  messageId: string;
}): void {
  lastInsertAt = nowMs();
  lastInsertConversationId = input.conversationId;
  lastInsertMessageId = input.messageId;
}

/** Cursor (createdAt, id) ostatniej potwierdzonej wiadomości; fallback: ogon listy. */
export function newestMessageCursor(messages: ChatMessage[]): MessageCursor | null {
  if (messages.length === 0) return null;
  const acked = messages.filter((m) => !m.sendState);
  const pool = acked.length > 0 ? acked : messages;
  const last = pool[pool.length - 1]!;
  return { createdAt: last.createdAt, id: last.id };
}

export type ConversationRealtimeAction =
  | "skip-board"
  | "skip-fresh"
  | "catch-up-messages";

export function decideConversationRealtimeAction(input: {
  kind: string | null | undefined;
  conversationId: string;
  lastMessageAt: string | null | undefined;
  localLastMessageAt: string | null | undefined;
  boardRef: boolean;
}): ConversationRealtimeAction {
  if (input.boardRef || input.kind === "board_topic") return "skip-board";
  const remote = input.lastMessageAt ?? null;
  if (!remote) return "skip-fresh";
  const local = input.localLastMessageAt ?? null;
  if (local && remote <= local) return "skip-fresh";
  return "catch-up-messages";
}

function applyOverview(overview: ChatOverviewEntry[], at = nowMs()): void {
  runtime?.setOverview(overview);
  lastOverviewAt = at;
}

function onBroadcast(msg: CloudPullBroadcastMessage): void {
  if (msg.type !== "chat-catchup") return;
  const userId = runtime?.getUserId() ?? null;
  if (!userId || msg.userId !== userId) return;
  if (msg.tabId === getCloudPullTabId()) return;
  if (!msg.ok) return;
  if (Array.isArray(msg.overview)) {
    applyOverview(msg.overview as ChatOverviewEntry[], msg.lastOverviewAt);
  } else {
    lastOverviewAt = Math.max(lastOverviewAt, msg.lastOverviewAt);
  }
  needsChatCatchUp = false;
  lastCatchUpSkip = "cross-tab";
  logDev("applied-broadcast", {
    conversationId: msg.conversationId ?? null,
    messageIds: msg.messageIds ?? [],
  });
}

export function ensureChatCatchUpBroadcast(): () => void {
  if (!broadcastUnsub) {
    broadcastUnsub = subscribeCloudPullBroadcast(onBroadcast);
  }
  return () => {
    broadcastUnsub?.();
    broadcastUnsub = null;
  };
}

async function fetchAndApplyOverview(meta: {
  bypassedCrossTab: boolean;
  conversationId?: string;
  messageIds?: string[];
}): Promise<boolean> {
  if (!runtime) return false;
  const result = await runtime.fetchOverviewResult();
  if (!result.ok) {
    logDev("overview-failed", { error: result.error });
    return false;
  }
  const at = nowMs();
  applyOverview(result.overview, at);
  const userId = runtime.getUserId();
  if (userId) {
    broadcastCloudPull({
      type: "chat-catchup",
      userId,
      tabId: getCloudPullTabId(),
      at,
      ok: true,
      lastOverviewAt: at,
      overview: result.overview,
      conversationId: meta.conversationId,
      messageIds: meta.messageIds,
      bypassedCrossTab: meta.bypassedCrossTab,
    });
  }
  return true;
}

async function refreshOverviewLocked(opts: {
  mode: "periodic" | "catch-up";
  conversationId?: string;
  messageIds?: string[];
}): Promise<boolean> {
  if (!runtime?.chatAvailable() || !runtime.getUserId()) {
    lastCatchUpSkip = "no-user";
    return false;
  }
  const visible = isVisible();
  if (!visible) {
    lastCatchUpSkip = "hidden";
    logDev("skip", { reason: "hidden", mode: opts.mode });
    return false;
  }
  const userId = runtime.getUserId()!;
  const lock = await tryAcquireAutoPullLeadership(
    userId,
    () =>
      fetchAndApplyOverview({
        bypassedCrossTab: false,
        conversationId: opts.conversationId,
        messageIds: opts.messageIds,
      }),
    "chat-overview",
  );
  if (lock.acquired) {
    crossTabBlocked = false;
    return lock.result;
  }
  crossTabBlocked = true;
  if (opts.mode === "catch-up" && needsChatCatchUp) {
    logDev("cross-tab-bypass", { visible: true });
    const ok = await fetchAndApplyOverview({
      bypassedCrossTab: true,
      conversationId: opts.conversationId,
      messageIds: opts.messageIds,
    });
    if (ok) crossTabBlocked = false;
    return ok;
  }
  lastCatchUpSkip = "cross-tab";
  logDev("skip", { reason: "cross-tab", mode: opts.mode });
  return false;
}

export async function reconcileActiveConversation(): Promise<boolean> {
  if (!runtime?.chatAvailable() || !runtime.getUserId()) return true;
  const convId = runtime.getActiveConversationId();
  if (!convId) return true;
  return reconcileConversationMessages(convId);
}

export async function reconcileConversationMessages(
  conversationId: string,
): Promise<boolean> {
  if (!runtime?.chatAvailable()) return false;
  const msgs = runtime.getConvMessages(conversationId);
  if (msgs.length === 0) {
    if (runtime.loadConversationMessages) {
      try {
        await runtime.loadConversationMessages(conversationId);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }
  let after = newestMessageCursor(msgs);
  if (!after) return true;
  const seen = new Set(msgs.map((m) => m.id));
  try {
    for (let i = 0; i < 5; i++) {
      const prevAfter = after;
      const { messages, hasMore, ok } = await runtime.fetchNewerMessages(
        conversationId,
        after,
      );
      if (!ok) return false;
      const fresh = messages.filter((m) => !seen.has(m.id));
      if (fresh.length) {
        runtime.upsertConvMessages(conversationId, fresh);
        for (const m of fresh) {
          seen.add(m.id);
          runtime.applyIncoming(m);
        }
      }
      // Ten sam id co optimistic — scal z rekordem serwera, bez duplikatu i bez
      // applyIncoming (unikamy dźwięku/unread dla własnej wiadomości).
      for (const m of messages) {
        if (fresh.some((f) => f.id === m.id)) continue;
        const local = runtime
          .getConvMessages(conversationId)
          .find((x) => x.id === m.id);
        if (local?.sendState) {
          runtime.upsertConvMessages(conversationId, [m]);
        }
      }
      if (!messages.length || !hasMore) break;
      const last = messages[messages.length - 1]!;
      const nextAfter = { createdAt: last.createdAt, id: last.id };
      if (
        nextAfter.createdAt === prevAfter.createdAt &&
        nextAfter.id === prevAfter.id
      ) {
        break;
      }
      after = nextAfter;
    }
    return true;
  } catch {
    return false;
  }
}

export async function runChatCatchUp(opts: {
  source: ChatCatchUpSource;
  includeOverview?: boolean;
}): Promise<{ ran: boolean; reason?: ChatCatchUpSkipReason }> {
  lastCatchUpSource = opts.source;
  lastCatchUpSkip = null;
  if (!runtime?.chatAvailable() || !runtime.getUserId()) {
    lastCatchUpSkip = "no-user";
    return { ran: false, reason: "no-user" };
  }
  if (!isVisible() && opts.source !== "last-message-at") {
    lastCatchUpSkip = "hidden";
    logDev("skip", { reason: "hidden", source: opts.source });
    return { ran: false, reason: "hidden" };
  }
  if (inFlight) {
    lastCatchUpSkip = "single-flight";
    logDev("skip", { reason: "single-flight", source: opts.source });
    return { ran: false, reason: "single-flight" };
  }

  const wantOverview = Boolean(opts.includeOverview) || needsChatCatchUp;

  inFlight = true;
  lastCatchUpAt = nowMs();
  logDev("start", {
    source: opts.source,
    needsChatCatchUp,
    visible: isVisible(),
    conversationId: runtime.getActiveConversationId(),
  });
  try {
    const overviewOk = wantOverview
      ? await refreshOverviewLocked({
          mode: needsChatCatchUp ? "catch-up" : "periodic",
        })
      : true;
    const activeOk = await reconcileActiveConversation();
    if (wantOverview && !overviewOk) {
      lastCatchUpSkip = lastCatchUpSkip ?? "cross-tab";
      return { ran: false, reason: lastCatchUpSkip };
    }
    if (!activeOk) {
      logDev("active-failed", { source: opts.source });
      return { ran: false };
    }
    if (needsChatCatchUp && overviewOk && activeOk) {
      needsChatCatchUp = false;
    }
    logDev("done", {
      source: opts.source,
      needsChatCatchUp,
      lastInsertConversationId,
      lastInsertMessageId,
    });
    return { ran: true };
  } finally {
    inFlight = false;
  }
}

export function scheduleVisibleCatchUp(source: "focus" | "visibility"): void {
  if (!isVisible()) return;
  const setT = runtime?.setTimeoutFn ?? setTimeout;
  const clearT = runtime?.clearTimeoutFn ?? clearTimeout;
  if (debounceTimer != null) clearT(debounceTimer);
  debounceTimer = setT(() => {
    debounceTimer = null;
    pendingRun = runChatCatchUp({
      source,
      includeOverview: needsChatCatchUp,
    }).finally(() => {
      pendingRun = null;
    });
  }, CHAT_CATCHUP_DEBOUNCE_MS);
}

export async function awaitChatCatchUpIdle(): Promise<void> {
  if (pendingRun) await pendingRun;
}

export async function handleConversationRealtimeUpdate(input: {
  kind: string | null | undefined;
  conversationId: string;
  lastMessageAt: string | null | undefined;
}): Promise<ConversationRealtimeAction> {
  if (!runtime) return "skip-fresh";
  const local = runtime
    .getOverview()
    .find((e) => e.id === input.conversationId);
  const action = decideConversationRealtimeAction({
    kind: input.kind,
    conversationId: input.conversationId,
    lastMessageAt: input.lastMessageAt,
    localLastMessageAt: local?.lastMessageAt ?? null,
    boardRef: runtime.hasBoardRef(input.conversationId),
  });
  if (action !== "catch-up-messages") {
    lastCatchUpSkip = action === "skip-board" ? "board-topic" : "fresh";
    logDev("conversation-skip", {
      reason: action,
      conversationId: input.conversationId,
    });
    return action;
  }
  lastCatchUpSource = "last-message-at";
  logDev("last-message-at", {
    conversationId: input.conversationId,
    lastMessageAt: input.lastMessageAt,
  });
  if (!isVisible()) {
    needsChatCatchUp = true;
    lastCatchUpSkip = "hidden";
    return "catch-up-messages";
  }
  const loaded = runtime.getConvMessages(input.conversationId).length > 0;
  if (loaded || runtime.getActiveConversationId() === input.conversationId) {
    const ok = await reconcileConversationMessages(input.conversationId);
    if (!ok) needsChatCatchUp = true;
    return "catch-up-messages";
  }
  const overviewOk = await refreshOverviewLocked({
    mode: needsChatCatchUp ? "catch-up" : "periodic",
    conversationId: input.conversationId,
  });
  if (!overviewOk) needsChatCatchUp = true;
  return "catch-up-messages";
}

export function installChatCatchUpDomListeners(target?: {
  document?: Pick<Document, "addEventListener" | "removeEventListener">;
  window?: Pick<Window, "addEventListener" | "removeEventListener">;
}): () => void {
  disposeChatCatchUp();
  ensureChatCatchUpBroadcast();
  const doc = target?.document ?? (typeof document !== "undefined" ? document : null);
  const win = target?.window ?? (typeof window !== "undefined" ? window : null);
  const onVis = () => {
    const vis = runtime?.documentVisible
      ? runtime.documentVisible()
      : typeof document !== "undefined" && document.visibilityState === "visible";
    if (vis) scheduleVisibleCatchUp("visibility");
  };
  const onFocus = () => scheduleVisibleCatchUp("focus");
  doc?.addEventListener("visibilitychange", onVis);
  win?.addEventListener("focus", onFocus);
  domUnsub = () => {
    doc?.removeEventListener("visibilitychange", onVis);
    win?.removeEventListener("focus", onFocus);
  };
  return () => disposeChatCatchUp();
}

export function getLastOverviewAt(): number {
  return lastOverviewAt;
}

export function noteOverviewApplied(): void {
  lastOverviewAt = nowMs();
}

export function setLastOverviewAtForTests(at: number): void {
  lastOverviewAt = at;
}

export async function runPeriodicOverviewRefresh(): Promise<boolean> {
  return refreshOverviewLocked({ mode: "periodic" });
}
