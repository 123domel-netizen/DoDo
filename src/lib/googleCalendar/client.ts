import { baseItemId } from "@/lib/itemId";
import { supabase } from "@/lib/supabase";
import type { Item } from "@/types";
import {
  shouldQueueAfterLocalEdit,
  type SyncItem,
} from "../../../supabase/functions/_shared/googleSyncRules";

const PUSH_DELAY_MS = 8000;
const timers = new Map<string, number>();

export interface GoogleSyncStatus {
  connected: boolean;
  email: string | null;
  connectedAt: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  cronEnabled: boolean;
  verifyPassed: boolean;
  createdItems: number;
  createdEvents: number;
  updated: number;
  skipped: number;
  stop: string | null;
}

export interface GoogleSyncReport {
  ok: boolean;
  createdItems: number;
  createdEvents: number;
  updated: number;
  skipped: number;
  hardStop: string | null;
  stop: string | null;
  cronEnabled: boolean;
  preview: boolean;
}

function queueShape(item: Item): Pick<
  SyncItem,
  | "id"
  | "type"
  | "shareRole"
  | "recurrenceHold"
  | "updatedAt"
  | "googlePulledAt"
  | "deletedAt"
  | "googleGuest"
  | "googleOrigin"
> {
  return {
    id: baseItemId(item.id),
    type: item.type,
    shareRole: item.shareRole === "participant" ? "participant" : "owner",
    recurrenceHold: item.recurrenceHold === "next-only" ? "next-only" : null,
    updatedAt: item.updatedAt,
    googlePulledAt: item.googlePulledAt ?? null,
    deletedAt: item.deletedAt ?? null,
    googleGuest: item.googleGuest === true ? true : item.googleGuest === false ? false : null,
    googleOrigin: item.googleOrigin === "dodo" || item.googleOrigin === "google" ? item.googleOrigin : null,
  };
}

async function callSync<T>(body: Record<string, unknown>): Promise<T> {
  if (!supabase) throw new Error("Brak połączenia z chmurą");
  const { data, error } = await supabase.functions.invoke("google-sync", { body });
  if (error) throw new Error(error.message);
  return data as T;
}

export function googleStatus(): Promise<GoogleSyncStatus> {
  return callSync({ action: "status" });
}

export function previewGoogleSync(): Promise<GoogleSyncReport> {
  return callSync({ action: "preview" });
}

export function executeGoogleSync(): Promise<GoogleSyncReport> {
  return callSync({ action: "execute" });
}

export function disconnectGoogle(): Promise<{ ok: boolean }> {
  return callSync({ action: "disconnect" });
}

export async function startGoogleConnect(): Promise<void> {
  if (!supabase) throw new Error("Brak połączenia z chmurą");
  const { data, error } = await supabase.functions.invoke("google-oauth", {
    body: { action: "start" },
  });
  if (error) throw new Error(error.message);
  const url = (data as { url?: string } | null)?.url;
  if (!url) throw new Error("Brak adresu logowania Google");
  window.location.assign(url);
}

export function pushGoogleItems(itemIds: string[]): Promise<GoogleSyncReport> {
  return callSync({ action: "push", itemIds });
}

/** Serwer zapisuje ignore i tombstone. Lokalny widok zmienia się dopiero po sukcesie. */
export async function hideGuestEvent(itemId: string): Promise<void> {
  const data = await callSync<{ ok?: boolean; error?: string }>({
    action: "hide-guest-event",
    itemId,
  });
  if (!data?.ok) throw new Error(data?.error || "Nie udało się ukryć wydarzenia");
}

/** Tylko z lokalnej edycji. Zdalny snapshot nie woła tej funkcji. */
export function scheduleGooglePush(item: Item): void {
  if (typeof window === "undefined" || !supabase) return;
  const id = baseItemId(item.id);
  if (!shouldQueueAfterLocalEdit(queueShape({ ...item, id }))) return;
  const pending = timers.get(id);
  if (pending) window.clearTimeout(pending);
  timers.set(
    id,
    window.setTimeout(() => {
      timers.delete(id);
      void import("@/state/store").then(({ useStore }) => {
        const latest = useStore.getState().items[id];
        if (latest && !shouldQueueAfterLocalEdit(queueShape(latest))) return;
        return pushGoogleItems([id]);
      }).catch(() => {
        /* błąd zostaje w last_sync_error, widoczny w ustawieniach */
      });
    }, PUSH_DELAY_MS),
  );
}
