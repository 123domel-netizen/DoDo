/**
 * Decyzje synchronizacji Google Calendar — bez sieci i bez bazy.
 * Ten sam moduł liczy podgląd, wykonanie i drugi przebieg.
 * Jedno wydarzenie DoDo = jedno wydarzenie Google. Nigdy dopasowanie po tytule.
 */

export const OCCURRENCE_CAP = 60;
export const RUN_NEW_BUDGET = 200;
export const NON_INITIAL_ITEM_CAP = 15;
export const NON_INITIAL_POST_CAP = 10;
export const WARSAW_TZ = "Europe/Warsaw";

const DAY_MS = 86_400_000;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SKIP_EVENT_TYPES = new Set([
  "birthday",
  "focustime",
  "outofoffice",
  "workinglocation",
  "fromgmail",
]);

const WEEKDAY_IC = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const WEEKDAY_SHORT: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function weekdayInWarsaw(iso: string): number {
  const label = new Intl.DateTimeFormat("en-US", {
    timeZone: WARSAW_TZ,
    weekday: "short",
  }).format(new Date(iso));
  return WEEKDAY_SHORT[label] ?? 1;
}

export type GoogleOrigin = "dodo" | "google";
export type RecurrenceHold = "next-only" | null;

export interface NativeRecurrence {
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  interval: number;
  byWeekday?: number[];
  weekdaysOnly?: boolean;
  until?: string | null;
  count?: number | null;
}

export interface RecurrenceException {
  originalStart: string;
  status: "cancelled" | "modified";
  start?: string;
  end?: string;
  title?: string;
}

export interface SyncLink {
  itemId: string;
  externalId: string;
  icalUid: string | null;
  etag: string | null;
  origin: GoogleOrigin;
  lastPushedAt: string | null;
  lastPulledAt: string | null;
}

/** Pozycja, na której operują reguły. Pola Google muszą wrócić w sync v3. */
export interface SyncItem {
  id: string;
  type: "event" | "task";
  title: string;
  description: string;
  start: string;
  end: string;
  allDay: boolean;
  deletedAt: string | null;
  shareRole: "owner" | "participant";
  showInCalendar: boolean;
  nativeRecurrence: NativeRecurrence | null;
  recurrenceLines: string[] | null;
  googleOrigin: GoogleOrigin | null;
  googleCalendarEventId: string | null;
  googleIcalUid: string | null;
  googleCancelled: boolean;
  googlePulledAt: string | null;
  recurrenceHold: RecurrenceHold;
  updatedAt: string;
  exceptions: RecurrenceException[];
}

export interface GEvent {
  id: string;
  iCalUID?: string | null;
  etag?: string | null;
  status?: string | null;
  eventType?: string | null;
  recurringEventId?: string | null;
  summary?: string | null;
  description?: string | null;
  start: string;
  end: string;
  allDay: boolean;
  recurrence?: string[] | null;
  updated?: string | null;
  private?: Record<string, string> | null;
  originalStart?: string | null;
  /** Najbliższe wystąpienie wyliczone poza regułą (dla reguł, których nie rozwijamy). */
  nextInstanceStart?: string | null;
  nextInstanceEnd?: string | null;
}

export interface SyncState {
  items: SyncItem[];
  links: SyncLink[];
}

export interface PullContext {
  now: string;
  windowStart: string;
  windowEnd: string;
  allocateId?: () => string;
}

export interface GoogleWhen {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface GoogleEventBody {
  id?: string;
  summary: string;
  description: string;
  start: GoogleWhen;
  end: GoogleWhen;
  extendedProperties: { private: Record<string, string> };
  reminders?: { useDefault: false; overrides: never[] };
  recurrence?: string[];
}

export type PullEffect =
  | { type: "skip"; reason: string }
  | { type: "hard-stop"; reason: string }
  | { type: "touch-etag"; itemId: string; externalId: string; etag: string | null }
  | {
      type: "update";
      itemId: string;
      externalId: string;
      etag: string | null;
      icalUid: string | null;
      patch: Partial<SyncItem>;
      createLink: boolean;
      origin: GoogleOrigin;
    }
  | { type: "cancel"; itemId: string; externalId: string; etag: string | null }
  | { type: "insert"; item: SyncItem; link: SyncLink }
  | { type: "exception"; itemId: string; externalId: string; exception: RecurrenceException; etag: string | null }
  | {
      type: "downgrade-next-only";
      itemId: string;
      externalId: string;
      start: string;
      end: string;
      etag: string | null;
    };

export interface FoundGoogleEvent {
  id: string;
  status: string;
  etag: string | null;
}

export interface PushLookup {
  link: SyncLink | null;
  byDodoItemId: FoundGoogleEvent | null;
  byDeterministicId: FoundGoogleEvent | null;
  /** PATCH dostał 404 — szukanie po znacznikach jest już w lookup. */
  notFoundOnPatch: boolean;
  /** POST dostał 409, bo deterministyczne id już istnieje. */
  conflictOnPost: boolean;
  /** Właściwości prywatne znalezionego wydarzenia, scalane przy PATCH. */
  existingPrivate?: Record<string, string> | null;
}

export type PushEffect =
  | { type: "skip"; reason: string }
  | { type: "hard-stop"; reason: string }
  | { type: "delete"; externalId: string }
  | { type: "patch"; externalId: string; body: GoogleEventBody; link: SyncLink }
  | { type: "post"; eventId: string; body: GoogleEventBody; link: SyncLink }
  | { type: "abort-item"; reason: "rrule-rejected" };

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Id wydarzenia Google wyliczone z UUID pozycji. Drugi POST dostaje 409. */
export function dodoGoogleEventId(itemId: string): string {
  const hex = itemId.replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error("item id must be a uuid");
  }
  return `dodo${hex}`;
}

