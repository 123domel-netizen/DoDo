import { describe, expect, it } from "vitest";
import type { Item } from "@/types";
import {
  expandItemOccurrences,
  itemsForUpcomingEventsList,
  seriesKey,
} from "@/lib/recurrence";

function makeItem(partial: Partial<Item>): Item {
  return {
    id: "it1",
    type: "event",
    title: "Cykl",
    description: "",
    start: "2026-07-01T10:00:00.000Z",
    end: "2026-07-01T11:00:00.000Z",
    allDay: false,
    groupId: null,
    showInCalendar: true,
    showInTodo: false,
    done: false,
    hasDueDate: true,
    checklist: [],
    participants: [],
    attachments: [],
    reminders: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...partial,
  };
}

const from = new Date("2026-07-10T00:00:00.000Z");
const to = new Date("2026-07-13T00:00:00.000Z");

describe("expandItemOccurrences", () => {
  it("rozwija dzienny cykl w zakresie", () => {
    const item = makeItem({ recurrence: { frequency: "daily", interval: 1 } });
    const occ = expandItemOccurrences(item, from, to, "calendar");
    expect(occ).toHaveLength(3); // 10, 11, 12 lipca
    expect(occ[0].id).toContain("__");
    expect(occ.every((o) => o.end > o.start)).toBe(true);
  });

  it('scope "calendar" filtruje wg showInCalendar', () => {
    const hidden = makeItem({
      showInCalendar: false,
      recurrence: { frequency: "daily", interval: 1 },
    });
    expect(expandItemOccurrences(hidden, from, to, "calendar")).toHaveLength(0);
  });

  it('scope "any" ignoruje widoczność (przypomnienia działają zawsze)', () => {
    const hidden = makeItem({
      showInCalendar: false,
      showInTodo: false,
      recurrence: { frequency: "daily", interval: 1 },
    });
    expect(expandItemOccurrences(hidden, from, to, "any")).toHaveLength(3);
  });

  it("wyjątek cancelled usuwa wystąpienie", () => {
    const item = makeItem({
      recurrence: { frequency: "daily", interval: 1 },
      googleRecurrenceExceptions: [
        { originalStart: "2026-07-11T10:00:00.000Z", status: "cancelled" },
      ],
    });
    const occ = expandItemOccurrences(item, from, to, "calendar");
    expect(occ).toHaveLength(2);
  });

  it("bez recurrence zwraca sam item", () => {
    const item = makeItem({});
    const occ = expandItemOccurrences(item, from, to, "calendar");
    expect(occ).toHaveLength(1);
    expect(occ[0].id).toBe("it1");
  });
});

describe("seriesKey", () => {
  it("dla expanded occurrence używa baseItemId", () => {
    const item = makeItem({
      id: "it1__1720000000000",
      recurrence: { frequency: "monthly", interval: 1 },
    });
    expect(seriesKey(item)).toBe("it1");
  });
});

describe("itemsForUpcomingEventsList", () => {
  const listFrom = new Date("2026-03-01T00:00:00.000Z");
  const listTo = new Date("2026-09-01T00:00:00.000Z");

  it("miesięczny cykl → jedno najbliższe wystąpienie", () => {
    const item = makeItem({
      id: "faktury",
      title: "FAKTURY CYKLICZNE",
      start: "2025-12-05T16:00:00.000Z",
      end: "2025-12-05T18:30:00.000Z",
      recurrence: { frequency: "monthly", interval: 1 },
    });
    const list = itemsForUpcomingEventsList([item], listFrom, listTo);
    expect(list).toHaveLength(1);
    expect(list[0].title).toBe("FAKTURY CYKLICZNE");
    expect(list[0].start.startsWith("2026-03-05")).toBe(true);
  });

  it("dwa różne cykle → dwa wiersze", () => {
    const a = makeItem({
      id: "a",
      title: "A",
      start: "2026-01-10T10:00:00.000Z",
      end: "2026-01-10T11:00:00.000Z",
      recurrence: { frequency: "monthly", interval: 1 },
    });
    const b = makeItem({
      id: "b",
      title: "B",
      start: "2026-01-15T10:00:00.000Z",
      end: "2026-01-15T11:00:00.000Z",
      recurrence: { frequency: "weekly", interval: 1, byWeekday: [3] },
    });
    const list = itemsForUpcomingEventsList([a, b], listFrom, listTo);
    expect(list).toHaveLength(2);
    expect(new Set(list.map((i) => i.title))).toEqual(new Set(["A", "B"]));
  });

  it("zaproszenie z wiodącym _ zostaje na liście, a prawdziwe wystąpienie cyklu nie", () => {
    const invite = makeItem({
      id: "invite",
      title: "Fundacja",
      start: "2026-04-02T12:00:00.000Z",
      end: "2026-04-02T13:00:00.000Z",
      googleCalendarEventId: "_60q30c1g60o30e1i88s34h9g64o30c1g",
      syncSource: "google",
    });
    const instance = makeItem({
      id: "instance",
      title: "Wystąpienie",
      start: "2026-04-03T12:00:00.000Z",
      end: "2026-04-03T13:00:00.000Z",
      googleCalendarEventId: "series_20260403T120000Z",
    });
    const list = itemsForUpcomingEventsList([invite, instance], listFrom, listTo);
    expect(list.map((row) => row.id)).toEqual(["invite"]);
  });

  it("jednorazowe wydarzenia bez zmian", () => {
    const once = makeItem({
      id: "once",
      title: "Spotkanie",
      start: "2026-04-02T09:00:00.000Z",
      end: "2026-04-02T10:00:00.000Z",
    });
    const list = itemsForUpcomingEventsList([once], listFrom, listTo);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe("once");
  });
});
