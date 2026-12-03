import { decryptSecret, encryptSecret, redactSecrets } from "./googleCrypto.ts";
import { classifyStoredSecret } from "./googleToken.ts";
import {
  fillNextInstances,
  getEvent,
  GoogleHttpError,
  listCalendarEvents,
  mutateEvent,
  refreshAccessToken,
  searchByDodoItemId,
  setupWatch,
} from "./googleApi.ts";
import {
  blockUntrustedGoogleWrite,
  buildBody,
  dodoGoogleEventId,
  gateAutomaticRun,
  importWindow,
  outboundNeeded,
  planAfterRruleRejected,
  planPush,
  PRIMARY_CALENDAR_ID,
  pullPass,
  verificationFailed,
  webhookAuthorized,
  RUN_NEW_BUDGET,
  type GEvent,
  type GoogleEventIgnore,
  type OwnershipKind,
  type PushLookup,
  type SyncItem,
  type SyncLink,
  type SyncState,
} from "./googleSyncRules.ts";

// SupabaseClient bez wygenerowanego schematu — tabele Google są poza typami klienta.
// deno-lint-ignore no-explicit-any
type Db = any;

type ItemRow = {
  id: string;
  type: string;
  title: string | null;
  description: string | null;
  start_at: string;
  end_at: string;
  all_day: boolean | null;
  show_in_calendar: boolean | null;
  payload: Record<string, unknown> | null;
  deleted_at: string | null;
  updated_at: string;
};

type StateRow = {
  calendar_sync_token: string | null;
  page_token: string | null;
  full_sync_time_min: string | null;
  full_sync_time_max: string | null;
  cron_enabled: boolean | null;
  initial_import_done: boolean | null;
  verify_passed: boolean | null;
  watch_channel_id: string | null;
  watch_resource_id: string | null;
  last_sync_at: string | null;
  last_sync_error: string | null;
  last_run_created_items: number | null;
  last_run_created_events: number | null;
  last_run_updated: number | null;
  last_run_skipped: number | null;
  last_run_stop: string | null;
};