export function canEnqueueGoogleSync(itemId: string): boolean {
  if (itemId.includes("__")) return false;
  if (itemId.startsWith("board-date:")) return false;
  return isUuid(itemId);
}

/**
 * Czy ten przebieg ma wysłać pozycję do Google.
 * Zmiana naniesiona z importu (updatedAt == googlePulledAt) nie wraca,
 * więc webhook po naszym PATCH nie robi kolejnego PATCH.
 */
export function outboundNeeded(item: SyncItem, link: SyncLink | null): boolean {
  if (item.recurrenceHold === "next-only") return false;
  if (item.type !== "event") return false;
  if (item.shareRole === "participant") return false;
  if (!item.showInCalendar && !item.deletedAt) return false;
  if (item.googleOrigin === "google" && !item.deletedAt) return false;
  if (item.deletedAt) return Boolean(link || item.googleCalendarEventId);
  if (!link?.lastPushedAt) return true;
  const updated = Date.parse(item.updatedAt);
  const pushed = Date.parse(link.lastPushedAt);
  const pulled = item.googlePulledAt ? Date.parse(item.googlePulledAt) : 0;
  return updated > pushed && updated > pulled;
}

/** Webhook jest ważny tylko gdy kanał, zasób i token zgadzają się z zapisem. */
export function webhookAuthorized(
  stored: { channelId: string | null; resourceId: string | null; token: string | null },
  incoming: { channelId: string | null; resourceId: string | null; token: string | null },
): boolean {
  if (!stored.channelId || !stored.resourceId || !stored.token) return false;
  if (!incoming.channelId || !incoming.resourceId || !incoming.token) return false;
  return stored.channelId === incoming.channelId
    && stored.resourceId === incoming.resourceId
    && stored.token === incoming.token;
}

export function shouldQueueAfterLocalEdit(item: Pick<
  SyncItem,
  "id" | "type" | "shareRole" | "recurrenceHold" | "updatedAt" | "googlePulledAt" | "deletedAt"
>): boolean {
  if (!canEnqueueGoogleSync(item.id)) return false;
  if (item.type !== "event") return false;
  if (item.shareRole === "participant") return false;
  if (item.recurrenceHold === "next-only") return false;
  if (item.deletedAt) return true;
  if (!item.googlePulledAt) return true;
  return Date.parse(item.updatedAt) > Date.parse(item.googlePulledAt);
}

/** Odrzucenie RRULE zatrzymuje zapis tej pozycji. Nie tworzymy wystąpień po kolei. */
export function planAfterRruleRejected(): PushEffect {
  return { type: "abort-item", reason: "rrule-rejected" };
}

export function instanceFallbackDisabled(): true {
  return true;
}

export function gateAutomaticRun(
  counts: { newItems: number; newPosts: number },
  mode: { initial: boolean; manual: boolean },
): "run" | "pause" {
  if (mode.manual || mode.initial) return "run";
  if (counts.newItems > NON_INITIAL_ITEM_CAP || counts.newPosts > NON_INITIAL_POST_CAP) {
    return "pause";
  }
  return "run";
}

export function verificationFailed(createdItems: number, createdPosts: number): boolean {
  return createdItems > 0 || createdPosts > 0;
}

export function importWindow(now: Date): { windowStart: string; windowEnd: string } {
  const start = new Date(now.getTime() - 90 * DAY_MS);
  const end = new Date(now.getTime());
  end.setUTCMonth(end.getUTCMonth() + 18);
  return { windowStart: start.toISOString(), windowEnd: end.toISOString() };
}

export function ymdInTimeZone(iso: string, timeZone = WARSAW_TZ): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(iso));
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  const d = parts.find((p) => p.type === "day")?.value;
  if (!y || !m || !d) throw new Error("bad date");
  return `${y}-${m}-${d}`;
}

/** Google date (koniec wyłączny) → kotwica południa UTC, bez przesunięcia dnia. */
export function googleAllDayToIso(
  startDate: string,
  endDateExclusive: string,
): { start: string; end: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDateExclusive)) {
    throw new Error("google all-day date must be YYYY-MM-DD");
  }
  return {
    start: `${startDate}T12:00:00.000Z`,
    end: `${endDateExclusive}T12:00:00.000Z`,
  };
}

export function isoToGoogleAllDay(start: string, end: string): { startDate: string; endDate: string } {
  return { startDate: ymdInTimeZone(start), endDate: ymdInTimeZone(end) };
}

export function dodoRecurrenceToLines(
  rec: NativeRecurrence,
  item: { start: string },
): string[] {
  const interval = Math.max(1, rec.interval || 1);
  const end = (rule: string) => {
    if (rec.count != null && rec.count > 0) return `${rule};COUNT=${rec.count}`;
    if (rec.until) {
      const d = new Date(rec.until);
      d.setUTCHours(23, 59, 59, 0);
      const until = d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
      return `${rule};UNTIL=${until}`;
    }
    return rule;
  };
  if (rec.weekdaysOnly) {
    return [end("RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR")];
  }
  switch (rec.frequency) {
    case "daily":
      return [end(`RRULE:FREQ=DAILY;INTERVAL=${interval}`)];
    case "weekly": {
      const days = rec.byWeekday?.length
        ? rec.byWeekday.map((d) => WEEKDAY_IC[d] ?? "MO").join(",")
        : WEEKDAY_IC[weekdayInWarsaw(item.start)] ?? "MO";
      return [end(`RRULE:FREQ=WEEKLY;INTERVAL=${interval};BYDAY=${days}`)];
    }
    case "monthly":
      return [end(`RRULE:FREQ=MONTHLY;INTERVAL=${interval}`)];
    case "yearly":
      return [end(`RRULE:FREQ=YEARLY;INTERVAL=${interval}`)];
    default:
      return [];
  }
}

