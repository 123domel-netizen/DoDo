import { describe, expect, it } from "vitest";
import { nativeRecurrenceToRruleLines } from "@/lib/recurrenceRules";
import {
  buildBody,
  canEnqueueGoogleSync,
  classifyGoogleEvent,
  dodoGoogleEventId,
  dodoRecurrenceToLines,
  emptySyncState,
  gateAutomaticRun,
  googleAllDayToIso,
  googleRecurrenceSeriesId,
  commitHideGuestEvent,
  instanceFallbackDisabled,
  omitGuestSyncedPatch,
  isGoogleGuestItem,
  isGoogleRecurrenceInstanceId,
  isoToGoogleAllDay,
  outboundNeeded,
  planAfterRruleRejected,
  planPush,
  pullPass,
  readGoogleEventIdentity,
  shouldQueueAfterLocalEdit,
  verificationFailed,
  webhookAuthorized,
  type GEvent,
  type PullContext,
  type PushLookup,
  type SyncItem,
  type SyncLink,
} from "../../../supabase/functions/_shared/googleSyncRules";

const ITEM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function ctx(now = "2026-06-15T12:00:00.000Z"): PullContext {
  let n = 0;
  return {
    now,
    windowStart: "2026-06-01T00:00:00.000Z",
    windowEnd: "2026-09-15T00:00:00.000Z",
    allocateId: () => {
      n += 1;
      return `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${n}`.padEnd(36, "0").slice(0, 36);
    },
    googleAccountId: "acct-1",
    calendarId: "primary",
  };
}

function event(partial: Partial<GEvent> & Pick<GEvent, "id">): GEvent {
  return {
    status: "confirmed",
    summary: "Spotkanie",
    description: "",
    start: "2026-06-15T10:00:00.000Z",
    end: "2026-06-15T11:00:00.000Z",
    allDay: false,
    etag: "e1",
    updated: "2026-06-15T09:00:00.000Z",
    ...partial,
  };
}

function item(partial: Partial<SyncItem> = {}): SyncItem {
  return {
    id: ITEM,
    type: "event",
    title: "Spotkanie",
    description: "",
    start: "2026-06-15T10:00:00.000Z",
    end: "2026-06-15T11:00:00.000Z",
    allDay: false,
    deletedAt: null,
    shareRole: "owner",
    showInCalendar: true,
    nativeRecurrence: null,
    recurrenceLines: null,
    googleOrigin: "dodo",
    googleCalendarEventId: null,
    googleIcalUid: null,
    googleCancelled: false,
    googlePulledAt: null,
    googleGuest: null,
    recurrenceHold: null,
    updatedAt: "2026-06-15T08:00:00.000Z",
    exceptions: [],
    ...partial,
  };
}

function lookup(partial: Partial<PushLookup> = {}): PushLookup {
  return {
    link: null,
    byDodoItemId: null,
    byDeterministicId: null,
    notFoundOnPatch: false,
    conflictOnPost: false,
    ...partial,
  };
}

function link(partial: Partial<SyncLink> = {}): SyncLink {
  return {
    itemId: ITEM,
    externalId: dodoGoogleEventId(ITEM),
    icalUid: null,
    etag: "e1",
    origin: "dodo",
    lastPushedAt: "2026-06-15T08:00:00.000Z",
    lastPulledAt: null,
    googleAccountId: "acct-1",
    calendarId: "primary",
    ownershipKind: "dodo-origin",
    organizerSelf: true,
    attendeeResponseStatus: null,
    hiddenAt: null,
    ...partial,
  };
}