export interface SyncReport {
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

function rowToItem(row: ItemRow): SyncItem {
  const payload = row.payload ?? {};
  const origin = payload.googleOrigin === "dodo" || payload.googleOrigin === "google"
    ? payload.googleOrigin
    : payload.syncSource === "google"
    ? "google"
    : null;
  return {
    id: row.id,
    type: row.type === "task" ? "task" : "event",
    title: row.title ?? "",
    description: row.description ?? "",
    start: row.start_at,
    end: row.end_at,
    allDay: Boolean(row.all_day),
    deletedAt: row.deleted_at,
    shareRole: "owner",
    showInCalendar: row.show_in_calendar !== false,
    nativeRecurrence: (payload.recurrence as SyncItem["nativeRecurrence"]) ?? null,
    recurrenceLines: (payload.googleRecurrence as string[] | null) ?? null,
    googleOrigin: origin,
    googleCalendarEventId: (payload.googleCalendarEventId as string | null) ?? null,
    googleIcalUid: (payload.googleIcalUid as string | null) ?? null,
    googleCancelled: Boolean(payload.googleCancelled),
    googlePulledAt: (payload.googlePulledAt as string | null) ?? null,
    googleGuest: payload.googleGuest === true ? true : payload.googleGuest === false ? false : null,
    recurrenceHold: payload.recurrenceHold === "next-only" ? "next-only" : null,
    updatedAt: row.updated_at,
    exceptions: (payload.googleRecurrenceExceptions as SyncItem["exceptions"]) ?? [],
  };
}

function ownershipKind(value: unknown): OwnershipKind | null {
  if (value === "owner" || value === "guest" || value === "dodo-origin") return value;
  return null;
}

function linkFromRow(row: Record<string, unknown>): SyncLink {
  return {
    itemId: String(row.item_id),
    externalId: String(row.external_id),
    icalUid: (row.ical_uid as string | null) ?? null,
    etag: (row.etag as string | null) ?? null,
    origin: row.origin === "google" ? "google" : "dodo",
    lastPushedAt: (row.last_pushed_at as string | null) ?? null,
    lastPulledAt: (row.last_pulled_at as string | null) ?? null,
    googleAccountId: (row.google_account_id as string | null) ?? null,
    calendarId: (row.external_calendar_id as string | null) || PRIMARY_CALENDAR_ID,
    ownershipKind: ownershipKind(row.ownership_kind),
    organizerSelf: typeof row.organizer_self === "boolean" ? row.organizer_self : null,
    attendeeResponseStatus: (row.attendee_response_status as string | null) ?? null,
    hiddenAt: (row.hidden_at as string | null) ?? null,
  };
}

async function loadBundle(admin: Db, userId: string): Promise<{
  state: SyncState;
  payloads: Map<string, Record<string, unknown>>;
  shows: Map<string, boolean>;
  sync: StateRow | null;
  accountId: string | null;
}> {
  const { data: items } = await admin
    .from("items")
    .select("id,type,title,description,start_at,end_at,all_day,show_in_calendar,payload,deleted_at,updated_at")
    .eq("user_id", userId)
    .limit(2000);
  const { data: links } = await admin
    .from("item_external_links")
    .select("*")
    .eq("user_id", userId)
    .eq("provider", "google_calendar");
  const { data: sync } = await admin
    .from("google_sync_state")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  const { data: account } = await admin
    .from("google_accounts")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  const accountId = (account?.id as string | undefined) ?? null;
  const ignoreQuery = accountId
    ? await admin
      .from("google_event_ignores")
      .select("google_account_id, calendar_id, external_id")
      .eq("google_account_id", accountId)
    : { data: [], error: null };
  if (ignoreQuery.error) throw new Error(ignoreQuery.error.message);
  const ignores: GoogleEventIgnore[] = ((ignoreQuery.data ?? []) as Record<string, unknown>[]).map((row) => ({
    googleAccountId: String(row.google_account_id),
    calendarId: String(row.calendar_id),
    externalId: String(row.external_id),
  }));
  const payloads = new Map<string, Record<string, unknown>>();
  const shows = new Map<string, boolean>();
  const syncItems: SyncItem[] = [];
  for (const row of (items ?? []) as ItemRow[]) {
    payloads.set(row.id, row.payload ?? {});
    shows.set(row.id, row.show_in_calendar !== false);
    syncItems.push(rowToItem(row));
  }
  return {
    state: {
      items: syncItems,
      links: ((links ?? []) as Record<string, unknown>[]).map(linkFromRow),
      ignores,
    },
    payloads,
    shows,
    sync: (sync as StateRow | null) ?? null,
    accountId,
  };
}

/** Kasuje konto i stan kanału. Mapowania, ustawienia i wydarzenia zostają. */
async function invalidateGoogleConnection(admin: Db, userId: string): Promise<void> {
  await admin.from("google_accounts").delete().eq("user_id", userId);
  await admin.from("google_oauth_states").delete().eq("user_id", userId);
  await admin.from("google_sync_state").delete().eq("user_id", userId);
  await admin.from("google_sync_queue").delete().eq("user_id", userId);
}

async function openStoredSecret(packed: string): Promise<string> {
  if (classifyStoredSecret(packed) !== "current") {
    throw new Error("reconnect_required");
  }
  try {
    return await decryptSecret(packed);
  } catch {
    throw new Error("reconnect_required");
  }
}

async function accessToken(admin: Db, userId: string): Promise<string> {
  const { data, error } = await admin
    .from("google_accounts")
    .select("refresh_token_encrypted, access_token, access_token_expires_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data) throw new Error("not_connected");
  if (classifyStoredSecret(data.refresh_token_encrypted as string) !== "current") {
    await invalidateGoogleConnection(admin, userId);
    throw new Error("reconnect_required");
  }
  try {
    const expiresAt = data.access_token_expires_at
      ? new Date(data.access_token_expires_at as string).getTime()
      : 0;
    if (
      data.access_token &&
      classifyStoredSecret(data.access_token as string) === "current" &&
      expiresAt > Date.now() + 60_000
    ) {
      return await openStoredSecret(data.access_token as string);
    }
    const refresh = await openStoredSecret(data.refresh_token_encrypted as string);
    const next = await refreshAccessToken(refresh);
    await admin.from("google_accounts").update({
      access_token: await encryptSecret(next.accessToken),
      access_token_expires_at: next.expiresAt,
      updated_at: new Date().toISOString(),
    }).eq("user_id", userId);
    return next.accessToken;
  } catch (error) {
    if (error instanceof Error && error.message === "reconnect_required") {
      await invalidateGoogleConnection(admin, userId);
      throw error;
    }
    throw error;
  }
}

async function acquireLock(admin: Db, userId: string, runId: string): Promise<boolean> {
  const { data, error } = await admin.rpc("google_sync_acquire_lock", {
    p_user: userId,
    p_run: runId,
  });
  if (error) throw new Error(error.message);
  return data === true;
}

async function releaseLock(admin: Db, userId: string, runId: string): Promise<void> {
  await admin
    .from("google_sync_state")
    .update({ sync_lock_until: null, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("sync_lock_run", runId);
}

function signature(item: SyncItem): string {
  return JSON.stringify({
    title: item.title,
    description: item.description,
    start: item.start,
    end: item.end,
    allDay: item.allDay,
    lines: item.recurrenceLines,
    origin: item.googleOrigin,
    eventId: item.googleCalendarEventId,
    ical: item.googleIcalUid,
    cancelled: item.googleCancelled,
    pulled: item.googlePulledAt,
    hold: item.recurrenceHold,
    guest: item.googleGuest,
    exceptions: item.exceptions,
    recurrence: item.nativeRecurrence,
  });
}

async function writeItem(
  admin: Db,
  userId: string,
  item: SyncItem,
  previous: Record<string, unknown> | undefined,
  isNew: boolean,
  previousShow: boolean | undefined,
): Promise<void> {
  const payload = {
    ...(previous ?? {}),
    checklist: previous?.checklist ?? [],
    participants: previous?.participants ?? [],
    attachments: previous?.attachments ?? [],
    reminders: item.googleOrigin === "google" ? [] : (previous?.reminders ?? []),
    hasDueDate: previous?.hasDueDate ?? true,
    recurrence: item.nativeRecurrence,
    googleRecurrence: item.recurrenceLines,
    googleRecurrenceExceptions: item.exceptions,
    googleRecurringSeriesId: item.recurrenceLines?.length ? item.googleCalendarEventId : previous?.googleRecurringSeriesId ?? null,
    googleCalendarEventId: item.googleCalendarEventId,
    googleIcalUid: item.googleIcalUid,
    googleOrigin: item.googleOrigin,
    googleCancelled: item.googleCancelled,
    googlePulledAt: item.googlePulledAt,
    googleGuest: item.googleGuest,
    recurrenceHold: item.recurrenceHold,
    syncSource: item.googleOrigin === "google" ? "google" : null,
  };
  const row = {
    title: item.title,
    description: item.description,
    start_at: item.start,
    end_at: item.end,
    all_day: item.allDay,
    show_in_calendar: item.googleOrigin === "google" ? !item.googleCancelled : (previousShow ?? true),
    payload,
    updated_at: item.updatedAt,
  };
  if (isNew) {
    const { error } = await admin.from("items").insert({
      ...row,
      id: item.id,
      user_id: userId,
      type: "event",
      show_in_todo: false,
      done: false,
      created_at: item.updatedAt,
    });
    if (error) throw new Error(error.message);
    return;
  }
  const { error } = await admin.from("items").update(row).eq("id", item.id).eq("user_id", userId);
  if (error) throw new Error(error.message);
}

async function writeLink(
  admin: Db,
  userId: string,
  link: SyncLink,
  hold: SyncItem["recurrenceHold"],
  accountId: string | null,
): Promise<void> {
  const { error } = await admin.from("item_external_links").upsert({
    user_id: userId,
    item_id: link.itemId,
    provider: "google_calendar",
    external_id: link.externalId,
    external_calendar_id: link.calendarId || PRIMARY_CALENDAR_ID,
    etag: link.etag,
    ical_uid: link.icalUid,
    origin: link.origin,
    recurrence_hold: hold,
    last_pushed_at: link.lastPushedAt,
    last_pulled_at: link.lastPulledAt,
    google_account_id: link.googleAccountId ?? accountId,
    organizer_self: link.organizerSelf,
    ownership_kind: link.ownershipKind,
    attendee_response_status: link.attendeeResponseStatus,
    hidden_at: link.hiddenAt,
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id,item_id,provider" });
  if (error) throw new Error(error.message);
}

function logOwnershipBlock(itemId: string, link: SyncLink | null, item: SyncItem): void {
  const blocked = blockUntrustedGoogleWrite(item, link);
  if (blocked?.reason === "ownership-unknown") {
    console.warn(JSON.stringify({
      googleSync: "ownership-unknown",
      itemId,
      externalId: link?.externalId ?? item.googleCalendarEventId,
    }));
  }
}

async function journal(admin: Db, userId: string, runId: string, kind: "item" | "event", ids: { itemId?: string; externalId?: string }): Promise<void> {
  await admin.from("google_sync_journal").insert({
    user_id: userId,
    run_id: runId,
    kind,
    item_id: ids.itemId ?? null,
    external_id: ids.externalId ?? null,
  });
}

async function rollback(admin: Db, token: string, userId: string, runId: string): Promise<void> {
  const { data } = await admin
    .from("google_sync_journal")
    .select("*")
    .eq("user_id", userId)
    .eq("run_id", runId);
  for (const row of data ?? []) {
    if (row.kind === "event" && row.external_id) {
      await mutateEvent(token, "DELETE", row.external_id).catch(() => {});
    }
    if (row.kind === "item" && row.item_id) {
      await admin.from("item_external_links").delete().eq("user_id", userId).eq("item_id", row.item_id);
      await admin.from("items").delete().eq("user_id", userId).eq("id", row.item_id);
    }
  }
  await admin.from("google_sync_journal").delete().eq("user_id", userId).eq("run_id", runId);
}

async function listForState(token: string, sync: StateRow | null): Promise<{
  events: GEvent[];
  nextPage: string | null;
  nextSync: string | null;
  timeMin: string;
  timeMax: string;
}> {
  const window = importWindow(new Date());
  const timeMin = sync?.full_sync_time_min ?? window.windowStart;
  const timeMax = sync?.full_sync_time_max ?? window.windowEnd;
  let listed = await listCalendarEvents(token, {
    pageToken: sync?.page_token,
    syncToken: sync?.page_token ? null : sync?.calendar_sync_token,
    timeMin,
    timeMax,
  });
  if (listed.reset) {
    listed = await listCalendarEvents(token, { timeMin: window.windowStart, timeMax: window.windowEnd });
    return {
      events: listed.events,
      nextPage: listed.nextPage,
      nextSync: listed.nextSync,
      timeMin: window.windowStart,
      timeMax: window.windowEnd,
    };
  }
  return { events: listed.events, nextPage: listed.nextPage, nextSync: listed.nextSync, timeMin, timeMax };
}

function countPosts(state: SyncState): number {
  const links = new Map(state.links.map((l) => [l.itemId, l]));
  let n = 0;
  for (const item of state.items) {
    const effect = planPush(item, {
      link: links.get(item.id) ?? null,
      byDodoItemId: null,
      byDeterministicId: null,
      notFoundOnPatch: false,
      conflictOnPost: false,
    });
    if (effect.type === "post") n += 1;
  }
  return n;
}

async function lookupFor(token: string, item: SyncItem, link: SyncLink | null): Promise<PushLookup> {
  const deterministicId = dodoGoogleEventId(item.id);
  const byItem = await searchByDodoItemId(token, item.id);
  const byId = await getEvent(token, link?.externalId && link.externalId !== deterministicId ? link.externalId : deterministicId);
  const found = (ev: GEvent | null) =>
    ev ? { id: ev.id, status: ev.status ?? "confirmed", etag: ev.etag ?? null } : null;
  return {
    link,
    byDodoItemId: found(byItem),
    byDeterministicId: found(byId && byId.id === deterministicId ? byId : await getEvent(token, deterministicId)),
    notFoundOnPatch: false,
    conflictOnPost: false,
    existingPrivate: byItem?.private ?? byId?.private ?? null,
  };
}

async function applyPush(token: string, item: SyncItem, lookup: PushLookup): Promise<
  | { type: "skip" | "hard-stop" | "abort-item"; reason: string }
  | { type: "delete"; externalId: string }
  | { type: "write"; externalId: string; etag: string | null; created: boolean; link: SyncLink }
> {
  let effect = planPush(item, lookup, { recurrenceChanged: false });
  if (effect.type === "skip" || effect.type === "hard-stop" || effect.type === "abort-item") {
    return effect.type === "abort-item"
      ? { type: "abort-item", reason: effect.reason }
      : { type: effect.type, reason: effect.reason };
  }
  if (effect.type === "delete") {
    const res = await mutateEvent(token, "DELETE", effect.externalId);
    if (res.status === 404) return { type: "skip", reason: "already-gone" };
    return { type: "delete", externalId: effect.externalId };
  }
  const send = async (method: "POST" | "PATCH", id: string | null, body: unknown) => {
    try {
      return await mutateEvent(token, method, id, body);
    } catch (error) {
      if (error instanceof GoogleHttpError && error.message === "rrule-rejected") {
        return { id: id ?? "", etag: null, status: 400, rrule: true as const };
      }
      throw error;
    }
  };
  if (effect.type === "post") {
    const res = await send("POST", null, effect.body);
    if ("rrule" in res) return { type: "abort-item", reason: planAfterRruleRejected().reason };
    if (res.status === 409) {
      effect = planPush(item, { ...lookup, conflictOnPost: true, byDeterministicId: { id: effect.eventId, status: "confirmed", etag: null } });
      if (effect.type !== "patch") return { type: "hard-stop", reason: "post-conflict" };
      const patched = await send("PATCH", effect.externalId, effect.body);
      if ("rrule" in patched) return { type: "abort-item", reason: "rrule-rejected" };
      return { type: "write", externalId: effect.externalId, etag: patched.etag, created: false, link: effect.link };
    }
    return { type: "write", externalId: res.id || effect.eventId, etag: res.etag, created: true, link: { ...effect.link, externalId: res.id || effect.eventId, etag: res.etag } };
  }
  const res = await send("PATCH", effect.externalId, effect.body);
  if ("rrule" in res) return { type: "abort-item", reason: "rrule-rejected" };
  if (res.status === 404) {
    const again = await lookupFor(token, item, null);
    const retry = planPush(item, { ...again, notFoundOnPatch: true, link: lookup.link });
    if (retry.type === "hard-stop") return { type: "hard-stop", reason: retry.reason };
    if (retry.type !== "post" && retry.type !== "patch") return { type: "skip", reason: "gone" };
    if (retry.type === "post") {
      const posted = await send("POST", null, retry.body);
      if ("rrule" in posted) return { type: "abort-item", reason: "rrule-rejected" };
      if (posted.status === 409) return { type: "hard-stop", reason: "post-while-deterministic-id-exists" };
      return { type: "write", externalId: posted.id || retry.eventId, etag: posted.etag, created: true, link: retry.link };
    }
    const patched = await send("PATCH", retry.externalId, retry.body);
    if ("rrule" in patched) return { type: "abort-item", reason: "rrule-rejected" };
    return { type: "write", externalId: retry.externalId, etag: patched.etag, created: false, link: retry.link };
  }
  return { type: "write", externalId: effect.externalId, etag: res.etag, created: false, link: { ...effect.link, etag: res.etag } };
}

export async function googleStatus(admin: Db, userId: string) {
  const { data: account } = await admin
    .from("google_accounts")
    .select("google_email, connected_at")
    .eq("user_id", userId)
    .maybeSingle();
  const { data: sync } = await admin.from("google_sync_state").select("*").eq("user_id", userId).maybeSingle();
  return {
    connected: Boolean(account),
    email: account?.google_email ?? null,
    connectedAt: account?.connected_at ?? null,
    lastSyncAt: sync?.last_sync_at ?? null,
    lastSyncError: sync?.last_sync_error ?? null,
    cronEnabled: Boolean(sync?.cron_enabled),
    verifyPassed: Boolean(sync?.verify_passed),
    createdItems: sync?.last_run_created_items ?? 0,
    createdEvents: sync?.last_run_created_events ?? 0,
    updated: sync?.last_run_updated ?? 0,
    skipped: sync?.last_run_skipped ?? 0,
    stop: sync?.last_run_stop ?? null,
  };
}

/**
 * Czyści tylko kursor incremental sync.
 * Nie rusza google_accounts, tokenów OAuth ani google_event_ignores.
 * Następny przebieg czyta pełne okno timeMin/timeMax.
 */
export async function resetGoogleSyncCursor(admin: Db, userId: string): Promise<void> {
  const { error } = await admin.from("google_sync_state").update({
    calendar_sync_token: null,
    page_token: null,
    full_sync_time_min: null,
    full_sync_time_max: null,
    updated_at: new Date().toISOString(),
  }).eq("user_id", userId);
  if (error) throw new Error(error.message);
}

export async function disconnectGoogle(admin: Db, userId: string): Promise<void> {
  await admin.from("item_external_links").delete().eq("user_id", userId).eq("provider", "google_calendar");
  await admin.from("google_sync_journal").delete().eq("user_id", userId);
  await admin.from("google_sync_state").delete().eq("user_id", userId);
  await admin.from("google_sync_settings").delete().eq("user_id", userId);
  await admin.from("google_accounts").delete().eq("user_id", userId);
  await admin.from("google_oauth_states").delete().eq("user_id", userId);
}

export async function runGoogleSync(
  admin: Db,
  userId: string,
  mode: "preview" | "execute" | "cron",
): Promise<SyncReport> {
  const runId = crypto.randomUUID();
  const locked = await acquireLock(admin, userId, runId);
  if (!locked) {
    return {
      ok: false,
      createdItems: 0,
      createdEvents: 0,
      updated: 0,
      skipped: 0,
      hardStop: null,
      stop: "sync_busy",
      cronEnabled: false,
      preview: mode === "preview",
    };
  }
  try {
    const token = await accessToken(admin, userId);
    const loaded = await loadBundle(admin, userId);
    if (mode === "cron" && !loaded.sync?.cron_enabled) {
      return emptyReport(true, "cron_off");
    }
    const now = new Date().toISOString();
    const listed = await listForState(token, loaded.sync);
    const events = await fillNextInstances(token, listed.events, now);
    const window = {
      now,
      windowStart: listed.timeMin,
      windowEnd: listed.timeMax,
      googleAccountId: loaded.accountId,
      calendarId: PRIMARY_CALENDAR_ID,
    };
    const pass = pullPass(loaded.state, events, window, { budget: RUN_NEW_BUDGET });
    const posts = countPosts(pass.state);
    if (pass.hardStop) {
      if (mode !== "preview") {
        await remember(admin, userId, loaded.sync, {
          stop: pass.hardStop,
          error: pass.hardStop,
          cron: false,
        });
      }
      return { ...emptyReport(false, pass.hardStop), hardStop: pass.hardStop, preview: mode === "preview" };
    }
    const gate = gateAutomaticRun(
      { newItems: pass.created, newPosts: posts },
      { initial: !loaded.sync?.initial_import_done, manual: mode === "execute" },
    );
    if (mode !== "execute" && gate === "pause") {
      if (mode !== "preview") {
        await remember(admin, userId, loaded.sync, { stop: "pause", error: null, cron: false });
      }
      return { ...emptyReport(false, "pause"), createdItems: pass.created, createdEvents: posts, preview: mode === "preview" };
    }
    if (mode === "preview") {
      return {
        ok: true,
        createdItems: pass.created,
        createdEvents: posts,
        updated: pass.updated,
        skipped: pass.skipped,
        hardStop: null,
        stop: pass.nextIndex != null ? "budget" : null,
        cronEnabled: false,
        preview: true,
      };
    }

    const before = new Map(loaded.state.items.map((it) => [it.id, signature(it)]));
    let createdItems = 0;
    for (const item of pass.state.items) {
      const prev = before.get(item.id);
      const isNew = prev == null && !loaded.payloads.has(item.id);
      if (!isNew && prev === signature(item)) continue;
      await writeItem(admin, userId, item, loaded.payloads.get(item.id), isNew, loaded.shows.get(item.id));
      if (isNew) {
        createdItems += 1;
        await journal(admin, userId, runId, "item", { itemId: item.id, externalId: item.googleCalendarEventId ?? undefined });
      }
    }
    for (const link of pass.state.links) {
      const item = pass.state.items.find((it) => it.id === link.itemId);
      await writeLink(admin, userId, link, item?.recurrenceHold ?? null, loaded.accountId);
    }

    let createdEvents = 0;
    let hard: string | null = null;
    const linksByItem = new Map(pass.state.links.map((l) => [l.itemId, l]));
    for (const item of pass.state.items) {
      if (createdItems + createdEvents >= RUN_NEW_BUDGET) break;
      if (item.deletedAt || item.type !== "event" || item.recurrenceHold === "next-only") continue;
      if (item.googleOrigin === "google" && linksByItem.has(item.id)) {
        const link = linksByItem.get(item.id) ?? null;
        logOwnershipBlock(item.id, link, item);
        if (link?.ownershipKind === "owner") {
          const ev = events.find((e) => e.id === item.googleCalendarEventId);
          if (ev && !ev.private?.dodoItemId) {
            await mutateEvent(token, "PATCH", ev.id, buildBody(item, undefined, "patch", null, ev.private ?? {}));
          }
        }
        continue;
      }
      logOwnershipBlock(item.id, linksByItem.get(item.id) ?? null, item);
      if (!outboundNeeded(item, linksByItem.get(item.id) ?? null)) continue;
      const lookup = await lookupFor(token, item, linksByItem.get(item.id) ?? null);
      const result = await applyPush(token, item, lookup);
      if (result.type === "hard-stop") {
        hard = result.reason;
        break;
      }
      if (result.type === "abort-item") {
        hard = result.reason;
        break;
      }
      if (result.type === "write") {
        const saved = { ...result.link, etag: result.etag, lastPushedAt: now };
        linksByItem.set(item.id, saved);
        await writeLink(admin, userId, saved, item.recurrenceHold, loaded.accountId);
        if (result.created) {
          createdEvents += 1;
          await journal(admin, userId, runId, "event", { externalId: result.externalId, itemId: item.id });
        }
      }
    }

    const verifyState: SyncState = {
      items: pass.state.items,
      links: [...linksByItem.values()],
    };
    const verify = pullPass(verifyState, events, window);
    const postsRemaining = countPosts(verify.state);
    const failed = Boolean(hard) || verificationFailed(verify.created, 0);
    if (failed) {
      await rollback(admin, token, userId, runId);
      await remember(admin, userId, loaded.sync, {
        stop: hard ?? "verify_failed",
        error: hard ?? "drugi przebieg chciał utworzyć nowe rekordy",
        cron: false,
        counts: { createdItems, createdEvents, updated: pass.updated, skipped: pass.skipped },
      });
      return {
        ok: false,
        createdItems,
        createdEvents,
        updated: pass.updated,
        skipped: pass.skipped,
        hardStop: hard,
        stop: hard ?? "verify_failed",
        cronEnabled: false,
        preview: false,
      };
    }

    const finishedPage = pass.nextIndex == null;
    const morePages = finishedPage && Boolean(listed.nextPage);
    const synced = finishedPage && !listed.nextPage && postsRemaining === 0;
    const cronEnabled = synced && verify.created === 0;
    await admin.from("google_sync_state").upsert({
      user_id: userId,
      calendar_sync_token: synced ? listed.nextSync : loaded.sync?.calendar_sync_token ?? null,
      page_token: morePages ? listed.nextPage : null,
      full_sync_time_min: synced ? null : listed.timeMin,
      full_sync_time_max: synced ? null : listed.timeMax,
      cron_enabled: cronEnabled,
      initial_import_done: synced || Boolean(loaded.sync?.initial_import_done),
      verify_passed: cronEnabled,
      last_sync_at: now,
      last_sync_error: null,
      last_run_created_items: createdItems,
      last_run_created_events: createdEvents,
      last_run_updated: pass.updated,
      last_run_skipped: pass.skipped,
      last_run_stop: morePages || pass.nextIndex != null || postsRemaining > 0 ? "budget" : null,
      updated_at: now,
    });
    if (cronEnabled) await armWatch(admin, token, userId);
    await admin.from("google_sync_journal").delete().eq("user_id", userId).eq("run_id", runId);
    return {
      ok: true,
      createdItems,
      createdEvents,
      updated: pass.updated,
      skipped: pass.skipped,
      hardStop: null,
      stop: morePages || pass.nextIndex != null || postsRemaining > 0 ? "budget" : null,
      cronEnabled,
      preview: false,
    };
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    await admin.from("google_sync_state").upsert({
      user_id: userId,
      last_sync_error: message,
      last_run_stop: "error",
      cron_enabled: false,
      updated_at: new Date().toISOString(),
    });
    try {
      const token = await accessToken(admin, userId);
      await rollback(admin, token, userId, runId);
    } catch {
      /* konto mogło paść razem z przebiegiem */
    }
    return { ...emptyReport(false, "error"), preview: mode === "preview" };
  } finally {
    await releaseLock(admin, userId, runId);
  }
}

async function armWatch(admin: Db, token: string, userId: string): Promise<void> {
  const address = Deno.env.get("GOOGLE_WEBHOOK_URL");
  if (!address) return;
  const channelId = crypto.randomUUID();
  const channelToken = crypto.randomUUID();
  const watch = await setupWatch(token, channelId, address, channelToken);
  if (!watch) return;
  await admin.from("google_sync_state").update({
    watch_channel_id: channelId,
    watch_resource_id: watch.resourceId,
    watch_token: channelToken,
    watch_expiration: watch.expiration,
    updated_at: new Date().toISOString(),
  }).eq("user_id", userId);
}

async function remember(
  admin: Db,
  userId: string,
  sync: StateRow | null,
  opts: {
    stop: string;
    error: string | null;
    cron: boolean;
    counts?: { createdItems: number; createdEvents: number; updated: number; skipped: number };
  },
): Promise<void> {
  await admin.from("google_sync_state").upsert({
    user_id: userId,
    cron_enabled: opts.cron,
    verify_passed: false,
    last_sync_error: opts.error,
    last_run_stop: opts.stop,
    last_run_created_items: opts.counts?.createdItems ?? sync?.last_run_created_items ?? 0,
    last_run_created_events: opts.counts?.createdEvents ?? sync?.last_run_created_events ?? 0,
    last_run_updated: opts.counts?.updated ?? sync?.last_run_updated ?? 0,
    last_run_skipped: opts.counts?.skipped ?? sync?.last_run_skipped ?? 0,
    updated_at: new Date().toISOString(),
  });
}

function emptyReport(ok: boolean, stop: string): SyncReport {
  return {
    ok,
    createdItems: 0,
    createdEvents: 0,
    updated: 0,
    skipped: 0,
    hardStop: null,
    stop,
    cronEnabled: false,
    preview: false,
  };
}

export async function pushGoogleItems(admin: Db, userId: string, itemIds: string[]): Promise<SyncReport> {
  const runId = crypto.randomUUID();
  const locked = await acquireLock(admin, userId, runId);
  if (!locked) return { ...emptyReport(false, "sync_busy") };
  try {
    const token = await accessToken(admin, userId);
    const loaded = await loadBundle(admin, userId);
    let createdEvents = 0;
    for (const id of itemIds) {
      const item = loaded.state.items.find((it) => it.id === id);
      if (!item) continue;
      const link = loaded.state.links.find((l) => l.itemId === id) ?? null;
      logOwnershipBlock(item.id, link, item);
      if (!outboundNeeded(item, link)) continue;
      const lookup = await lookupFor(token, item, link);
      const result = await applyPush(token, item, lookup);
      if (result.type === "hard-stop" || result.type === "abort-item") {
        await remember(admin, userId, loaded.sync, { stop: result.reason, error: result.reason, cron: false });
        return { ...emptyReport(false, result.reason), hardStop: result.type === "hard-stop" ? result.reason : null };
      }
      if (result.type === "write") {
        await writeLink(admin, userId, { ...result.link, etag: result.etag, lastPushedAt: new Date().toISOString() }, item.recurrenceHold, loaded.accountId);
        if (result.created) {
          createdEvents += 1;
          await journal(admin, userId, runId, "event", { externalId: result.externalId, itemId: item.id });
        }
      }
    }
    await admin.from("google_sync_journal").delete().eq("user_id", userId).eq("run_id", runId);
    return { ...emptyReport(true, null), createdEvents };
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    await admin.from("google_sync_state").upsert({
      user_id: userId,
      last_sync_error: message,
      updated_at: new Date().toISOString(),
    });
    return { ...emptyReport(false, "error") };
  } finally {
    await releaseLock(admin, userId, runId);
  }
}

export async function syncByChannel(
  admin: Db,
  channelId: string,
  resourceId: string,
  channelToken: string | null,
): Promise<void> {
  const { data } = await admin
    .from("google_sync_state")
    .select("user_id, verify_passed, watch_channel_id, watch_resource_id, watch_token")
    .eq("watch_channel_id", channelId)
    .eq("watch_resource_id", resourceId)
    .maybeSingle();
  if (!data?.user_id || !data.verify_passed) return;
  if (!webhookAuthorized(
    {
      channelId: data.watch_channel_id ?? null,
      resourceId: data.watch_resource_id ?? null,
      token: data.watch_token ?? null,
    },
    { channelId, resourceId, token: channelToken },
  )) return;
  await runGoogleSync(admin, data.user_id as string, "cron");
}

export async function syncCronUsers(admin: Db): Promise<{ users: number }> {
  const { data } = await admin.from("google_sync_state").select("user_id").eq("cron_enabled", true);
  let users = 0;
  for (const row of data ?? []) {
    await runGoogleSync(admin, row.user_id as string, "cron");
    users += 1;
  }
  return { users };
}