/** Reguły spoza edytora DoDo — najbliższe wystąpienie bierzemy z Google, nie z własnego liczenia. */
export function needsRemoteNextInstance(lines: string[] | null | undefined): boolean {
  if (!lines?.some((l) => l.toUpperCase().startsWith("RRULE:"))) return false;
  return !isSafeRecurrence(lines);
}

export function isSafeRecurrence(lines: string[] | null | undefined): boolean {
  if (!lines?.length) return true;
  const upper = lines.map((l) => l.trim());
  if (upper.some((l) => l.startsWith("RDATE"))) return false;
  const rules = upper.filter((l) => l.toUpperCase().startsWith("RRULE:"));
  if (rules.length !== 1) return false;
  const body = rules[0].slice(rules[0].indexOf(":") + 1);
  const parts = new Map<string, string>();
  for (const piece of body.split(";")) {
    if (!piece) continue;
    const eq = piece.indexOf("=");
    if (eq < 0) return false;
    parts.set(piece.slice(0, eq).toUpperCase(), piece.slice(eq + 1).toUpperCase());
  }
  const freq = parts.get("FREQ");
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") {
    return false;
  }
  for (const key of parts.keys()) {
    if (key !== "FREQ" && key !== "INTERVAL" && key !== "BYDAY" && key !== "COUNT" && key !== "UNTIL" && key !== "WKST") {
      return false;
    }
  }
  const byDay = parts.get("BYDAY");
  if (byDay && !/^(SU|MO|TU|WE|TH|FR|SA)(,(SU|MO|TU|WE|TH|FR|SA))*$/.test(byDay)) {
    return false;
  }
  return true;
}

export function classifyGoogleEvent(ev: GEvent): "skip" | "instance" | "master" {
  const kind = (ev.eventType ?? "default").toLowerCase();
  if (SKIP_EVENT_TYPES.has(kind)) return "skip";
  if (ev.recurringEventId) return "instance";
  if (ev.id.includes("_")) return "instance";
  return "master";
}

export function emptySyncState(): SyncState {
  return { items: [], links: [] };
}

export interface PullPassResult {
  state: SyncState;
  created: number;
  updated: number;
  skipped: number;
  hardStop: string | null;
  /** Indeks pierwszego wydarzenia, które nie weszło, bo budżet nowych wierszy się skończył. */
  nextIndex: number | null;
}

export function pullPass(
  state: SyncState,
  events: GEvent[],
  ctx: PullContext,
  opts?: { budget?: number },
): PullPassResult {
  let current = cloneState(state);
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const budget = opts?.budget ?? Number.POSITIVE_INFINITY;
  const seenExternal = new Set(current.links.map((l) => l.externalId));
  const seenDodo = new Set<string>();

  for (let i = 0; i < events.length; i++) {
    const effect = planPullEvent(current, events[i], ctx, seenExternal, seenDodo);
    if (effect.type === "hard-stop") {
      return { state: current, created, updated, skipped, hardStop: effect.reason, nextIndex: i };
    }
    if (effect.type === "insert" && created >= budget) {
      return { state: current, created, updated, skipped, hardStop: null, nextIndex: i };
    }
    if (effect.type === "skip") skipped += 1;
    else if (effect.type === "insert") created += 1;
    else if (
      effect.type === "update" ||
      effect.type === "cancel" ||
      effect.type === "exception" ||
      effect.type === "downgrade-next-only"
    ) {
      updated += 1;
    }
    current = applyPullEffect(current, effect, ctx.now);
    if (effect.type === "insert") {
      seenExternal.add(effect.link.externalId);
      seenDodo.add(effect.item.id);
    }
  }
  return { state: current, created, updated, skipped, hardStop: null, nextIndex: null };
}

export function planPullEvent(
  state: SyncState,
  ev: GEvent,
  ctx: PullContext,
  seenExternal: Set<string> = new Set(),
  seenDodo: Set<string> = new Set(),
): PullEffect {
  const kind = classifyGoogleEvent(ev);
  if (kind === "skip") return { type: "skip", reason: "event-type" };
  if (kind === "instance") return planInstance(state, ev);
  if (ev.status === "cancelled") return planCancelledMaster(state, ev);

  const resolved = resolveEvent(state, ev);
  if (resolved.kind === "conflict") return { type: "hard-stop", reason: resolved.reason };

  const dodoId = privateDodoItemId(ev);
  if (dodoId && seenDodo.has(dodoId) && resolved.kind === "none") {
    return { type: "hard-stop", reason: "duplicate-dodo-item-id" };
  }

  if (resolved.kind === "one") {
    const linked = state.links.find((l) => l.itemId === resolved.item.id);
    if (linked && linked.externalId !== ev.id) {
      return { type: "hard-stop", reason: "duplicate-dodo-item-id" };
    }
    return planUpdateExisting(resolved.item, resolved.link, ev, ctx);
  }

  if (seenExternal.has(ev.id) || state.links.some((l) => l.externalId === ev.id)) {
    return { type: "hard-stop", reason: "duplicate-external-id" };
  }

  if (dodoId) {
    const existing = state.items.find((it) => it.id === dodoId);
    if (existing?.deletedAt) return { type: "skip", reason: "tombstone" };
    if (existing) {
      return planUpdateExisting(
        existing,
        linkFor(existing, ev, existing.googleOrigin === "dodo" ? "dodo" : "google"),
        ev,
        ctx,
        true,
      );
    }
    const originPrivate = ev.private?.dodoOrigin;
    if (originPrivate === "dodo") return { type: "skip", reason: "dodo-item-missing" };
  }

  return planInsert(ev, ctx, dodoId);
}