describe("tożsamość i spirala", () => {
  it("dwa importy tego samego id dają jeden wiersz", () => {
    const ev = event({ id: "g-1" });
    const first = pullPass(emptySyncState(), [ev], ctx());
    const second = pullPass(first.state, [ev], ctx());
    expect(first.created).toBe(1);
    expect(second.created).toBe(0);
    expect(second.state.items).toHaveLength(1);
    expect(second.state.items[0]?.id).toBe(first.state.items[0]?.id);
  });

  it("zapis przerwany po utworzeniu wydarzenia przy drugim przebiegu robi PATCH, nie drugi POST", () => {
    const det = dodoGoogleEventId(ITEM);
    const effect = planPush(
      item(),
      lookup({
        byDeterministicId: { id: det, status: "confirmed", etag: "e9" },
        byDodoItemId: { id: det, status: "confirmed", etag: "e9" },
      }),
    );
    expect(effect.type).toBe("patch");
    if (effect.type === "patch") expect(effect.externalId).toBe(det);
  });

  it("409 na deterministycznym id też jest PATCH tego samego id", () => {
    const det = dodoGoogleEventId(ITEM);
    const effect = planPush(
      item(),
      lookup({
        conflictOnPost: true,
        byDeterministicId: { id: det, status: "confirmed", etag: "e9" },
      }),
    );
    expect(effect.type).toBe("patch");
  });

  it("404 przy żywym dodoItemId nie robi POST", () => {
    const det = dodoGoogleEventId(ITEM);
    const effect = planPush(
      item(),
      lookup({
        link: link({ externalId: "stare-id" }),
        notFoundOnPatch: true,
        byDodoItemId: { id: det, status: "confirmed", etag: "e2" },
      }),
    );
    expect(effect.type).toBe("patch");
    if (effect.type === "patch") expect(effect.externalId).toBe(det);
  });

  it("dwa różne wydarzenia z tym samym dodoItemId przerywają przebieg", () => {
    const id = ITEM;
    const first = pullPass(
      emptySyncState(),
      [event({ id: "g-a", private: { dodoItemId: id, dodoOrigin: "google" } })],
      ctx(),
    );
    const second = pullPass(
      first.state,
      [event({ id: "g-b", private: { dodoItemId: id, dodoOrigin: "google" } })],
      ctx(),
    );
    expect(second.hardStop).toBe("duplicate-dodo-item-id");
    expect(second.state.items).toHaveLength(1);
  });

  it("drugi przebieg na niezmienionym zestawie nie tworzy nic", () => {
    const events = [event({ id: "g-1" }), event({ id: "g-2", summary: "Inne" })];
    const first = pullPass(emptySyncState(), events, ctx());
    const second = pullPass(first.state, events, ctx());
    expect(second.created).toBe(0);
    expect(verificationFailed(second.created, 0)).toBe(false);
  });
});

