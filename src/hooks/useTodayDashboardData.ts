import { useMemo } from "react";
import { addDays, addMonths, startOfDay } from "date-fns";
import { useStore } from "@/state/store";
import type { Item } from "@/types";
import { findArchiveGroup, itemMatchesGroupFilter } from "@/lib/groups";
import { withNormalizedAllDay, itemCoversCalendarDay } from "@/lib/allDay";
import {
  expandItemsForRange,
  itemsForUpcomingEventsList,
  seriesKey,
} from "@/lib/recurrence";
import { itemSupportsTodoDone } from "@/lib/items";

/** Łączna liczba wydarzeń w sekcjach „dzisiaj” + „nadchodzące”. */
export const EVENTS_DISPLAY_TARGET = 7;
/** Szerszy limit na mobile (przycisk Rozwiń). */
export const EVENTS_DISPLAY_EXPANDED = 24;

function sortEventsByStart(a: Item, b: Item): number {
  if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
  return new Date(a.start).getTime() - new Date(b.start).getTime();
}

export function useTodayDashboardData(opts?: { eventsTarget?: number }) {
  const eventsTarget = opts?.eventsTarget ?? EVENTS_DISPLAY_TARGET;
  const itemsMap = useStore((s) => s.items);
  const groupsArr = useStore((s) => s.groups);
  const tagsMap = useStore((s) => s.tags);
  const myTagIdsByItem = useStore((s) => s.myTagIdsByItem);
  const activeGroupFilter = useStore((s) => s.activeGroupFilter);

  const groups = useMemo(() => {
    const m: Record<string, { name: string; color: string }> = {};
    for (const g of groupsArr) m[g.id] = g;
    return m;
  }, [groupsArr]);

  const inArchiveView =
    activeGroupFilter != null &&
    activeGroupFilter === (findArchiveGroup(groupsArr)?.id ?? null);

  const today = startOfDay(new Date());
  const todayEnd = addDays(today, 1);

  const calendarBase = useMemo(
    () =>
      Object.values(itemsMap)
        .filter(
          (it) =>
            itemMatchesGroupFilter(it, activeGroupFilter, "dashboard") &&
            it.hasDueDate &&
            it.showInCalendar &&
            !it.googleCancelled &&
            (inArchiveView || !(itemSupportsTodoDone(it) && it.done)),
        )
        .map(withNormalizedAllDay),
    [itemsMap, activeGroupFilter, inArchiveView],
  );

  const todayEvents = useMemo(
    () =>
      expandItemsForRange(calendarBase, today, todayEnd)
        .filter((it) => itemCoversCalendarDay(it, today))
        .sort(sortEventsByStart),
    [calendarBase, today, todayEnd],
  );

  const upcomingEvents = useMemo(() => {
    if (todayEvents.length >= eventsTarget) return [];
    const need = eventsTarget - todayEvents.length;
    const tomorrow = addDays(today, 1);
    const horizon = addMonths(today, 6);
    const todaySeries = new Set(todayEvents.map((e) => seriesKey(e)));
    return itemsForUpcomingEventsList(calendarBase, tomorrow, horizon)
      .filter((it) => !todaySeries.has(seriesKey(it)))
      .filter((it) => !itemCoversCalendarDay(it, today))
      .filter((it) => new Date(it.end).getTime() > todayEnd.getTime())
      .slice(0, need);
  }, [calendarBase, today, todayEnd, todayEvents, eventsTarget]);

  const tasks = useMemo(
    () =>
      Object.values(itemsMap)
        .filter((it) => it.showInTodo && itemMatchesGroupFilter(it, activeGroupFilter, "dashboard"))
        .filter((it) => inArchiveView || !it.done)
        .sort((a, b) => {
          if (inArchiveView) {
            return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
          }
          const ap = a.pinnedAt ? 1 : 0;
          const bp = b.pinnedAt ? 1 : 0;
          if (ap !== bp) return bp - ap;
          if (a.pinnedAt && b.pinnedAt) return b.pinnedAt.localeCompare(a.pinnedAt);
          if (!a.hasDueDate && !b.hasDueDate) return 0;
          if (!a.hasDueDate) return 1;
          if (!b.hasDueDate) return -1;
          return new Date(a.end).getTime() - new Date(b.end).getTime();
        }),
    [itemsMap, activeGroupFilter, inArchiveView],
  );

  /** Przypięte wydarzenia kalendarza (mogą być poza oknem „najbliższych”). */
  const pinnedEvents = useMemo(
    () =>
      Object.values(itemsMap)
        .filter(
          (it) =>
            Boolean(it.pinnedAt) &&
            it.hasDueDate &&
            it.showInCalendar &&
            itemMatchesGroupFilter(it, activeGroupFilter, "dashboard") &&
            (inArchiveView || !(itemSupportsTodoDone(it) && it.done)),
        )
        .map(withNormalizedAllDay)
        .sort(sortEventsByStart),
    [itemsMap, activeGroupFilter, inArchiveView],
  );

  return {
    groups,
    itemsMap,
    tagsMap,
    myTagIdsByItem,
    todayEvents,
    upcomingEvents,
    pinnedEvents,
    tasks,
    inArchiveView,
  };
}