function planInstance(state: SyncState, ev: GEvent): PullEffect {
  const seriesId = ev.recurringEventId || ev.id.split("_")[0] || "";
  const link = state.links.find((l) => l.externalId === seriesId);
  if (!link) return { type: "skip", reason: "instance-without-series" };
  const item = state.items.find((it) => it.id === link.itemId);
  if (!item || item.deletedAt) return { type: "skip", reason: "instance-without-series" };
  const original = instanceOriginalStart(ev);
  if (!original) {
    const span = durationMs(item.start, item.end);
    const start = ev.nextInstanceStart || ev.start || item.start;
    return {
      type: "downgrade-next-only",
      itemId: item.id,
      externalId: seriesId,
      start,
      end: ev.nextInstanceEnd || new Date(Date.parse(start) + span).toISOString(),
      etag: ev.etag ?? link.etag,
    };
  }
  const exception: RecurrenceException = {
    originalStart: original,
    status: ev.status === "cancelled" ? "cancelled" : "modified",
    start: ev.status === "cancelled" ? undefined : ev.start,
    end: ev.status === "cancelled" ? undefined : ev.end,
    title: ev.summary ?? undefined,
  };
  return { type: "exception", itemId: item.id, externalId: seriesId, exception, etag: ev.etag ?? null };
}

function planCancelledMaster(state: SyncState, ev: GEvent): PullEffect {
  const resolved = resolveEvent(state, ev);
  if (resolved.kind === "conflict") return { type: "hard-stop", reason: resolved.reason };
  if (resolved.kind === "none") return { type: "skip", reason: "cancel-unknown" };
  if (resolved.item.deletedAt) return { type: "skip", reason: "tombstone" };
  return {
    type: "cancel",
    itemId: resolved.item.id,
    externalId: ev.id,
    etag: ev.etag ?? null,
  };
}

function planUpdateExisting(
  item: SyncItem,
  link: SyncLink,
  ev: GEvent,
  ctx: PullContext,
  createLink = false,
): PullEffect {
  if (item.deletedAt) return { type: "skip", reason: "tombstone" };
  const hold = item.recurrenceHold === "next-only" ? "next-only" : holdFor(ev, ctx);
  if (hold === "next-only") {
    const moved = nextOnlyRange(ev, ctx);
    const same =
      item.title === (ev.summary ?? "") &&
      item.description === (ev.description ?? "") &&
      item.start === moved.start &&
      item.end === moved.end &&
      !item.googleCancelled &&
      item.recurrenceHold === "next-only";
    if (same && itemEtagSame(link, ev)) return { type: "skip", reason: "unchanged" };
    if (same) {
      return { type: "touch-etag", itemId: item.id, externalId: ev.id, etag: ev.etag ?? null };
    }
    return {
      type: "update",
      itemId: item.id,
      externalId: ev.id,
      etag: ev.etag ?? null,
      icalUid: ev.iCalUID ?? link.icalUid,
      createLink,
      origin: link.origin,
      patch: {
        title: ev.summary ?? "",
        description: ev.description ?? "",
        start: moved.start,
        end: moved.end,
        allDay: ev.allDay,
        recurrenceLines: null,
        recurrenceHold: "next-only",
        googleCancelled: false,
        googlePulledAt: ctx.now,
        updatedAt: ctx.now,
        googleCalendarEventId: ev.id,
        googleIcalUid: ev.iCalUID ?? item.googleIcalUid,
      },
    };
  }

  const incomingLines = rruleLines(ev.recurrence);
  const sameContent = visibleSame(item, ev, incomingLines);
  const etagSame = itemEtagSame(link, ev);
  if (sameContent && etagSame && !item.googleCancelled) {
    return { type: "skip", reason: "unchanged" };
  }
  if (sameContent && !item.googleCancelled) {
    return { type: "touch-etag", itemId: item.id, externalId: ev.id, etag: ev.etag ?? null };
  }
  if (!sameContent && !googleChangeIsNewer(ev, link)) {
    return { type: "touch-etag", itemId: item.id, externalId: ev.id, etag: ev.etag ?? null };
  }
  return {
    type: "update",
    itemId: item.id,
    externalId: ev.id,
    etag: ev.etag ?? null,
    icalUid: ev.iCalUID ?? link.icalUid,
    createLink,
    origin: item.googleOrigin === "dodo" ? "dodo" : link.origin,
    patch: {
      title: ev.summary ?? "",
      description: ev.description ?? "",
      start: ev.start,
      end: ev.end,
      allDay: ev.allDay,
      recurrenceLines: item.googleOrigin === "dodo" ? item.recurrenceLines : incomingLines,
      googleCancelled: false,
      googlePulledAt: ctx.now,
      updatedAt: ctx.now,
      googleCalendarEventId: ev.id,
      googleIcalUid: ev.iCalUID ?? item.googleIcalUid,
      recurrenceHold: null,
    },
  };
}