describe("cykle", () => {
  it("instancja cyklu i birthday nie tworzą pozycji", () => {
    const birthday = pullPass(
      emptySyncState(),
      [event({ id: "bday", eventType: "birthday" })],
      ctx(),
    );
    const instance = pullPass(
      emptySyncState(),
      [event({ id: "series_20260615T100000Z", recurringEventId: "series" })],
      ctx(),
    );
    expect(birthday.created).toBe(0);
    expect(birthday.state.items).toHaveLength(0);
    expect(instance.created).toBe(0);
    expect(instance.state.items).toHaveLength(0);
  });

  it.each([
    ["daily", { frequency: "daily" as const, interval: 1 }, "RRULE:FREQ=DAILY;INTERVAL=1"],
    [
      "weekly",
      { frequency: "weekly" as const, interval: 1, byWeekday: [1] },
      "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO",
    ],
    [
      "weekdays",
      { frequency: "daily" as const, interval: 1, weekdaysOnly: true },
      "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR",
    ],
    ["monthly", { frequency: "monthly" as const, interval: 1 }, "RRULE:FREQ=MONTHLY;INTERVAL=1"],
    ["yearly", { frequency: "yearly" as const, interval: 1 }, "RRULE:FREQ=YEARLY;INTERVAL=1"],
  ])("%s z DoDo wychodzi jako jeden RRULE i jeden id Google", (_name, rec, line) => {
    const row = item({ nativeRecurrence: rec });
    const effect = planPush(row, lookup());
    expect(effect.type).toBe("post");
    if (effect.type !== "post") return;
    expect(effect.eventId).toBe(dodoGoogleEventId(ITEM));
    expect(effect.body.recurrence).toEqual([line]);
    expect(effect.body.id).toBe(effect.eventId);
    expect(dodoRecurrenceToLines(rec, row)).toEqual(
      nativeRecurrenceToRruleLines(rec, { start: row.start }),
    );
  });

  it("odrzucenie RRULE nie uruchamia tworzenia wystąpień", () => {
    expect(planAfterRruleRejected()).toEqual({ type: "abort-item", reason: "rrule-rejected" });
    expect(instanceFallbackDisabled()).toBe(true);
  });

  it("ponad 60 wystąpień zostawia jeden wiersz next-only i drugi przebieg tylko przesuwa datę", () => {
    const ev = event({
      id: "daily-1",
      start: "2026-06-01T12:00:00.000Z",
      end: "2026-06-02T12:00:00.000Z",
      allDay: true,
      recurrence: ["RRULE:FREQ=DAILY;INTERVAL=1"],
    });
    const first = pullPass(emptySyncState(), [ev], ctx("2026-06-15T12:00:00.000Z"));
    expect(first.created).toBe(1);
    expect(first.state.items[0]?.recurrenceHold).toBe("next-only");
    expect(first.state.items[0]?.recurrenceLines).toBeNull();
    expect(first.state.items[0]?.start).toBe("2026-06-15T12:00:00.000Z");

    const second = pullPass(first.state, [ev], ctx("2026-06-16T12:00:00.000Z"));
    expect(second.created).toBe(0);
    expect(second.state.items).toHaveLength(1);
    expect(second.state.items[0]?.id).toBe(first.state.items[0]?.id);
    expect(second.state.items[0]?.start).toBe("2026-06-16T12:00:00.000Z");
  });

  it("drugi poniedziałek i BYSETPOS dają jeden wiersz next-only", () => {
    for (const recurrence of [
      ["RRULE:FREQ=MONTHLY;BYDAY=2MO"],
      ["RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1"],
    ]) {
      const ev = event({
        id: `odd-${recurrence[0]}`,
        start: "2026-01-12T10:00:00.000Z",
        end: "2026-01-12T11:00:00.000Z",
        recurrence,
        nextInstanceStart: "2026-06-08T10:00:00.000Z",
        nextInstanceEnd: "2026-06-08T11:00:00.000Z",
      });
      const first = pullPass(emptySyncState(), [ev], ctx());
      expect(first.created).toBe(1);
      expect(first.state.items[0]?.recurrenceHold).toBe("next-only");
      expect(first.state.items[0]?.start).toBe("2026-06-08T10:00:00.000Z");
      const later = {
        ...ev,
        nextInstanceStart: "2026-07-13T10:00:00.000Z",
        nextInstanceEnd: "2026-07-13T11:00:00.000Z",
      };
      const second = pullPass(first.state, [later], ctx("2026-06-20T12:00:00.000Z"));
      expect(second.created).toBe(0);
      expect(second.state.items).toHaveLength(1);
      expect(second.state.items[0]?.start).toBe("2026-07-13T10:00:00.000Z");
    }
  });

  it("bezpieczny cykl miesięczny zostaje jedną serią, a wyjątek nie dokłada wiersza", () => {
    const master = event({
      id: "month-1",
      start: "2026-06-15T10:00:00.000Z",
      end: "2026-06-15T11:00:00.000Z",
      recurrence: ["RRULE:FREQ=MONTHLY;INTERVAL=1"],
    });
    const imported = pullPass(emptySyncState(), [master], ctx());
    expect(imported.state.items).toHaveLength(1);
    expect(imported.state.items[0]?.recurrenceHold).toBeNull();
    expect(imported.state.items[0]?.recurrenceLines).toEqual(["RRULE:FREQ=MONTHLY;INTERVAL=1"]);
    const withException = pullPass(
      imported.state,
      [
        master,
        event({
          id: "month-1_20260715T100000Z",
          recurringEventId: "month-1",
          originalStart: "2026-07-15T10:00:00.000Z",
          status: "cancelled",
        }),
      ],
      ctx(),
    );
    expect(withException.created).toBe(0);
    expect(withException.state.items).toHaveLength(1);
    expect(withException.state.items[0]?.exceptions).toHaveLength(1);
  });
});

