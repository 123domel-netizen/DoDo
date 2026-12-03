import type { Group, Item } from "@/types";
import { isSharedItem, SHARE_CALENDAR_COLOR, SHARE_CALENDAR_OPACITY } from "@/lib/share";

/** Wydarzenie wczytane z Google, nie utworzone w DoDo. */
export function isGoogleOriginItem(item: Pick<Item, "googleOrigin" | "syncSource">): boolean {
  if (item.googleOrigin === "dodo") return false;
  return item.googleOrigin === "google" || item.syncSource === "google";
}

export function itemVisual(item: Item, groups: Record<string, Group>) {
  if (isSharedItem(item)) {
    return { color: SHARE_CALENDAR_COLOR, opacity: SHARE_CALENDAR_OPACITY, shared: true };
  }
  const g = item.groupId ? groups[item.groupId] : undefined;
  const fromGoogle = isGoogleOriginItem(item);
  return {
    color: g?.color ?? "#0b6e99",
    opacity: item.done ? 0.5 : fromGoogle ? 0.72 : 1,
    shared: false,
  };
}