function planInsert(ev: GEvent, ctx: PullContext, preferredId: string | null): PullEffect {
  const allocate = ctx.allocateId ?? (() => crypto.randomUUID());
  const id = preferredId ?? allocate();
  const hold = holdFor(ev, ctx);
  const range = hold === "next-only" ? nextOnlyRange(ev, ctx) : { start: ev.start, end: ev.end };
  const item: SyncItem = {
    id,
    type: "event",
    title: ev.summary ?? "",
    description: ev.description ?? "",
    start: range.start,
    end: range.end,
    allDay: ev.allDay,
    deletedAt: null,
    shareRole: "owner",
    showInCalendar: true,
    nativeRecurrence: null,
    recurrenceLines: hold === "next-only" ? null : rruleLines(ev.recurrence),
    googleOrigin: "google",
    googleCalendarEventId: ev.id,
    googleIcalUid: ev.iCalUID ?? null,
    googleCancelled: false,
    googlePulledAt: ctx.now,
    recurrenceHold: hold,
    updatedAt: ctx.now,
    exceptions: [],
  };
  const link: SyncLink = {
    itemId: id,
    externalId: ev.id,
    icalUid: ev.iCalUID ?? null,
    etag: ev.etag ?? null,
    origin: "google",
    lastPushedAt: null,
    lastPulledAt: ctx.now,
  };
  return { type: "insert", item, link };
}

export function applyPullEffect(state: SyncState, effect: PullEffect, now: string): SyncState {
  if (effect.type === "skip" || effect.type === "hard-stop" || effect.type === "touch-etag") {
    if (effect.type !== "touch-etag") return state;
    return {
      items: state.items,
      links: state.links.map((l) =>
        l.itemId === effect.itemId ? { ...l, etag: effect.etag, externalId: effect.externalId, lastPulledAt: now } : l,
      ),
    };
  }
  if (effect.type === "cancel") {
    return {
      items: state.items.map((it) =>
        it.id === effect.itemId ? { ...it, googleCancelled: true } : it,
      ),
      links: state.links.map((l) =>
        l.itemId === effect.itemId ? { ...l, etag: effect.etag, lastPulledAt: now } : l,
      ),
    };
  }
  if (effect.type === "exception") {
    return {
      items: state.items.map((it) => {
        if (it.id !== effect.itemId) return it;
        const exceptions = [
          ...it.exceptions.filter((ex) => ex.originalStart !== effect.exception.originalStart),
          effect.exception,
        ];
        return { ...it, exceptions, googlePulledAt: now, updatedAt: now };
      }),
      links: state.links.map((l) =>
        l.itemId === effect.itemId ? { ...l, etag: effect.etag, lastPulledAt: now } : l,
      ),
    };
  }
  if (effect.type === "downgrade-next-only") {
    return {
      items: state.items.map((it) =>
        it.id === effect.itemId
          ? {
              ...it,
              recurrenceHold: "next-only" as const,
              recurrenceLines: null,
              start: effect.start,
              end: effect.end,
              googlePulledAt: now,
              updatedAt: now,
            }
          : it,
      ),
      links: state.links.map((l) =>
        l.itemId === effect.itemId ? { ...l, etag: effect.etag, lastPulledAt: now } : l,
      ),
    };
  }
  if (effect.type === "update") {
    const items = state.items.map((it) => (it.id === effect.itemId ? { ...it, ...effect.patch, id: it.id } : it));
    let links = state.links.map((l) =>
      l.itemId === effect.itemId
        ? {
            ...l,
            externalId: effect.externalId,
            etag: effect.etag,
            icalUid: effect.icalUid,
            origin: effect.origin,
            lastPulledAt: now,
          }
        : l,
    );
    if (effect.createLink && !links.some((l) => l.itemId === effect.itemId)) {
      links = [
        ...links,
        {
          itemId: effect.itemId,
          externalId: effect.externalId,
          icalUid: effect.icalUid,
          etag: effect.etag,
          origin: effect.origin,
          lastPushedAt: null,
          lastPulledAt: now,
        },
      ];
    }
    return { items, links };
  }
  return {
    items: [...state.items, effect.item],
    links: [...state.links, effect.link],
  };
}