describe("echo, anulowanie, całodniowe", () => {
  it("id wystąpienia z __ nie wchodzi do kolejki", () => {
    expect(canEnqueueGoogleSync(`${ITEM}__1718445600000`)).toBe(false);
    expect(canEnqueueGoogleSync("board-date:topic:field")).toBe(false);
    expect(canEnqueueGoogleSync(ITEM)).toBe(true);
    expect(
      shouldQueueAfterLocalEdit(
        item({
          googlePulledAt: "2026-06-15T12:00:00.000Z",
          updatedAt: "2026-06-15T12:00:00.000Z",
        }),
      ),
    ).toBe(false);
    expect(
      shouldQueueAfterLocalEdit(
        item({
          googlePulledAt: "2026-06-15T12:00:00.000Z",
          updatedAt: "2026-06-15T12:00:01.000Z",
        }),
      ),
    ).toBe(true);
  });

  it("ten sam etag i zmiana etag bez zmiany treści nie ruszają pozycji", () => {
    const ev = event({ id: "g-1", etag: "e1" });
    const imported = pullPass(emptySyncState(), [ev], ctx());
    const same = pullPass(imported.state, [ev], ctx());
    expect(same.created).toBe(0);
    expect(same.updated).toBe(0);
    expect(same.state.items[0]?.updatedAt).toBe(imported.state.items[0]?.updatedAt);

    const guests = pullPass(
      imported.state,
      [event({ id: "g-1", etag: "e2", updated: "2026-06-15T18:00:00.000Z" })],
      ctx(),
    );
    expect(guests.created).toBe(0);
    expect(guests.state.items[0]?.updatedAt).toBe(imported.state.items[0]?.updatedAt);
    expect(guests.state.items[0]?.title).toBe("Spotkanie");
    expect(guests.state.links[0]?.etag).toBe("e2");
  });

  it("anulowanie chowa pozycję, a powrót tego samego id jej nie dubluje", () => {
    const ev = event({ id: "g-1" });
    const imported = pullPass(emptySyncState(), [ev], ctx());
    const hidden = pullPass(imported.state, [{ ...ev, status: "cancelled" }], ctx());
    expect(hidden.created).toBe(0);
    expect(hidden.state.items).toHaveLength(1);
    expect(hidden.state.items[0]?.googleCancelled).toBe(true);
    expect(hidden.state.items[0]?.deletedAt).toBeNull();
    const back = pullPass(hidden.state, [ev], ctx());
    expect(back.created).toBe(0);
    expect(back.state.items).toHaveLength(1);
    expect(back.state.items[0]?.id).toBe(imported.state.items[0]?.id);
    expect(back.state.items[0]?.googleCancelled).toBe(false);
  });

  it("tombstone z DoDo kasuje jedno wydarzenie i nie wstawia nowego, gdy Google odeśle cancelled", () => {
    const row = item({ deletedAt: "2026-06-15T07:00:00.000Z" });
    const externalId = dodoGoogleEventId(ITEM);
    const effect = planPush(row, lookup({ link: link({ externalId }) }));
    expect(effect.type).toBe("delete");
    if (effect.type === "delete") expect(effect.externalId).toBe(externalId);

    const state = {
      items: [row],
      links: [link({ externalId: "g-keep", origin: "dodo" })],
    };
    const pulled = pullPass(state, [event({ id: "g-keep", status: "cancelled" })], ctx());
    expect(pulled.created).toBe(0);
    expect(pulled.state.items).toHaveLength(1);
    expect(pulled.state.items[0]?.deletedAt).toBe(row.deletedAt);
  });

  it("całodniowe tam i z powrotem zostawia ten sam dzień, także na zmianie czasu", () => {
    for (const [start, end] of [
      ["2026-01-15", "2026-01-16"],
      ["2026-03-29", "2026-03-30"],
      ["2026-10-25", "2026-10-26"],
    ] as const) {
      const iso = googleAllDayToIso(start, end);
      expect(isoToGoogleAllDay(iso.start, iso.end)).toEqual({ startDate: start, endDate: end });
    }
  });

  it("PATCH nie niesie gości ani przypomnień, POST niesie puste przypomnienia i id", () => {
    const posted = planPush(item({ title: "A", description: "B" }), lookup());
    expect(posted.type).toBe("post");
    if (posted.type !== "post") return;
    expect(Object.keys(posted.body).sort()).toEqual(
      ["description", "end", "extendedProperties", "id", "reminders", "start", "summary"].sort(),
    );
    expect(posted.body.reminders).toEqual({ useDefault: false, overrides: [] });
    expect(posted.body.extendedProperties.private.dodoItemId).toBe(ITEM);

    const patched = buildBody(item({ googleOrigin: "google" }), undefined, "patch", null, {
      foreign: "keep",
    });
    expect(patched.reminders).toBeUndefined();
    expect(patched.recurrence).toBeUndefined();
    expect(patched.extendedProperties.private.foreign).toBe("keep");
    expect("attendees" in patched).toBe(false);
  });

  it("import nie wraca do Google, a edycja użytkownika wraca", () => {
    const row = item({
      updatedAt: "2026-06-15T12:00:00.000Z",
      googlePulledAt: "2026-06-15T12:00:00.000Z",
    });
    const linked = link({ lastPushedAt: "2026-06-15T08:00:00.000Z" });
    expect(outboundNeeded(row, linked)).toBe(false);
    expect(outboundNeeded(
      item({ updatedAt: "2026-06-15T13:00:00.000Z", googlePulledAt: "2026-06-15T12:00:00.000Z" }),
      linked,
    )).toBe(true);
    expect(outboundNeeded(item({ googleOrigin: null, googlePulledAt: null }), null)).toBe(true);
    expect(outboundNeeded(item({ recurrenceHold: "next-only" }), null)).toBe(false);
  });

  it("webhook wymaga zgodnego kanału, zasobu i tokenu", () => {
    const stored = { channelId: "c", resourceId: "r", token: "t" };
    expect(webhookAuthorized(stored, stored)).toBe(true);
    expect(webhookAuthorized(stored, { ...stored, token: "inny" })).toBe(false);
    expect(webhookAuthorized(stored, { ...stored, token: null })).toBe(false);
    expect(webhookAuthorized({ ...stored, token: null }, stored)).toBe(false);
  });

  it("automatyczny przebieg ponad limit czeka na kliknięcie", () => {
    expect(gateAutomaticRun({ newItems: 16, newPosts: 0 }, { initial: false, manual: false })).toBe(
      "pause",
    );
    expect(gateAutomaticRun({ newItems: 16, newPosts: 0 }, { initial: true, manual: false })).toBe(
      "run",
    );
    expect(verificationFailed(1, 0)).toBe(true);
  });
});

