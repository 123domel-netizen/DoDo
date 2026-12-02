import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CHAT_CATCHUP_DEBOUNCE_MS,
  CHAT_RECONCILE_INTERVAL_MS,
} from "@/lib/chat/refreshConstants";
import { newerMessagesOrFilter } from "@/lib/chat/api";
import {
  decideConversationRealtimeAction,
  disposeChatCatchUp,
  awaitChatCatchUpIdle,
  getChatCatchUpDiagnostics,
  getNeedsChatCatchUp,
  handleConversationRealtimeUpdate,
  installChatCatchUpDomListeners,
  newestMessageCursor,
  noteChatMessageInsert,
  noteChatRealtimeStatus,
  resetChatCatchUpForTests,
  resetChatCatchUpSession,
  runChatCatchUp,
  scheduleVisibleCatchUp,
  setChatCatchUpRuntime,
} from "@/lib/chat/chatCatchUp";
import { upsertMessageInList } from "@/lib/chat/feed";
import { resetCloudPullCrossTabForTests, setCloudPullCrossTabTestHooks } from "@/lib/cloudPullCrossTab";
import type { ChatMessage, ChatOverviewEntry } from "@/lib/chat/types";

function msg(partial: Partial<ChatMessage>): ChatMessage {
  return {
    id: "m1",
    conversationId: "c1",
    authorUserId: "u1",
    kind: "text",
    body: "x",
    payload: {},
    mentions: [],
    threadRootId: null,
    replyToMessageId: null,
    createdAt: "2026-07-17T10:00:00.000Z",
    editedAt: null,
    deletedAt: null,
    pinnedAt: null,
    pinnedBy: null,
    threadTitle: null,
    threadArchivedAt: null,
    ...partial,
  };
}

function entry(partial: Partial<ChatOverviewEntry>): ChatOverviewEntry {
  return {
    id: "c1",
    kind: "dm",
    name: null,
    description: null,
    isPublic: false,
    itemId: null,
    createdBy: "u1",
    lastMessageAt: "2026-07-17T10:00:00.000Z",
    createdAt: "2026-07-17T09:00:00.000Z",
    iconUrl: null,
    myLastReadAt: null,
    myNotify: "all",
    myRole: "member",
    myPinnedAt: null,
    myMutedUntil: null,
    myArchivedAt: null,
    myMarkedUnread: false,
    unreadCount: 0,
    lastMessage: null,
    members: [],
    ...partial,
  };
}