export function planPush(
  item: SyncItem,
  lookup: PushLookup,
  opts?: { recurrenceChanged?: boolean },
): PushEffect {
  if (!canEnqueueGoogleSync(item.id)) return { type: "skip", reason: "not-an-item" };
  if (item.type !== "event") return { type: "skip", reason: "not-event" };
  if (item.shareRole === "participant") return { type: "skip", reason: "participant" };
  if (!item.showInCalendar && !item.deletedAt) return { type: "skip", reason: "hidden" };
  if (item.recurrenceHold === "next-only") return { type: "skip", reason: "next-only" };

  if (item.deletedAt) {
    const externalId =
      lookup.link?.externalId ??
      lookup.byDodoItemId?.id ??
      lookup.byDeterministicId?.id ??
      item.googleCalendarEventId;
    if (!externalId) return { type: "skip", reason: "delete-without-event" };
    const status = lookup.byDodoItemId?.status ?? lookup.byDeterministicId?.status;
    if (status === "cancelled") return { type: "skip", reason: "already-cancelled" };
    return { type: "delete", externalId };
  }

  if (item.googleCancelled && item.googleOrigin === "google") {
    return { type: "skip", reason: "google-cancelled" };
  }

  const deterministicId = dodoGoogleEventId(item.id);
  if (lookup.notFoundOnPatch) {
    const found = alive(lookup.byDodoItemId) ?? alive(lookup.byDeterministicId);
    if (found) return patchEffect(item, found.id, lookup, opts);
    if (item.googleOrigin === "google") return { type: "skip", reason: "google-event-gone" };
    if (lookup.byDeterministicId) {
      return { type: "hard-stop", reason: "post-while-deterministic-id-exists" };
    }
    return postEffect(item);
  }

  if (lookup.conflictOnPost) {
    const id = lookup.byDeterministicId?.id ?? deterministicId;
    return patchEffect(item, id, lookup, opts);
  }

  const ids = new Set<string>();
  if (lookup.link?.externalId) ids.add(lookup.link.externalId);
  if (alive(lookup.byDodoItemId)) ids.add(lookup.byDodoItemId!.id);
  if (alive(lookup.byDeterministicId)) ids.add(lookup.byDeterministicId!.id);
  if (ids.size > 1) return { type: "hard-stop", reason: "split-identity" };
  if (ids.size === 1) {
    const id = [...ids][0];
    return patchEffect(item, id, lookup, opts);
  }
  if (lookup.byDeterministicId) {
    return { type: "hard-stop", reason: "post-while-deterministic-id-exists" };
  }
  return postEffect(item);
}

function postEffect(item: SyncItem): PushEffect {
  const eventId = dodoGoogleEventId(item.id);
  const lines = pushRecurrenceLines(item, true);
  return {
    type: "post",
    eventId,
    body: buildBody(item, eventId, "post", lines, {}),
    link: {
      itemId: item.id,
      externalId: eventId,
      icalUid: null,
      etag: null,
      origin: "dodo",
      lastPushedAt: item.updatedAt,
      lastPulledAt: null,
    },
  };
}

function patchEffect(
  item: SyncItem,
  externalId: string,
  lookup: PushLookup,
  opts?: { recurrenceChanged?: boolean },
): PushEffect {
  const includeRecurrence = Boolean(opts?.recurrenceChanged) && item.googleOrigin !== "google";
  const lines = includeRecurrence ? pushRecurrenceLines(item, true) : null;
  return {
    type: "patch",
    externalId,
    body: buildBody(item, undefined, "patch", lines, lookup.existingPrivate ?? {}),
    link: {
      itemId: item.id,
      externalId,
      icalUid: lookup.link?.icalUid ?? item.googleIcalUid,
      etag: lookup.link?.etag ?? null,
      origin: item.googleOrigin === "google" ? "google" : "dodo",
      lastPushedAt: item.updatedAt,
      lastPulledAt: lookup.link?.lastPulledAt ?? null,
    },
  };
}

function pushRecurrenceLines(item: SyncItem, include: boolean): string[] | null {
  if (!include || item.googleOrigin === "google") return null;
  if (item.nativeRecurrence) return dodoRecurrenceToLines(item.nativeRecurrence, item);
  if (item.recurrenceLines?.length && isSafeRecurrence(item.recurrenceLines)) return item.recurrenceLines;
  return null;
}

export function buildBody(
  item: SyncItem,
  eventId: string | undefined,
  mode: "post" | "patch",
  recurrence: string[] | null,
  existingPrivate: Record<string, string>,
): GoogleEventBody {
  const when = item.allDay ? isoToGoogleAllDay(item.start, item.end) : null;
  const body: GoogleEventBody = {
    summary: item.title,
    description: item.description,
    start: when
      ? { date: when.startDate }
      : { dateTime: item.start, timeZone: WARSAW_TZ },
    end: when
      ? { date: when.endDate }
      : { dateTime: item.end, timeZone: WARSAW_TZ },
    extendedProperties: {
      private: {
        ...existingPrivate,
        dodoItemId: item.id,
        dodoOrigin: item.googleOrigin === "google" ? "google" : "dodo",
      },
    },
  };
  if (mode === "post" && eventId) {
    body.id = eventId;
    body.reminders = { useDefault: false, overrides: [] };
  }
  if (recurrence?.length) body.recurrence = recurrence;
  return body;
}

function alive(found: FoundGoogleEvent | null): FoundGoogleEvent | null {
  if (!found) return null;
  if (found.status === "cancelled") return null;
  return found;
}

function holdFor(ev: GEvent, ctx: PullContext): RecurrenceHold {
  const lines = ev.recurrence ?? [];
  if (!lines.some((l) => l.toUpperCase().startsWith("RRULE:"))) return null;
  if (!isSafeRecurrence(lines)) return "next-only";
  if (countExceeds(lines, ev.start, ctx.windowStart, ctx.windowEnd, OCCURRENCE_CAP)) {
    return "next-only";
  }
  return null;
}

function nextOnlyRange(ev: GEvent, ctx: PullContext): { start: string; end: string } {
  const span = Math.max(0, Date.parse(ev.end) - Date.parse(ev.start));
  const lines = ev.recurrence ?? [];
  const computed = isSafeRecurrence(lines)
    ? nextOccurrenceStart(lines, ev.start, ctx.now)
    : null;
  const start = ev.nextInstanceStart || computed || (Date.parse(ev.start) >= Date.parse(ctx.now) ? ev.start : ev.start);
  const end = ev.nextInstanceEnd || new Date(Date.parse(start) + (Number.isFinite(span) ? span : 0)).toISOString();
  return { start, end };
}

