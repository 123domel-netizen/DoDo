import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { canonicalToItem, canonicalToSupabaseRow, normalizeToCanonical } from "@/lib/syncv3/canonical";
import { getActiveOperationsForEntity, openSyncV3Db } from "@/lib/syncv3/db";
import { applyRemoteEntities } from "@/lib/syncv3/remoteApply";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("pola Google w sync v3", () => {
  it("przechodzą przez normalize i wracają w payloadzie", () => {
    const canonical = normalizeToCanonical({
      id: ID,
      type: "event",
      title: "Seria",
      description: "opis",
      start: "2026-06-15T10:00:00.000Z",
      end: "2026-06-15T11:00:00.000Z",
      allDay: false,
      showInCalendar: true,
      showInTodo: false,
      hasDueDate: true,
      googleOrigin: "google",
      googleCalendarEventId: "g-1",
      googleIcalUid: "uid-1",
      googleRecurrence: ["RRULE:FREQ=MONTHLY;INTERVAL=1"],
      googleRecurringSeriesId: "g-1",
      googleRecurrenceExceptions: [
        { originalStart: "2026-07-15T10:00:00.000Z", status: "cancelled" },
      ],
      googleCancelled: false,
      googlePulledAt: "2026-06-15T12:00:00.000Z",
      recurrenceHold: "next-only",
      updatedAt: "2026-06-15T12:00:00.000Z",
      createdAt: "2026-06-01T00:00:00.000Z",
    });
    const row = canonicalToSupabaseRow(canonical, USER);
    const payload = row.payload as Record<string, unknown>;
    expect(payload.googleOrigin).toBe("google");
    expect(payload.googleCalendarEventId).toBe("g-1");
    expect(payload.googleIcalUid).toBe("uid-1");
    expect(payload.googleRecurrence).toEqual(["RRULE:FREQ=MONTHLY;INTERVAL=1"]);
    expect(payload.googleRecurringSeriesId).toBe("g-1");
    expect(payload.googleRecurrenceExceptions).toEqual([
      { originalStart: "2026-07-15T10:00:00.000Z", status: "cancelled" },
    ]);
    expect(payload.googleCancelled).toBe(false);
    expect(payload.googlePulledAt).toBe("2026-06-15T12:00:00.000Z");
    expect(payload.recurrenceHold).toBe("next-only");
    expect(payload.syncSource).toBe("google");

    const back = canonicalToItem(canonical);
    expect(back.googleOrigin).toBe("google");
    expect(back.syncSource).toBe("google");
    expect(back.googleRecurrence).toEqual(["RRULE:FREQ=MONTHLY;INTERVAL=1"]);
    expect(back.recurrenceHold).toBe("next-only");
  });

  it("wydarzenie utworzone w DoDo nie dostaje syncSource google", () => {
    const canonical = normalizeToCanonical({
      id: ID,
      type: "event",
      title: "Nasze",
      start: "2026-06-15T10:00:00.000Z",
      end: "2026-06-15T11:00:00.000Z",
      googleOrigin: "dodo",
      googleCalendarEventId: "dodox",
      updatedAt: "2026-06-15T12:00:00.000Z",
    });
    const payload = canonicalToSupabaseRow(canonical, USER).payload as Record<string, unknown>;
    expect(payload.googleOrigin).toBe("dodo");
    expect(payload.syncSource).toBeNull();
    expect(canonicalToItem(canonical).syncSource).toBeUndefined();
  });

  it("zastosowanie zdalnej pozycji nie tworzy operacji zapisu", async () => {
    const canonical = normalizeToCanonical({
      id: ID,
      type: "event",
      title: "Z Google",
      start: "2026-06-15T10:00:00.000Z",
      end: "2026-06-15T11:00:00.000Z",
      googleOrigin: "google",
      googleCalendarEventId: "g-1",
      updatedAt: "2026-06-15T12:00:00.000Z",
    });
    const db = await openSyncV3Db(USER);
    const result = await applyRemoteEntities({
      userId: USER,
      db,
      remotes: [
        {
          entityType: "item",
          entityId: ID,
          snapshot: { ...canonical },
          updatedAt: canonical.updatedAt,
        },
      ],
    });
    expect(result.protectedPendingIds).toEqual([]);
    expect(result.items[ID]?.googleOrigin).toBe("google");
    expect(result.items[ID]?.googleCalendarEventId).toBe("g-1");
    expect(await getActiveOperationsForEntity(db, USER, "item", ID)).toEqual([]);
    db.close();
  });
});