describe("CHATREFRESH1 catch-up", () => {
  let visible = true;
  let overviewCalls = 0;
  let newerCalls: { conversationId: string; after: { createdAt: string; id?: string } }[] =
    [];
  let overview: ChatOverviewEntry[] = [];
  let messages: ChatMessage[] = [];
  let applied: ChatMessage[] = [];
  let overviewFail = false;
  let newerFail = false;
  let newerResult: ChatMessage[] = [];
  let newerHasMore = false;
  let activeConversationId: string | null = "c1";
  const timeouts = new Map<number, () => void>();
  let nextTimer = 1;

  function flushTimers() {
    for (const fn of [...timeouts.values()]) fn();
    timeouts.clear();
  }

  beforeEach(() => {
    resetChatCatchUpForTests();
    resetCloudPullCrossTabForTests("tab-a");
    visible = true;
    overviewCalls = 0;
    newerCalls = [];
    overview = [entry({})];
    messages = [msg({ id: "local-1" })];
    applied = [];
    overviewFail = false;
    newerFail = false;
    newerResult = [];
    newerHasMore = false;
    activeConversationId = "c1";
    timeouts.clear();
    nextTimer = 1;
    setCloudPullCrossTabTestHooks({
      locksAvailable: true,
      lockRequest: async (_name, run) => ({ acquired: true, result: await run() }),
    });
    setChatCatchUpRuntime({
      getUserId: () => "user-1",
      chatAvailable: () => true,
      documentVisible: () => visible,
      fetchOverviewResult: async () => {
        overviewCalls += 1;
        if (overviewFail) return { ok: false, error: "rpc fail" };
        return { ok: true, overview };
      },
      fetchNewerMessages: async (conversationId, after) => {
        newerCalls.push({ conversationId, after });
        if (newerFail) return { ok: false, messages: [], hasMore: false };
        return { ok: true, messages: newerResult, hasMore: newerHasMore };
      },
      getOverview: () => overview,
      setOverview: (next) => {
        overview = next;
      },
      getActiveConversationId: () => activeConversationId,
      getConvMessages: () => messages,
      applyIncoming: (m) => {
        applied.push(m);
        messages = upsertMessageInList(messages, m);
      },
      upsertConvMessages: (_id, incoming) => {
        for (const m of incoming) messages = upsertMessageInList(messages, m);
      },
      hasBoardRef: (id) => id === "board-conv",
      setTimeoutFn: (fn) => {
        const id = nextTimer++;
        timeouts.set(id, fn);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: (id) => {
        timeouts.delete(id as unknown as number);
      },
    });
  });

  afterEach(() => {
    resetChatCatchUpForTests();
    resetCloudPullCrossTabForTests();
  });

  it("does not restore 25s overview polling", () => {
    expect(CHAT_RECONCILE_INTERVAL_MS).toBe(5 * 60_000);
    expect(CHAT_CATCHUP_DEBOUNCE_MS).toBe(1_500);
    expect(CHAT_CATCHUP_DEBOUNCE_MS).toBeLessThan(25_000);
  });

  it("drop 10 seconds sets catch-up", () => {
    noteChatRealtimeStatus("CLOSED");
    expect(getNeedsChatCatchUp()).toBe(true);
    noteChatRealtimeStatus("SUBSCRIBED");
    expect(getNeedsChatCatchUp()).toBe(true);
  });

  it("reconnect does not clear flag before successful fetch", async () => {
    noteChatRealtimeStatus("TIMED_OUT");
    expect(getNeedsChatCatchUp()).toBe(true);
    noteChatRealtimeStatus("SUBSCRIBED");
    expect(getNeedsChatCatchUp()).toBe(true);
    const ran = await runChatCatchUp({
      source: "realtime-reconnect",
      includeOverview: true,
    });
    expect(ran.ran).toBe(true);
    expect(overviewCalls).toBe(1);
    expect(getNeedsChatCatchUp()).toBe(false);
  });

  it("failed catch-up keeps the flag", async () => {
    noteChatRealtimeStatus("CHANNEL_ERROR");
    overviewFail = true;
    const ran = await runChatCatchUp({
      source: "realtime-reconnect",
      includeOverview: true,
    });
    expect(ran.ran).toBe(false);
    expect(getNeedsChatCatchUp()).toBe(true);
  });

  it("needsChatCatchUp with no active conversation clears after overview success", async () => {
    activeConversationId = null;
    noteChatRealtimeStatus("CLOSED");
    expect(getNeedsChatCatchUp()).toBe(true);
    const ran = await runChatCatchUp({
      source: "visibility",
      includeOverview: true,
    });
    expect(ran.ran).toBe(true);
    expect(overviewCalls).toBe(1);
    expect(newerCalls).toHaveLength(0);
    expect(getNeedsChatCatchUp()).toBe(false);

    await runChatCatchUp({
      source: "focus",
      includeOverview: getNeedsChatCatchUp(),
    });
    expect(overviewCalls).toBe(1);
    expect(newerCalls).toHaveLength(0);
  });

  it("returning to visible fetches missing messages", async () => {
    noteChatRealtimeStatus("CLOSED");
    newerResult = [msg({ id: "from-server", body: "hi" })];
    visible = true;
    scheduleVisibleCatchUp("visibility");
    expect(newerCalls).toHaveLength(0);
    flushTimers();
    await awaitChatCatchUpIdle();
    expect(newerCalls.length).toBeGreaterThan(0);
    expect(newerCalls[0]?.after.id).toBe("local-1");
    expect(applied.map((m) => m.id)).toEqual(["from-server"]);
    expect(getNeedsChatCatchUp()).toBe(false);
  });

  it("focus + visibility cause one catch-up", async () => {
    noteChatRealtimeStatus("CLOSED");
    scheduleVisibleCatchUp("focus");
    scheduleVisibleCatchUp("visibility");
    expect(timeouts.size).toBe(1);
    flushTimers();
    await awaitChatCatchUpIdle();
    expect(overviewCalls).toBe(1);
  });

  it("missed INSERT is detected by newer last_message_at", async () => {
    overview = [entry({ lastMessageAt: "2026-07-17T10:00:00.000Z" })];
    newerResult = [msg({ id: "missed", createdAt: "2026-07-17T10:01:00.000Z" })];
    const action = await handleConversationRealtimeUpdate({
      kind: "dm",
      conversationId: "c1",
      lastMessageAt: "2026-07-17T10:01:00.000Z",
    });
    expect(action).toBe("catch-up-messages");
    expect(newerCalls).toHaveLength(1);
    expect(applied[0]?.id).toBe("missed");
  });

  it("keeps a second message with the same createdAt after cursor id", async () => {
    messages = [msg({ id: "aaa", createdAt: "2026-07-17T10:00:00.000Z" })];
    newerResult = [
      msg({ id: "bbb", createdAt: "2026-07-17T10:00:00.000Z", body: "same ts" }),
    ];
    await runChatCatchUp({ source: "visibility" });
    expect(newerCalls[0]?.after).toEqual({
      createdAt: "2026-07-17T10:00:00.000Z",
      id: "aaa",
    });
    expect(applied.map((m) => m.id)).toEqual(["bbb"]);
  });

  it("active conversation fetches only messages after cursor", async () => {
    newerResult = [];
    await runChatCatchUp({ source: "visibility" });
    expect(newerCalls).toEqual([
      {
        conversationId: "c1",
        after: { createdAt: "2026-07-17T10:00:00.000Z", id: "local-1" },
      },
    ]);
  });

  it("optimistic message is not duplicated after server echo", async () => {
    const optimistic = msg({
      id: "same-id",
      body: "hello",
      sendState: "pending",
    });
    messages = [optimistic];
    newerResult = [msg({ id: "same-id", body: "hello from server" })];
    await runChatCatchUp({ source: "visibility" });
    expect(applied).toHaveLength(0);
    expect(messages.filter((m) => m.id === "same-id")).toHaveLength(1);
    expect(messages[0]?.body).toBe("hello from server");
    expect(messages[0]?.sendState).toBe("pending");
    const merged = upsertMessageInList(messages, {
      ...newerResult[0]!,
      sendState: undefined,
    });
    expect(merged.filter((m) => m.id === "same-id")).toHaveLength(1);
    expect(merged[0]?.sendState).toBeUndefined();
  });

  it("does not refetch the same last message forever", async () => {
    newerHasMore = true;
    newerResult = [msg({ id: "local-1" })];
    await runChatCatchUp({ source: "visibility" });
    expect(newerCalls).toHaveLength(1);
  });

  it("board_topic does not enter regular chat catch-up", async () => {
    expect(
      decideConversationRealtimeAction({
        kind: "board_topic",
        conversationId: "board-conv",
        lastMessageAt: "2026-07-17T11:00:00.000Z",
        localLastMessageAt: "2026-07-17T10:00:00.000Z",
        boardRef: true,
      }),
    ).toBe("skip-board");
    const action = await handleConversationRealtimeUpdate({
      kind: "board_topic",
      conversationId: "board-conv",
      lastMessageAt: "2026-07-17T11:00:00.000Z",
    });
    expect(action).toBe("skip-board");
    expect(overviewCalls).toBe(0);
    expect(newerCalls).toHaveLength(0);
  });

  it("unknown conversation kind is not skipped", () => {
    expect(
      decideConversationRealtimeAction({
        kind: undefined,
        conversationId: "c1",
        lastMessageAt: "2026-07-17T11:00:00.000Z",
        localLastMessageAt: "2026-07-17T10:00:00.000Z",
        boardRef: false,
      }),
    ).toBe("catch-up-messages");
  });

  it("hidden leader does not block visible tab", async () => {
    const broadcasts: { type: string; bypassedCrossTab?: boolean }[] = [];
    setCloudPullCrossTabTestHooks({
      locksAvailable: true,
      lockRequest: async () => ({ acquired: false }),
      broadcast: (msg) => broadcasts.push(msg),
    });
    noteChatRealtimeStatus("CLOSED");
    visible = true;
    const ran = await runChatCatchUp({
      source: "visibility",
      includeOverview: true,
    });
    expect(ran.ran).toBe(true);
    expect(overviewCalls).toBe(1);
    expect(getChatCatchUpDiagnostics().crossTabBlocked).toBe(false);
    expect(broadcasts.some((b) => b.type === "chat-catchup" && b.bypassedCrossTab)).toBe(
      true,
    );
  });

  it("user/org session reset clears flag, cursors and pending debounce", () => {
    noteChatRealtimeStatus("CLOSED");
    noteChatMessageInsert({ conversationId: "c9", messageId: "m9" });
    scheduleVisibleCatchUp("focus");
    expect(getNeedsChatCatchUp()).toBe(true);
    expect(timeouts.size).toBe(1);
    resetChatCatchUpSession();
    expect(getNeedsChatCatchUp()).toBe(false);
    expect(getChatCatchUpDiagnostics().lastInsertMessageId).toBeNull();
    expect(getChatCatchUpDiagnostics().lastInsertConversationId).toBeNull();
    expect(timeouts.size).toBe(0);
  });

  it("cleanup removes listeners, timers and subscriptions", () => {
    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<() => void>>();
    const doc = {
      addEventListener: (type: string, fn: () => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };
    const win = {
      addEventListener: (type: string, fn: () => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    installChatCatchUpDomListeners({
      document: doc as unknown as Document,
      window: win as unknown as Window,
    });
    scheduleVisibleCatchUp("focus");
    expect(docListeners.get("visibilitychange")?.size).toBe(1);
    expect(winListeners.get("focus")?.size).toBe(1);
    expect(timeouts.size).toBe(1);
    disposeChatCatchUp();
    expect(docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
    expect(winListeners.get("focus")?.size ?? 0).toBe(0);
    expect(timeouts.size).toBe(0);
  });

  it("diagnostics record channel status and last INSERT ids without body", () => {
    noteChatRealtimeStatus("SUBSCRIBED");
    noteChatMessageInsert({ conversationId: "c9", messageId: "m9" });
    const d = getChatCatchUpDiagnostics();
    expect(d.channelStatus).toBe("SUBSCRIBED");
    expect(d.lastInsertConversationId).toBe("c9");
    expect(d.lastInsertMessageId).toBe("m9");
    expect(JSON.stringify(d)).not.toMatch(/hello|body/i);
  });
});

describe("newestMessageCursor + newer filter", () => {
  it("uses acked cursor, not pending optimistic as the only source when mixed", () => {
    const pending = msg({
      id: "opt",
      createdAt: "2026-07-17T10:02:00.000Z",
      sendState: "pending",
    });
    const acked = msg({ id: "ack", createdAt: "2026-07-17T10:01:00.000Z" });
    expect(newestMessageCursor([acked, pending])).toEqual({
      createdAt: "2026-07-17T10:01:00.000Z",
      id: "ack",
    });
  });

  it("builds stable createdAt+id PostgREST filter", () => {
    expect(
      newerMessagesOrFilter({
        createdAt: "2026-07-17T10:00:00.000Z",
        id: "abc",
      }),
    ).toBe(
      'created_at.gt."2026-07-17T10:00:00.000Z",and(created_at.eq."2026-07-17T10:00:00.000Z",id.gt."abc")',
    );
    expect(newerMessagesOrFilter({ createdAt: "2026-07-17T10:00:00.000Z" })).toBeNull();
  });
});