function visibleSame(item: SyncItem, ev: GEvent, lines: string[] | null): boolean {
  return (
    item.title.trim() === (ev.summary ?? "").trim() &&
    item.description.trim() === (ev.description ?? "").trim() &&
    Date.parse(item.start) === Date.parse(ev.start) &&
    Date.parse(item.end) === Date.parse(ev.end) &&
    linesKey(item.googleOrigin === "dodo" ? item.recurrenceLines : item.recurrenceLines) === linesKey(lines)
  );
}

function linesKey(lines: string[] | null | undefined): string {
  return (lines ?? [])
    .map((l) => l.trim())
    .filter((l) => l.toUpperCase().startsWith("RRULE:"))
    .sort()
    .join("|");
}

function itemEtagSame(link: SyncLink, ev: GEvent): boolean {
  return Boolean(ev.etag) && ev.etag === link.etag;
}

function googleChangeIsNewer(ev: GEvent, link: SyncLink): boolean {
  if (!link.lastPushedAt) return true;
  if (!ev.updated) return false;
  return Date.parse(ev.updated) > Date.parse(link.lastPushedAt);
}

function rruleLines(lines: string[] | null | undefined): string[] | null {
  const rules = (lines ?? []).map((l) => l.trim()).filter((l) => l.toUpperCase().startsWith("RRULE:"));
  return rules.length ? rules : null;
}

function privateDodoItemId(ev: GEvent): string | null {
  const raw = ev.private?.dodoItemId?.trim() ?? "";
  return isUuid(raw) ? raw.toLowerCase() : null;
}

function resolveEvent(
  state: SyncState,
  ev: GEvent,
): { kind: "none" } | { kind: "one"; item: SyncItem; link: SyncLink } | { kind: "conflict"; reason: string } {
  const ids = new Set<string>();
  const dodoId = privateDodoItemId(ev);
  if (dodoId) {
    const item = state.items.find((it) => it.id === dodoId);
    const link = state.links.find((l) => l.itemId === dodoId);
    if (item || link) ids.add(dodoId);
  }
  const byExternal = state.links.find((l) => l.externalId === ev.id);
  if (byExternal) ids.add(byExternal.itemId);
  if (!dodoId && !byExternal && ev.iCalUID) {
    const byUid = state.links.filter((l) => l.icalUid && l.icalUid === ev.iCalUID);
    if (byUid.length > 1) return { kind: "conflict", reason: "duplicate-ical-uid" };
    if (byUid.length === 1) ids.add(byUid[0].itemId);
  }
  if (ids.size > 1) return { kind: "conflict", reason: "split-identity" };
  if (ids.size === 0) return { kind: "none" };
  const itemId = [...ids][0];
  const item = state.items.find((it) => it.id === itemId);
  if (!item) return { kind: "none" };
  const link = state.links.find((l) => l.itemId === itemId) ?? linkFor(item, ev, item.googleOrigin === "dodo" ? "dodo" : "google");
  return { kind: "one", item, link };
}

function linkFor(item: SyncItem, ev: GEvent, origin: GoogleOrigin): SyncLink {
  return {
    itemId: item.id,
    externalId: ev.id,
    icalUid: ev.iCalUID ?? item.googleIcalUid,
    etag: ev.etag ?? null,
    origin,
    lastPushedAt: null,
    lastPulledAt: null,
  };
}

function instanceOriginalStart(ev: GEvent): string | null {
  if (ev.originalStart) return ev.originalStart;
  const idx = ev.id.indexOf("_");
  if (idx < 0) return null;
  const raw = ev.id.slice(idx + 1);
  const match = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (!match) return null;
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
}

function durationMs(start: string, end: string): number {
  const n = Date.parse(end) - Date.parse(start);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

interface ParsedRule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  byDay: number[] | null;
  count: number | null;
  untilMs: number | null;
}

function parseRule(lines: string[]): ParsedRule | null {
  if (!isSafeRecurrence(lines)) return null;
  const rule = lines.find((l) => l.toUpperCase().startsWith("RRULE:"));
  if (!rule) return null;
  const parts = new Map<string, string>();
  for (const piece of rule.slice(rule.indexOf(":") + 1).split(";")) {
    const eq = piece.indexOf("=");
    if (eq < 0) continue;
    parts.set(piece.slice(0, eq).toUpperCase(), piece.slice(eq + 1).toUpperCase());
  }
  const freq = parts.get("FREQ") as ParsedRule["freq"] | undefined;
  if (!freq) return null;
  const by = parts.get("BYDAY");
  return {
    freq,
    interval: Math.max(1, Number(parts.get("INTERVAL") ?? "1") || 1),
    byDay: by ? by.split(",").map((d) => WEEKDAY_IC.indexOf(d as (typeof WEEKDAY_IC)[number])) : null,
    count: parts.get("COUNT") ? Number(parts.get("COUNT")) : null,
    untilMs: parts.get("UNTIL") ? parseUntil(parts.get("UNTIL")!) : null,
  };
}

function parseUntil(raw: string): number | null {
  const compact = raw.replace(/Z$/, "");
  const match = compact.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?$/);
  if (!match) return null;
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    match[4] ? Number(match[4]) : 23,
    match[5] ? Number(match[5]) : 59,
    match[6] ? Number(match[6]) : 59,
  );
}