const TEAMS_DESCRIPTION = "Microsoft Teams\nhttps://teams.microsoft.com/l/meetup-join/19%3ameeting";
const EXTERNAL_ID = "_60q30c1g60o30e1i88s34h9g64o30c1g";

function invite(partial: Partial<GEvent> = {}): GEvent {
  return event({
    id: EXTERNAL_ID,
    summary: "Fundacja Rodzinna – omówienie",
    description: TEAMS_DESCRIPTION,
    start: "2026-12-03T12:00:00.000Z",
    end: "2026-12-03T13:00:00.000Z",
    organizerSelf: false,
    creatorSelf: false,
    selfResponse: "accepted",
    ...partial,
  });
}

describe("zaproszenia zewnętrzne", () => {
  it("mapuje organizatora, twórcę i własną odpowiedź, bez filtrowania Teams", () => {
    expect(readGoogleEventIdentity({
      organizer: { self: false },
      creator: { self: false },
      attendees: [
        { self: false, responseStatus: "accepted" },
        { self: true, responseStatus: "accepted" },
      ],
    })).toEqual({ organizerSelf: false, creatorSelf: false, selfResponse: "accepted" });
    expect(readGoogleEventIdentity({})).toEqual({
      organizerSelf: null,
      creatorSelf: null,
      selfResponse: null,
    });
    const mapped = invite();
    expect(mapped.description).toContain("teams.microsoft.com");
    expect(isGoogleRecurrenceInstanceId(mapped.id)).toBe(false);
    expect(classifyGoogleEvent(mapped)).toBe("master");
  });

  it("zewnętrzne zaproszenie z ID od _ importuje się jako zwykłe wydarzenie", () => {
    const first = pullPass(emptySyncState(), [invite()], ctx());
    expect(first.created).toBe(1);
    expect(first.state.items[0]?.googleCalendarEventId).toBe(EXTERNAL_ID);
    expect(first.state.items[0]?.googleGuest).toBe(true);
    expect(isGoogleGuestItem(first.state.items[0]!)).toBe(true);
    expect(first.state.items[0]?.description).toContain("Teams");
    const second = pullPass(first.state, [invite()], ctx());
    expect(second.created).toBe(0);
    expect(second.state.items).toHaveLength(1);
    expect(second.state.items[0]?.id).toBe(first.state.items[0]?.id);
  });

  it("prawdziwe ID series_20261203T130000Z nadal jest instance, a recurringEventId ma pierwszeństwo", () => {
    expect(isGoogleRecurrenceInstanceId("_20261203")).toBe(false);
    expect(isGoogleRecurrenceInstanceId("_20261203T130000Z")).toBe(false);
    expect(isGoogleRecurrenceInstanceId("series_20261203")).toBe(true);
    expect(isGoogleRecurrenceInstanceId("series_20261203T130000Z")).toBe(true);
    expect(googleRecurrenceSeriesId("_60q30_20261203T130000Z")).toBe("_60q30");
    expect(isGoogleRecurrenceInstanceId(EXTERNAL_ID)).toBe(false);
    const bySuffix = pullPass(
      emptySyncState(),
      [event({ id: "series_20261203T130000Z" })],
      ctx(),
    );
    expect(bySuffix.created).toBe(0);
    expect(classifyGoogleEvent(event({ id: "plain", recurringEventId: "series" }))).toBe("instance");
    const byField = pullPass(
      emptySyncState(),
      [event({ id: "plain", recurringEventId: "series" })],
      ctx(),
    );
    expect(byField.created).toBe(0);
    expect(byField.state.items).toHaveLength(0);
  });

  it.each(["accepted", "tentative", "needsAction"] as const)("%s jest importowane", (response) => {
    const pass = pullPass(emptySyncState(), [invite({ selfResponse: response })], ctx());
    expect(pass.created).toBe(1);
    expect(pass.state.items[0]?.googleGuest).toBe(true);
  });

  it("brak attendees jest importowany", () => {
    const pass = pullPass(
      emptySyncState(),
      [invite({ selfResponse: null, organizerSelf: null, creatorSelf: null })],
      ctx(),
    );
    expect(pass.created).toBe(1);
    expect(pass.state.items[0]?.googleGuest).toBeNull();
  });

  it("declined jest pomijane", () => {
    const pass = pullPass(emptySyncState(), [invite({ selfResponse: "declined" })], ctx());
    expect(pass.created).toBe(0);
    expect(pass.state.items).toHaveLength(0);
  });

  it("cancelled nie tworzy wydarzenia", () => {
    const pass = pullPass(emptySyncState(), [invite({ status: "cancelled", selfResponse: "accepted" })], ctx());
    expect(pass.created).toBe(0);
    expect(pass.state.items).toHaveLength(0);
  });

  it("własne wydarzenie organizatora zostaje edytowalne, a brak organizatora nie blokuje starego rekordu DoDo", () => {
    const own = pullPass(emptySyncState(), [invite({ id: "own-1", organizerSelf: true })], ctx());
    expect(own.state.items[0]?.googleGuest).toBe(false);
    expect(isGoogleGuestItem(own.state.items[0]!)).toBe(false);

    const dodo = item({ googleOrigin: "dodo", googleGuest: null });
    const linked = {
      items: [dodo],
      links: [link({ externalId: "dodo-event", origin: "dodo" })],
    };
    const pulled = pullPass(
      linked,
      [invite({ id: "dodo-event", organizerSelf: false, private: { dodoItemId: ITEM, dodoOrigin: "dodo" } })],
      ctx(),
    );
    expect(pulled.state.items[0]?.googleGuest).toBe(false);
    expect(isGoogleGuestItem(pulled.state.items[0]!)).toBe(false);
  });

  it("zaproszenie gościa jest read-only i planPush nie wysyła PATCH", () => {
    const imported = pullPass(emptySyncState(), [invite()], ctx());
    const row = imported.state.items[0]!;
    const guestLink = imported.state.links[0]!;
    expect(guestLink.ownershipKind).toBe("guest");
    const edited = {
      ...row,
      googleGuest: false,
      title: "Zmienione lokalnie",
      description: "inny opis",
      start: "2026-12-03T15:00:00.000Z",
      updatedAt: "2026-12-03T15:00:00.000Z",
    };
    const effect = planPush(edited, lookup({ link: guestLink }));
    expect(effect).toEqual({ type: "skip", reason: "guest-readonly" });
    expect(outboundNeeded(edited, guestLink)).toBe(false);
    expect(omitGuestSyncedPatch(row, { title: "Zmienione", groupId: "g" })).toEqual({ groupId: "g" });
    expect(omitGuestSyncedPatch(row, { start: "2026-12-04T12:00:00.000Z", description: "x" })).toBeNull();
  });

  it("zmiana albo usunięcie googleGuest nie otwiera PATCH ani DELETE", () => {
    const imported = pullPass(emptySyncState(), [invite()], ctx());
    const guestLink = imported.state.links[0]!;
    const cleared = { ...imported.state.items[0]!, googleGuest: null, deletedAt: "2026-12-03T16:00:00.000Z" };
    const flipped = { ...imported.state.items[0]!, googleGuest: false, title: "Obce" };
    expect(planPush(flipped, lookup({ link: guestLink }))).toEqual({ type: "skip", reason: "guest-readonly" });
    expect(planPush(cleared, lookup({ link: guestLink }))).toEqual({ type: "skip", reason: "guest-hidden" });
    expect(planPush(cleared, lookup({ link: guestLink })).type).not.toBe("delete");
  });

  it("pełny odczyt uzupełnia istniejący link, a googleGuest nie nadaje własności", () => {
    const own = item({
      googleOrigin: "google",
      googleGuest: false,
      googleCalendarEventId: "g-own",
      title: "Moje",
      start: "2026-06-15T10:00:00.000Z",
      end: "2026-06-15T11:00:00.000Z",
    });
    const guest = item({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      googleOrigin: "google",
      googleGuest: true,
      googleCalendarEventId: "g-guest",
      title: "Cudze",
    });
    const dodo = item({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      googleOrigin: "dodo",
      googleGuest: null,
      googleCalendarEventId: dodoGoogleEventId("cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
      title: "Z DoDo",
    });
    const state = {
      items: [own, guest, dodo],
      links: [
        link({ itemId: own.id, externalId: "g-own", origin: "google", ownershipKind: null, googleAccountId: null, organizerSelf: null }),
        link({ itemId: guest.id, externalId: "g-guest", origin: "google", ownershipKind: null, googleAccountId: null, organizerSelf: null }),
        link({ itemId: dodo.id, externalId: dodo.googleCalendarEventId!, origin: "dodo", ownershipKind: null, googleAccountId: null, organizerSelf: null }),
      ],
    };
    const pass = pullPass(state, [
      event({ id: "g-own", summary: "Moje", organizerSelf: true }),
      event({ id: "g-guest", summary: "Cudze", organizerSelf: false }),
      event({
        id: dodo.googleCalendarEventId!,
        summary: "Z DoDo",
        organizerSelf: true,
        private: { dodoOrigin: "dodo", dodoItemId: dodo.id },
      }),
    ], ctx());
    const byExternal = new Map(pass.state.links.map((row) => [row.externalId, row]));
    expect(byExternal.get("g-own")?.ownershipKind).toBe("owner");
    expect(byExternal.get("g-guest")?.ownershipKind).toBe("guest");
    expect(byExternal.get(dodo.googleCalendarEventId!)?.ownershipKind).toBe("dodo-origin");
    expect(byExternal.get("g-own")?.googleAccountId).toBe("acct-1");
    expect(planPush(
      { ...own, googleGuest: false, deletedAt: "2026-06-15T12:00:00.000Z" },
      lookup({ link: { ...byExternal.get("g-own")!, ownershipKind: null } }),
    )).toEqual({ type: "skip", reason: "ownership-unknown" });
  });

  it("brak serwerowych metadanych własności jest fail closed", () => {
    const row = item({
      googleOrigin: "google",
      googleGuest: false,
      googleCalendarEventId: EXTERNAL_ID,
      deletedAt: "2026-12-03T16:00:00.000Z",
    });
    const unknown = link({
      origin: "google",
      externalId: EXTERNAL_ID,
      ownershipKind: null,
      organizerSelf: null,
    });
    const effect = planPush(row, lookup({ link: unknown }));
    expect(effect).toEqual({ type: "skip", reason: "ownership-unknown" });
    expect(effect.type).not.toBe("delete");
    expect(outboundNeeded(row, unknown)).toBe(false);
  });

  it("ukrycie zapisuje ignore przed tombstone, a błąd ignore zostawia wydarzenie widoczne", () => {
    const imported = pullPass(emptySyncState(), [invite()], ctx());
    const id = imported.state.items[0]!.id;
    const failed = commitHideGuestEvent(imported.state, id, "2026-12-03T14:30:00.000Z", {
      ignoreWriteFails: true,
    });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toBe("ignore_write_failed");
    expect(failed.state.items[0]?.deletedAt).toBeNull();
    expect(failed.state.ignores ?? []).toHaveLength(0);
    expect(failed.queued).toBe(false);
    expect(failed.googleMutation).toBeNull();

    const hidden = commitHideGuestEvent(imported.state, id, "2026-12-03T14:30:00.000Z");
    expect(hidden.ok).toBe(true);
    expect(hidden.state.items[0]?.deletedAt).toBe("2026-12-03T14:30:00.000Z");
    expect(hidden.state.ignores).toEqual([
      { googleAccountId: "acct-1", calendarId: "primary", externalId: EXTERNAL_ID },
    ]);
    expect(hidden.queued).toBe(false);
    const again = commitHideGuestEvent(hidden.state, id, "2026-12-03T15:00:00.000Z");
    expect(again.ok).toBe(true);
    expect(again.idempotent).toBe(true);
    expect(again.state.ignores).toHaveLength(1);
    expect(again.state.items[0]?.deletedAt).toBe(hidden.state.items[0]?.deletedAt);

    const push = planPush(hidden.state.items[0]!, lookup({ link: hidden.state.links[0] }));
    expect(push).toEqual({ type: "skip", reason: "guest-hidden" });

    const replay = pullPass(hidden.state, [invite()], ctx());
    expect(replay.created).toBe(0);
    const afterCursorReset = pullPass(
      { items: [], links: [], ignores: hidden.state.ignores },
      [invite()],
      ctx(),
    );
    expect(afterCursorReset.created).toBe(0);
    expect(afterCursorReset.state.items).toHaveLength(0);

    const otherAccount = pullPass(
      { items: [], links: [], ignores: hidden.state.ignores },
      [invite()],
      { ...ctx(), googleAccountId: "acct-2" },
    );
    expect(otherAccount.created).toBe(1);
  });
});
