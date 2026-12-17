import { describe, expect, it } from "vitest";
import {
  applyFocusIncoming,
  applyMessageToOverview,
  defaultThreadTitle,
  findSelfNotesEntry,
  groupThreadAnnotations,
  isBoardMirrorRoot,
  isBoardMirrorReply,
  isMuted,
  isSelfNotesConversation,
  isGroupDmConversation,
  isHubPeopleConversation,
  isHubChannelConversation,
  markOverviewRead,
  mergeMessages,
  notebookMainFeed,
  notebookDashboardPreview,
  notebookLatestVisibleMessage,
  notebookThreadDisplayTitle,
  notebookThreadTitleFromBody,
  overviewTitle,
  reconcilePinnedList,
  sortFavoritesAndNew,
  sortOverview,
  threadDisplayTitle,
  totalUnread,
  trimList,
  upsertMessageInList,
} from "@/lib/chat/feed";
import type { ChatMessage, ChatOverviewEntry, FocusFeed } from "@/lib/chat/types";
import { formatConversationLastPreview } from "@/lib/chat/types";

function msg(partial: Partial<ChatMessage>): ChatMessage {
  return {
    id: "m1",
    conversationId: "c1",
    authorUserId: "u1",
    kind: "text",
    body: "test",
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
    kind: "channel",
    name: "Dom",
    description: null,
    isPublic: false,
    itemId: null,
    createdBy: "u1",
    lastMessageAt: "2026-07-17T09:00:00.000Z",
    createdAt: "2026-07-01T00:00:00.000Z",
    iconUrl: null,
    myLastReadAt: "2026-07-17T09:00:00.000Z",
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

describe("upsertMessageInList", () => {
  it("wstawia w porządku createdAt", () => {
    const a = msg({ id: "a", createdAt: "2026-07-17T10:00:00.000Z" });
    const c = msg({ id: "c", createdAt: "2026-07-17T12:00:00.000Z" });
    const b = msg({ id: "b", createdAt: "2026-07-17T11:00:00.000Z" });
    const list = upsertMessageInList(upsertMessageInList([a], c), b);
    expect(list.map((m) => m.id)).toEqual(["a", "b", "c"]);
  });

  it("przy identycznym createdAt porządkuje po id jak zapytanie Supabase", () => {
    const a = msg({ id: "a", createdAt: "2026-07-17T10:00:00.000Z" });
    const c = msg({ id: "c", createdAt: "2026-07-17T10:00:00.000Z" });
    const b = msg({ id: "b", createdAt: "2026-07-17T10:00:00.000Z" });
    const list = upsertMessageInList(upsertMessageInList([a], c), b);
    expect(list.map((m) => m.id)).toEqual(["a", "b", "c"]);
  });

  it("podmienia po id zachowując znane links/attachments", () => {
    const original = msg({
      id: "a",
      links: [{ itemId: "i1", kind: "created_from" }],
      attachments: [],
      sendState: "pending",
    });
    // event realtime bez zagnieżdżeń
    const fromServer = msg({ id: "a", body: "po edycji" });
    const list = upsertMessageInList([original], fromServer);
    expect(list).toHaveLength(1);
    expect(list[0].body).toBe("po edycji");
    expect(list[0].links).toEqual([{ itemId: "i1", kind: "created_from" }]);
    // Realtime bez własnego sendState — lokalne pending zostaje (upload w toku).
    expect(list[0].sendState).toBe("pending");
  });

  it("jawne sendState: undefined czyści pending po sukcesie", () => {
    const original = msg({
      id: "a",
      sendState: "pending",
    });
    const cleared: ChatMessage = { ...msg({ id: "a", body: "ok" }), sendState: undefined };
    expect(Object.prototype.hasOwnProperty.call(cleared, "sendState")).toBe(true);
    const list = upsertMessageInList([original], cleared);
    expect(list[0].sendState).toBeUndefined();
  });

  it("upsert zachowuje załączniki gdy event przychodzi z pustą tablicą", () => {
    const original = msg({
      id: "a",
      body: "",
      attachments: [
        {
          id: "att1",
          messageId: "a",
          bucketPath: "hot/teams/x",
          thumbPath: null,
          fileName: "raport.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          sizeBytes: 1200,
          width: null,
          height: null,
        },
      ],
    });
    const fromOutboxRace = msg({ id: "a", body: "", attachments: [] });
    const list = upsertMessageInList([original], fromOutboxRace);
    expect(list[0].attachments).toHaveLength(1);
    expect(list[0].attachments![0].fileName).toBe("raport.xlsx");
  });

  it("mergeMessages jest idempotentne", () => {
    const a = msg({ id: "a" });
    const b = msg({ id: "b", createdAt: "2026-07-17T11:00:00.000Z" });
    const once = mergeMessages([], [a, b]);
    const twice = mergeMessages(once, [a, b]);
    expect(twice.map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("trimList zostawia ogon", () => {
    const list = [msg({ id: "a" }), msg({ id: "b" }), msg({ id: "c" })];
    expect(trimList(list, 2).map((m) => m.id)).toEqual(["b", "c"]);
  });
});

describe("applyMessageToOverview", () => {
  const base = { myUserId: "me", activeConversationId: null, documentVisible: true };

  it("bije unread dla cudzej wiadomości w nieaktywnej rozmowie", () => {
    const incoming = msg({ authorUserId: "other", createdAt: "2026-07-17T10:00:00.000Z" });
    const { overview, known } = applyMessageToOverview([entry({})], incoming, base);
    expect(known).toBe(true);
    expect(overview[0].unreadCount).toBe(1);
    expect(overview[0].lastMessage?.id).toBe("m1");
    expect(overview[0].lastMessageAt).toBe(incoming.createdAt);
  });

  it("nie bije unread dla własnych wiadomości", () => {
    const incoming = msg({ authorUserId: "me" });
    const { overview } = applyMessageToOverview([entry({})], incoming, base);
    expect(overview[0].unreadCount).toBe(0);
    expect(overview[0].lastMessage?.id).toBe("m1");
  });

  it("nie bije unread w aktywnej, widocznej rozmowie", () => {
    const incoming = msg({ authorUserId: "other" });
    const { overview } = applyMessageToOverview([entry({})], incoming, {
      ...base,
      activeConversationId: "c1",
    });
    expect(overview[0].unreadCount).toBe(0);
  });

  it("bije unread w aktywnej rozmowie gdy karta niewidoczna", () => {
    const incoming = msg({ authorUserId: "other" });
    const { overview } = applyMessageToOverview([entry({})], incoming, {
      ...base,
      activeConversationId: "c1",
      documentVisible: false,
    });
    expect(overview[0].unreadCount).toBe(1);
  });

  it("odpowiedź w wątku nie podbija unread, ale aktualizuje lastMessage", () => {
    const incoming = msg({
      authorUserId: "other",
      threadRootId: "root",
      body: "odpowiedź",
      createdAt: "2026-07-17T10:00:00.000Z",
    });
    const prev = entry({ lastMessage: null, lastMessageAt: null });
    const { overview } = applyMessageToOverview([prev], incoming, {
      ...base,
      resolveThreadTitle: () => "Nazwa wątku",
    });
    expect(overview[0].unreadCount).toBe(0);
    expect(overview[0].lastMessage?.body).toBe("odpowiedź");
    expect(overview[0].lastMessage?.threadRootId).toBe("root");
    expect(overview[0].lastMessage?.threadTitle).toBe("Nazwa wątku");
    expect(overview[0].lastMessageAt).toBe("2026-07-17T10:00:00.000Z");
  });

  it("drugie zastosowanie tej samej wiadomości nie podbija unread", () => {
    const incoming = msg({ authorUserId: "other", createdAt: "2026-07-17T10:00:00.000Z" });
    const first = applyMessageToOverview([entry({})], incoming, base);
    const second = applyMessageToOverview(first.overview, incoming, base);
    expect(second.overview[0].unreadCount).toBe(1);
  });

  it("nieznana rozmowa → known=false", () => {
    const incoming = msg({ conversationId: "nieznana" });
    const { known } = applyMessageToOverview([entry({})], incoming, base);
    expect(known).toBe(false);
  });

  it("sortuje rozmowy po ostatniej wiadomości", () => {
    const older = entry({ id: "c1", lastMessageAt: "2026-07-17T08:00:00.000Z" });
    const newer = entry({ id: "c2", lastMessageAt: "2026-07-17T09:30:00.000Z" });
    const incoming = msg({
      conversationId: "c1",
      authorUserId: "other",
      createdAt: "2026-07-17T10:00:00.000Z",
    });
    const { overview } = applyMessageToOverview([newer, older], incoming, base);
    expect(overview.map((c) => c.id)).toEqual(["c1", "c2"]);
  });
});

describe("markOverviewRead / totalUnread", () => {
  it("zeruje unread i podbija lastRead tylko w przód", () => {
    const list = [
      entry({ id: "c1", unreadCount: 3, myLastReadAt: "2026-07-17T09:00:00.000Z" }),
      entry({ id: "c2", unreadCount: 2 }),
    ];
    const next = markOverviewRead(list, "c1", "2026-07-17T10:00:00.000Z");
    expect(next[0].unreadCount).toBe(0);
    expect(next[0].myLastReadAt).toBe("2026-07-17T10:00:00.000Z");
    expect(next[1].unreadCount).toBe(2);
    expect(totalUnread(next)).toBe(2);
  });

  it("markOverviewRead czyści też ręczne oznaczenie nieprzeczytanej", () => {
    const list = [entry({ id: "c1", unreadCount: 0, myMarkedUnread: true })];
    const next = markOverviewRead(list, "c1", "2026-07-17T10:00:00.000Z");
    expect(next[0].myMarkedUnread).toBe(false);
  });

  it("totalUnread liczy ręcznie oznaczone jako 1 przy zerowym liczniku", () => {
    const list = [
      entry({ id: "c1", unreadCount: 0, myMarkedUnread: true }),
      entry({ id: "c2", unreadCount: 4, myMarkedUnread: true }),
    ];
    // c1: brak licznika, ale marked → +1; c2: 4 (marked nie dublował)
    expect(totalUnread(list)).toBe(5);
  });
});

describe("isMuted / sortOverview", () => {
  it("isMuted: infinity zawsze, przyszła data tak, przeszła nie", () => {
    const now = new Date("2026-07-17T12:00:00.000Z");
    expect(isMuted(entry({ myMutedUntil: "infinity" }), now)).toBe(true);
    expect(isMuted(entry({ myMutedUntil: "2026-07-17T13:00:00.000Z" }), now)).toBe(true);
    expect(isMuted(entry({ myMutedUntil: "2026-07-17T11:00:00.000Z" }), now)).toBe(false);
    expect(isMuted(entry({ myMutedUntil: null }), now)).toBe(false);
  });

  it("sortOverview: przypięte na górze, wewnątrz po aktywności", () => {
    const list = [
      entry({ id: "a", lastMessageAt: "2026-07-17T08:00:00.000Z" }),
      entry({
        id: "b",
        lastMessageAt: "2026-07-17T07:00:00.000Z",
        myPinnedAt: "2026-07-17T00:00:00.000Z",
      }),
      entry({ id: "c", lastMessageAt: "2026-07-17T09:00:00.000Z" }),
    ];
    expect(sortOverview(list).map((c) => c.id)).toEqual(["b", "c", "a"]);
  });

  it("sortFavoritesAndNew: unread → pin → aktywność w miesiącu", () => {
    const now = new Date("2026-07-17T12:00:00.000Z");
    const list = [
      entry({ id: "old", lastMessageAt: "2026-05-01T08:00:00.000Z" }),
      entry({ id: "active", lastMessageAt: "2026-07-10T08:00:00.000Z" }),
      entry({
        id: "pin",
        lastMessageAt: "2026-07-01T08:00:00.000Z",
        myPinnedAt: "2026-07-01T00:00:00.000Z",
      }),
      entry({
        id: "unread",
        lastMessageAt: "2026-07-16T08:00:00.000Z",
        unreadCount: 2,
      }),
      entry({
        id: "hot",
        lastMessageAt: "2026-07-15T08:00:00.000Z",
      }),
    ];
    expect(sortFavoritesAndNew(list, now).map((c) => c.id)).toEqual([
      "unread",
      "pin",
      "hot",
      "active",
      "old",
    ]);
    expect(
      sortFavoritesAndNew(list, now, { hot: 40, active: 5, pin: 1 }).map((c) => c.id),
    ).toEqual(["unread", "pin", "hot", "active", "old"]);
  });
});

describe("overviewTitle", () => {
  it("kanał → nazwa; item → tytuł itemu; dm → pozostali członkowie; solo → Notatnik", () => {
    expect(overviewTitle(entry({ kind: "channel", name: "Budowa" }), "me", () => undefined)).toBe(
      "Budowa",
    );
    expect(
      overviewTitle(
        entry({ kind: "item", name: null, itemId: "i1" }),
        "me",
        () => "Kupić pellet",
      ),
    ).toBe("Kupić pellet");
    expect(
      overviewTitle(
        entry({
          kind: "dm",
          name: null,
          members: [
            { userId: "me", role: "member", displayName: "Ja", avatarUrl: null, lastReadAt: null },
            { userId: "u2", role: "member", displayName: "Ola", avatarUrl: null, lastReadAt: null },
          ],
        }),
        "me",
        () => undefined,
      ),
    ).toBe("Ola");
    expect(
      overviewTitle(
        entry({
          kind: "dm",
          name: null,
          members: [
            { userId: "me", role: "owner", displayName: "Ja", avatarUrl: null, lastReadAt: null },
          ],
        }),
        "me",
        () => undefined,
      ),
    ).toBe("Notatnik");
  });
});

describe("isSelfNotesConversation / findSelfNotesEntry", () => {
  it("wykrywa solo-DM należący do mnie", () => {
    const notebook = entry({
      id: "nb",
      kind: "dm",
      members: [
        { userId: "me", role: "owner", displayName: "Ja", avatarUrl: null, lastReadAt: null },
      ],
    });
    const dm = entry({
      id: "dm1",
      kind: "dm",
      members: [
        { userId: "me", role: "member", displayName: "Ja", avatarUrl: null, lastReadAt: null },
        { userId: "u2", role: "member", displayName: "Ola", avatarUrl: null, lastReadAt: null },
      ],
    });
    expect(isSelfNotesConversation(notebook, "me")).toBe(true);
    expect(isSelfNotesConversation(dm, "me")).toBe(false);
    expect(findSelfNotesEntry([dm, notebook], "me")?.id).toBe("nb");
    expect(findSelfNotesEntry([dm], "me")).toBeUndefined();
  });
});

describe("isGroupDmConversation / hub people vs channels", () => {
  it("3+ osoby → grupowy DM (kanały), 2 → osoby", () => {
    const dm1 = entry({
      id: "d1",
      kind: "dm",
      members: [
        { userId: "me", role: "member", displayName: "Ja", avatarUrl: null, lastReadAt: null },
        { userId: "u2", role: "member", displayName: "Ola", avatarUrl: null, lastReadAt: null },
      ],
    });
    const group = entry({
      id: "g1",
      kind: "dm",
      members: [
        { userId: "me", role: "member", displayName: "Ja", avatarUrl: null, lastReadAt: null },
        { userId: "u2", role: "member", displayName: "Ola", avatarUrl: null, lastReadAt: null },
        { userId: "u3", role: "member", displayName: "Ala", avatarUrl: null, lastReadAt: null },
      ],
    });
    const chan = entry({ id: "c1", kind: "channel", name: "Koordynacja" });

    expect(isGroupDmConversation(group)).toBe(true);
    expect(isGroupDmConversation(dm1)).toBe(false);

    expect(isHubPeopleConversation(dm1)).toBe(true);
    expect(isHubPeopleConversation(group)).toBe(false);

    expect(isHubChannelConversation(chan)).toBe(true);
    expect(isHubChannelConversation(group)).toBe(true);
    expect(isHubChannelConversation(dm1)).toBe(false);
  });
});

describe("notebookMainFeed / notebookThreadTitleFromBody", () => {
  it("zostawia same rooty na głównej taśmie", () => {
    const root = msg({ id: "r1", threadRootId: null });
    const reply = msg({ id: "a1", threadRootId: "r1" });
    expect(notebookMainFeed([root, reply]).map((m) => m.id)).toEqual(["r1"]);
  });

  it("ukrywa usunięte i zarchiwizowane (chyba że includeArchived)", () => {
    const live = msg({ id: "a", threadRootId: null });
    const gone = msg({
      id: "b",
      threadRootId: null,
      deletedAt: "2026-08-01T00:00:00.000Z",
    });
    const archived = msg({
      id: "c",
      threadRootId: null,
      threadArchivedAt: "2026-08-01T00:00:00.000Z",
    });
    expect(notebookMainFeed([live, gone, archived]).map((m) => m.id)).toEqual([
      "a",
    ]);
    expect(
      notebookMainFeed([live, gone, archived], { includeArchived: true }).map(
        (m) => m.id,
      ),
    ).toEqual(["a", "c"]);
  });

  it("bierze pierwszą linię nagłówka albo Szczegóły", () => {
    expect(notebookThreadTitleFromBody("Zakupy\n- mleko")).toBe("Zakupy");
    expect(notebookThreadTitleFromBody("   ")).toBe("Szczegóły");
    expect(notebookThreadTitleFromBody("x".repeat(50))).toHaveLength(40);
  });

  it("display title Notatnika ignoruje threadTitle i bierze body", () => {
    const root = msg({
      id: "r1",
      body: "Aktualna treść",
      threadTitle: "Stara nazwa",
    });
    expect(notebookThreadDisplayTitle(root)).toBe("Aktualna treść");
    expect(notebookThreadDisplayTitle(msg({ id: "r2", body: "  " }))).toBe(
      "Szczegóły",
    );
  });

  it("notebookDashboardPreview pomija archiwum i usunięte", () => {
    const live = msg({
      id: "live",
      threadRootId: null,
      body: "Aktywna notatka",
      createdAt: "2026-08-20T10:00:00.000Z",
    });
    const archived = msg({
      id: "arch",
      threadRootId: null,
      body: "Stara notatka",
      createdAt: "2026-08-24T10:00:00.000Z",
      threadArchivedAt: "2026-08-25T00:00:00.000Z",
    });
    const deleted = msg({
      id: "gone",
      threadRootId: null,
      body: "Usunięta",
      createdAt: "2026-08-30T10:00:00.000Z",
      deletedAt: "2026-08-30T11:00:00.000Z",
    });

    expect(notebookLatestVisibleMessage([live, archived, deleted])?.id).toBe(
      "live",
    );

    const onlyArchived = notebookDashboardPreview(
      {
        lastMessage: {
          id: "arch",
          kind: "text",
          body: "Stara notatka",
          authorUserId: "u1",
          createdAt: "2026-08-24T10:00:00.000Z",
          deletedAt: null,
        },
        lastMessageAt: "2026-08-24T10:00:00.000Z",
      },
      [live, archived],
    );
    expect(onlyArchived.message?.id).toBe("live");

    const allHidden = notebookDashboardPreview(
      {
        lastMessage: {
          id: "arch",
          kind: "text",
          body: "Stara notatka",
          authorUserId: "u1",
          createdAt: "2026-08-24T10:00:00.000Z",
          deletedAt: null,
        },
        lastMessageAt: "2026-08-24T10:00:00.000Z",
      },
      [archived, deleted],
    );
    expect(allHidden.message).toBeNull();

    const beforeLoad = notebookDashboardPreview(
      {
        lastMessage: {
          id: "arch",
          kind: "text",
          body: "Stara notatka",
          authorUserId: "u1",
          createdAt: "2026-08-24T10:00:00.000Z",
          deletedAt: null,
        },
        lastMessageAt: "2026-08-24T10:00:00.000Z",
      },
      [],
    );
    expect(beforeLoad.message).toBeNull();
  });
});

describe("reconcilePinnedList (CHAT6: przypinanie wątków)", () => {
  it("dodaje przypiętą wiadomość i sortuje: najnowsze przypięcie pierwsze", () => {
    const a = msg({ id: "a", pinnedAt: "2026-07-18T10:00:00.000Z" });
    const b = msg({ id: "b", pinnedAt: "2026-07-18T11:00:00.000Z" });
    const withA = reconcilePinnedList(undefined, a);
    expect(withA?.map((m) => m.id)).toEqual(["a"]);
    const withBoth = reconcilePinnedList(withA!, b);
    expect(withBoth?.map((m) => m.id)).toEqual(["b", "a"]);
  });

  it("usuwa z listy po odpięciu i po skasowaniu wiadomości", () => {
    const a = msg({ id: "a", pinnedAt: "2026-07-18T10:00:00.000Z" });
    const list = reconcilePinnedList(undefined, a)!;
    expect(reconcilePinnedList(list, msg({ id: "a", pinnedAt: null }))).toEqual([]);
    expect(
      reconcilePinnedList(
        list,
        msg({
          id: "a",
          pinnedAt: "2026-07-18T10:00:00.000Z",
          deletedAt: "2026-07-18T12:00:00.000Z",
        }),
      ),
    ).toEqual([]);
  });

  it("zwraca null, gdy nic się nie zmienia (nieprzypięta spoza listy)", () => {
    expect(reconcilePinnedList(undefined, msg({ id: "x" }))).toBeNull();
    const list = [msg({ id: "a", pinnedAt: "2026-07-18T10:00:00.000Z" })];
    expect(reconcilePinnedList(list, msg({ id: "x" }))).toBeNull();
  });

  it("odpowiedzi w wątkach nie trafiają na listę przypiętych", () => {
    expect(
      reconcilePinnedList(
        undefined,
        msg({ id: "r", threadRootId: "root", pinnedAt: "2026-07-18T10:00:00.000Z" }),
      ),
    ).toBeNull();
  });

  it("aktualizacja przypiętej zachowuje znane zagnieżdżenia", () => {
    const withAtt = {
      ...msg({ id: "a", pinnedAt: "2026-07-18T10:00:00.000Z" }),
      attachments: [
        {
          id: "att1",
          messageId: "a",
          bucketPath: "p",
          thumbPath: null,
          fileName: "f.png",
          mimeType: "image/png",
          sizeBytes: 1,
          width: null,
          height: null,
        },
      ],
    };
    const list = reconcilePinnedList(undefined, withAtt)!;
    const updated = reconcilePinnedList(
      list,
      msg({ id: "a", body: "edytowana", pinnedAt: "2026-07-18T10:00:00.000Z" }),
    )!;
    expect(updated[0].body).toBe("edytowana");
    expect(updated[0].attachments?.[0].id).toBe("att1");
  });
});

describe("applyFocusIncoming (CHAT6: okno kontekstowe)", () => {
  const focusBase: FocusFeed = {
    conversationId: "c1",
    anchorId: "anchor",
    messages: [msg({ id: "anchor" })],
    hasOlder: true,
    hasNewer: false,
  };

  it("dopisuje nową wiadomość, gdy okno doładowane do końca", () => {
    const incoming = msg({ id: "new", createdAt: "2026-07-18T12:00:00.000Z" });
    const next = applyFocusIncoming(focusBase, incoming);
    expect(next?.messages.map((m) => m.id)).toEqual(["anchor", "new"]);
  });

  it("ignoruje, gdy okno ma jeszcze nowsze strony (hasNewer)", () => {
    expect(
      applyFocusIncoming({ ...focusBase, hasNewer: true }, msg({ id: "new" })),
    ).toBeNull();
  });

  it("ignoruje inne rozmowy i duplikaty; dopisuje odpowiedzi w wątku", () => {
    expect(
      applyFocusIncoming(focusBase, msg({ id: "n", conversationId: "c2" })),
    ).toBeNull();
    expect(applyFocusIncoming(focusBase, msg({ id: "anchor" }))).toBeNull();
    expect(applyFocusIncoming(null, msg({ id: "n" }))).toBeNull();
    const reply = applyFocusIncoming(
      focusBase,
      msg({ id: "n", threadRootId: "anchor" }),
    );
    expect(reply?.messages.map((m) => m.id)).toEqual(["anchor", "n"]);
  });
});

describe("threadDisplayTitle", () => {
  it("używa zapisanej nazwy, inaczej treści wiadomości", () => {
    expect(defaultThreadTitle(msg({ body: "  hej   świecie  " }))).toBe("hej świecie");
    expect(threadDisplayTitle(msg({ body: "root", threadTitle: "Nazwa" }))).toBe("Nazwa");
    expect(threadDisplayTitle(msg({ body: "root", threadTitle: null }))).toBe("root");
    expect(threadDisplayTitle(msg({ kind: "gif", body: "" }))).toBe("GIF");
  });
});

describe("formatConversationLastPreview", () => {
  it("dla odpowiedzi w wątku pokazuje nazwę wątku i treść", () => {
    expect(
      formatConversationLastPreview(
        {
          id: "m1",
          kind: "text",
          body: "DFGHJ",
          authorUserId: "u1",
          createdAt: "2026-07-17T10:00:00.000Z",
          deletedAt: null,
          threadRootId: "root",
          threadTitle: "Zapiski wątek",
        },
        "Ty",
      ),
    ).toBe("Zapiski wątek: DFGHJ");
  });

  it("dla wiadomości głównej pokazuje autora", () => {
    expect(
      formatConversationLastPreview(
        {
          id: "m1",
          kind: "text",
          body: "DFGHJ",
          authorUserId: "u1",
          createdAt: "2026-07-17T10:00:00.000Z",
          deletedAt: null,
        },
        "Ty",
      ),
    ).toBe("Ty: DFGHJ");
  });
});

describe("groupThreadAnnotations", () => {
  it("łączy kolejne odpowiedzi z tym samym wątkiem", () => {
    const items = groupThreadAnnotations(
      [
        msg({ id: "a", threadRootId: null, body: "główna" }),
        msg({ id: "b", threadRootId: "root1", body: "r1" }),
        msg({ id: "c", threadRootId: "root1", body: "r2" }),
        msg({ id: "d", threadRootId: "root1", body: "r3" }),
        msg({ id: "e", threadRootId: null, body: "znów główna" }),
      ],
      false,
    );
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({ type: "message", msg: expect.objectContaining({ id: "a" }) });
    expect(items[1]).toMatchObject({
      type: "threadGroup",
      rootId: "root1",
      messages: [{ id: "b" }, { id: "c" }, { id: "d" }],
    });
    expect(items[2]).toEqual({ type: "message", msg: expect.objectContaining({ id: "e" }) });
  });

  it("przerywa grupę przy innym wątku", () => {
    const items = groupThreadAnnotations(
      [
        msg({ id: "b", threadRootId: "root1" }),
        msg({ id: "c", threadRootId: "root2" }),
        msg({ id: "d", threadRootId: "root1" }),
      ],
      false,
    );
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.type)).toEqual(["threadGroup", "threadGroup", "threadGroup"]);
    expect(items[0]).toMatchObject({ rootId: "root1", messages: [{ id: "b" }] });
    expect(items[1]).toMatchObject({ rootId: "root2", messages: [{ id: "c" }] });
    expect(items[2]).toMatchObject({ rootId: "root1", messages: [{ id: "d" }] });
  });

  it("pojedyncza adnotacja to grupa długości 1", () => {
    const items = groupThreadAnnotations(
      [msg({ id: "b", threadRootId: "root1" })],
      false,
    );
    expect(items).toEqual([
      {
        type: "threadGroup",
        rootId: "root1",
        messages: [expect.objectContaining({ id: "b" })],
      },
    ]);
  });

  it("w wątku nie grupuje", () => {
    const items = groupThreadAnnotations(
      [
        msg({ id: "b", threadRootId: "root1" }),
        msg({ id: "c", threadRootId: "root1" }),
      ],
      true,
    );
    expect(items).toEqual([
      { type: "message", msg: expect.objectContaining({ id: "b" }) },
      { type: "message", msg: expect.objectContaining({ id: "c" }) },
    ]);
  });

  it("pomija root mostu Tablic — zostaje tylko adnotacja odpowiedzi", () => {
    const root = msg({
      id: "root-board",
      body: "Zgłoszenie Ogrodu zimowego Polna",
      threadTitle: "Zgłoszenie Ogrodu zimowego Polna",
      payload: {
        boardMirror: {
          role: "root",
          boardId: "b1",
          topicId: "t1",
        },
      },
    });
    const reply = msg({
      id: "reply-board",
      body: "Wymagana decyzja WZ. trzeba przygotowac rysunki",
      threadRootId: "root-board",
      authorUserId: "u2",
      payload: {
        boardMirror: {
          role: "reply",
          boardId: "b1",
          topicId: "t1",
          sourceMessageId: "src1",
        },
      },
    });
    expect(isBoardMirrorRoot(root)).toBe(true);
    expect(isBoardMirrorRoot(reply)).toBe(false);

    const main = groupThreadAnnotations([root, reply], false);
    expect(main).toEqual([
      {
        type: "threadGroup",
        rootId: "root-board",
        messages: [expect.objectContaining({ id: "reply-board" })],
      },
    ]);

    const inThread = groupThreadAnnotations([root, reply], true);
    expect(inThread).toEqual([
      { type: "message", msg: expect.objectContaining({ id: "reply-board" }) },
    ]);
  });

  it("ukrywa usuniętą adnotację lustra tematu — kanał nie pokazuje treści", () => {
    const reply = msg({
      id: "reply-board",
      body: "Linda techniczny na domki jest gotowy",
      threadRootId: "root-board",
      deletedAt: "2026-12-02T14:00:00.000Z",
      payload: {
        boardMirror: {
          role: "reply",
          boardId: "b1",
          topicId: "t1",
          sourceMessageId: "src1",
        },
      },
    });
    expect(isBoardMirrorReply(reply)).toBe(true);
    expect(groupThreadAnnotations([reply], false)).toEqual([]);
  });
});