function countExceeds(
  lines: string[],
  dtstart: string,
  windowStart: string,
  windowEnd: string,
  cap: number,
): boolean {
  const rule = parseRule(lines);
  if (!rule) return true;
  if (rule.count != null && rule.count <= cap) return false;
  const startMs = Date.parse(dtstart);
  const from = Date.parse(windowStart);
  const to = Date.parse(windowEnd);
  if (!Number.isFinite(startMs) || !Number.isFinite(from) || !Number.isFinite(to)) return true;
  let n = 0;
  if (rule.freq === "MONTHLY" || rule.freq === "YEARLY") {
    let cursor = startMs;
    for (let i = 0; i < 400 && cursor < to; i++) {
      if (cursor >= from && cursor >= startMs && (rule.untilMs == null || cursor <= rule.untilMs)) {
        n += 1;
        if (n > cap) return true;
      }
      cursor = rule.freq === "MONTHLY" ? addMonths(cursor, rule.interval) : addYears(cursor, rule.interval);
    }
    return false;
  }
  const day = startOfUtcDay(Math.max(startMs, from));
  const last = Math.min(to, from + 800 * DAY_MS);
  for (let cursor = day; cursor < last; cursor += DAY_MS) {
    if (matches(rule, startMs, cursor)) {
      n += 1;
      if (n > cap) return true;
    }
  }
  return false;
}

export function nextOccurrenceStart(lines: string[], dtstart: string, afterIso: string): string | null {
  const rule = parseRule(lines);
  if (!rule) return null;
  const startMs = Date.parse(dtstart);
  const after = Date.parse(afterIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(after)) return null;
  if (rule.freq === "DAILY") {
    const step = rule.interval * DAY_MS;
    const jumps = startMs >= after ? 0 : Math.ceil((after - startMs) / step);
    if (rule.count != null && jumps >= rule.count) return null;
    const cursor = startMs + jumps * step;
    if (rule.untilMs != null && cursor > rule.untilMs) return null;
    return new Date(cursor).toISOString();
  }
  if (rule.freq === "MONTHLY" || rule.freq === "YEARLY") {
    let cursor = startMs;
    for (let i = 0; i < 400; i++) {
      if (cursor >= after && (rule.untilMs == null || cursor <= rule.untilMs)) {
        if (rule.count == null || i < rule.count) return new Date(cursor).toISOString();
      }
      cursor = rule.freq === "MONTHLY" ? addMonths(cursor, rule.interval) : addYears(cursor, rule.interval);
      if (cursor > after + 366 * 3 * DAY_MS) return null;
    }
    return null;
  }
  const limit = after + 400 * DAY_MS;
  let seen = 0;
  for (let day = startOfUtcDay(startMs); day < limit; day += DAY_MS) {
    if (!matches(rule, startMs, day)) continue;
    seen += 1;
    if (rule.count != null && seen > rule.count) return null;
    const instant = atTimeOf(day, startMs);
    if (instant >= after && (rule.untilMs == null || instant <= rule.untilMs)) {
      return new Date(instant).toISOString();
    }
  }
  return null;
}

function atTimeOf(dayUtc: number, dtstart: number): number {
  const src = new Date(dtstart);
  const day = new Date(dayUtc);
  return Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    src.getUTCHours(),
    src.getUTCMinutes(),
    src.getUTCSeconds(),
    src.getUTCMilliseconds(),
  );
}

function matches(rule: ParsedRule, dtstart: number, cursor: number): boolean {
  if (cursor < startOfUtcDay(dtstart) && rule.freq !== "DAILY") return false;
  if (cursor + DAY_MS <= dtstart) return false;
  if (rule.untilMs != null && cursor > rule.untilMs) return false;
  if (rule.freq === "DAILY") {
    const diff = Math.round((startOfUtcDay(cursor) - startOfUtcDay(dtstart)) / DAY_MS);
    if (diff < 0 || diff % rule.interval !== 0) return false;
    if (rule.count != null && diff / rule.interval >= rule.count) return false;
    return true;
  }
  const weekday = new Date(cursor).getUTCDay();
  const days = rule.byDay ?? [new Date(dtstart).getUTCDay()];
  if (!days.includes(weekday)) return false;
  const weeks = weekIndex(cursor) - weekIndex(dtstart);
  if (weeks < 0 || weeks % rule.interval !== 0) return false;
  if (rule.count != null) {
    let seen = 0;
    for (let day = startOfUtcDay(dtstart); day <= cursor; day += DAY_MS) {
      const wd = new Date(day).getUTCDay();
      if (!days.includes(wd)) continue;
      const w = weekIndex(day) - weekIndex(dtstart);
      if (w >= 0 && w % rule.interval === 0) seen += 1;
      if (seen > rule.count) return false;
    }
    if (seen > rule.count) return false;
  }
  return true;
}

function weekIndex(ms: number): number {
  return Math.floor((Math.floor(ms / DAY_MS) + 4) / 7);
}

function startOfUtcDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const mins = d.getUTCMinutes();
  const secs = d.getUTCSeconds();
  const msLeft = d.getUTCMilliseconds();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  d.setUTCHours(hours, mins, secs, msLeft);
  return d.getTime();
}

function addYears(ms: number, years: number): number {
  return addMonths(ms, years * 12);
}

function cloneState(state: SyncState): SyncState {
  return {
    items: state.items.map((it) => ({ ...it, exceptions: [...it.exceptions] })),
    links: state.links.map((l) => ({ ...l })),
  };
}
