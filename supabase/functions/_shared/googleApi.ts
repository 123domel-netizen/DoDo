import { isRevokedGoogleGrant } from "./googleToken.ts";
import {
  googleAllDayToIso,
  needsRemoteNextInstance,
  readGoogleEventIdentity,
  type GEvent,
} from "./googleSyncRules.ts";

const CAL = "https://www.googleapis.com/calendar/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export class GoogleHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function googleFetch(
  token: string,
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (init?.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(url, { ...init, headers });
  if (res.status === 429 || res.status === 403) {
    throw new GoogleHttpError(await res.text(), res.status);
  }
  return res;
}

export function calendarUrl(path: string): string {
  return `${CAL}${path}`;
}

export async function refreshAccessToken(refreshToken: string): Promise<{
  accessToken: string;
  expiresAt: string;
}> {
  const body = new URLSearchParams({
    client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "",
    client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    if (isRevokedGoogleGrant(res.status, text)) throw new Error("reconnect_required");
    throw new GoogleHttpError(text, res.status);
  }
  const json = await res.json();
  return {
    accessToken: json.access_token as string,
    expiresAt: new Date(Date.now() + Number(json.expires_in ?? 3600) * 1000).toISOString(),
  };
}

export async function exchangeAuthCode(
  code: string,
  redirectUri: string,
): Promise<{ refreshToken: string; accessToken: string; expiresAt: string }> {
  const body = new URLSearchParams({
    client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "",
    client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
    code,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new GoogleHttpError(await res.text(), res.status);
  const json = await res.json();
  if (!json.refresh_token) throw new Error("Google nie zwrócił refresh tokenu");
  return {
    refreshToken: json.refresh_token as string,
    accessToken: json.access_token as string,
    expiresAt: new Date(Date.now() + Number(json.expires_in ?? 3600) * 1000).toISOString(),
  };
}

export async function fetchGoogleEmail(token: string): Promise<string> {
  const res = await googleFetch(token, "https://www.googleapis.com/oauth2/v2/userinfo");
  if (!res.ok) return "";
  const json = await res.json();
  return typeof json.email === "string" ? json.email : "";
}

type RawWhen = { date?: string; dateTime?: string };
type RawEvent = {
  id?: string;
  iCalUID?: string;
  etag?: string;
  status?: string;
  eventType?: string;
  recurringEventId?: string;
  summary?: string;
  description?: string;
  start?: RawWhen;
  end?: RawWhen;
  recurrence?: string[];
  updated?: string;
  originalStartTime?: RawWhen;
  extendedProperties?: { private?: Record<string, string> };
  organizer?: { self?: boolean };
  creator?: { self?: boolean };
  attendees?: { self?: boolean; responseStatus?: string }[];
};

function whenToIso(when: RawWhen | undefined, endExclusive: RawWhen | undefined, allDay: boolean): {
  start: string;
  end: string;
} | null {
  if (allDay && when?.date) {
    const end = endExclusive?.date ?? when.date;
    return googleAllDayToIso(when.date, end);
  }
  if (when?.dateTime && endExclusive?.dateTime) {
    return { start: new Date(when.dateTime).toISOString(), end: new Date(endExclusive.dateTime).toISOString() };
  }
  return null;
}

export function rawEventToGEvent(raw: RawEvent): GEvent | null {
  if (!raw.id) return null;
  const allDay = Boolean(raw.start?.date);
  const range = whenToIso(raw.start, raw.end, allDay);
  if (!range) return null;
  const original = raw.originalStartTime
    ? whenToIso(raw.originalStartTime, raw.originalStartTime, Boolean(raw.originalStartTime.date))
    : null;
  const identity = readGoogleEventIdentity(raw);
  return {
    id: raw.id,
    iCalUID: raw.iCalUID ?? null,
    etag: raw.etag ?? null,
    status: raw.status ?? "confirmed",
    eventType: raw.eventType ?? null,
    recurringEventId: raw.recurringEventId ?? null,
    summary: raw.summary ?? "",
    description: raw.description ?? "",
    start: range.start,
    end: range.end,
    allDay,
    recurrence: raw.recurrence ?? null,
    updated: raw.updated ?? null,
    private: raw.extendedProperties?.private ?? null,
    originalStart: original?.start ?? null,
    organizerSelf: identity.organizerSelf,
    creatorSelf: identity.creatorSelf,
    selfResponse: identity.selfResponse,
  };
}

export async function listCalendarEvents(
  token: string,
  opts: {
    pageToken?: string | null;
    syncToken?: string | null;
    timeMin?: string | null;
    timeMax?: string | null;
  },
): Promise<{ events: GEvent[]; nextPage: string | null; nextSync: string | null; reset: boolean }> {
  const params = new URLSearchParams({
    singleEvents: "false",
    showDeleted: "true",
    maxResults: "250",
  });
  if (opts.pageToken) params.set("pageToken", opts.pageToken);
  if (opts.syncToken && !opts.pageToken) params.set("syncToken", opts.syncToken);
  if (!opts.syncToken) {
    if (opts.timeMin) params.set("timeMin", opts.timeMin);
    if (opts.timeMax) params.set("timeMax", opts.timeMax);
  }
  const res = await googleFetch(token, calendarUrl(`/calendars/primary/events?${params}`));
  if (res.status === 410) return { events: [], nextPage: null, nextSync: null, reset: true };
  if (!res.ok) throw new GoogleHttpError(await res.text(), res.status);
  const json = await res.json();
  const events: GEvent[] = [];
  for (const raw of json.items ?? []) {
    const mapped = rawEventToGEvent(raw as RawEvent);
    if (mapped) events.push(mapped);
  }
  return {
    events,
    nextPage: (json.nextPageToken as string | undefined) ?? null,
    nextSync: (json.nextSyncToken as string | undefined) ?? null,
    reset: false,
  };
}

export async function fillNextInstances(token: string, events: GEvent[], now: string): Promise<GEvent[]> {
  const out: GEvent[] = [];
  for (const ev of events) {
    if (!needsRemoteNextInstance(ev.recurrence) || ev.recurringEventId) {
      out.push(ev);
      continue;
    }
    const params = new URLSearchParams({
      timeMin: now,
      maxResults: "1",
      showDeleted: "false",
    });
    let res: Response;
    try {
      res = await googleFetch(
        token,
        calendarUrl(`/calendars/primary/events/${encodeURIComponent(ev.id)}/instances?${params}`),
      );
    } catch {
      out.push(ev);
      continue;
    }
    if (!res.ok) {
      out.push(ev);
      continue;
    }
    const json = await res.json();
    const first = rawEventToGEvent((json.items ?? [])[0] ?? {});
    out.push(
      first
        ? { ...ev, nextInstanceStart: first.start, nextInstanceEnd: first.end }
        : ev,
    );
  }
  return out;
}

export async function searchByDodoItemId(token: string, itemId: string): Promise<GEvent | null> {
  const params = new URLSearchParams({
    privateExtendedProperty: `dodoItemId=${itemId}`,
    showDeleted: "true",
    maxResults: "2",
    singleEvents: "false",
  });
  const res = await googleFetch(token, calendarUrl(`/calendars/primary/events?${params}`));
  if (!res.ok) throw new GoogleHttpError(await res.text(), res.status);
  const json = await res.json();
  const items = (json.items ?? []) as RawEvent[];
  if (items.length > 1) throw new GoogleHttpError("duplicate dodoItemId", 409);
  return items[0] ? rawEventToGEvent(items[0]) : null;
}

export async function getEvent(token: string, eventId: string): Promise<GEvent | null> {
  const res = await googleFetch(
    token,
    calendarUrl(`/calendars/primary/events/${encodeURIComponent(eventId)}`),
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new GoogleHttpError(await res.text(), res.status);
  return rawEventToGEvent(await res.json());
}

export async function mutateEvent(
  token: string,
  method: "POST" | "PATCH" | "DELETE",
  eventId: string | null,
  body?: unknown,
): Promise<{ id: string; etag: string | null; status: number }> {
  const path = eventId
    ? `/calendars/primary/events/${encodeURIComponent(eventId)}`
    : "/calendars/primary/events";
  const res = await googleFetch(token, calendarUrl(path), {
    method,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (method === "DELETE") {
    return { id: eventId ?? "", etag: null, status: res.status };
  }
  if (res.status === 404 || res.status === 409) {
    return { id: eventId ?? "", etag: null, status: res.status };
  }
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 400 && /recurrence|rrule/i.test(text)) {
      throw new GoogleHttpError("rrule-rejected", 400);
    }
    throw new GoogleHttpError(text, res.status);
  }
  const json = await res.json();
  return { id: json.id as string, etag: (json.etag as string | undefined) ?? null, status: res.status };
}

export async function setupWatch(
  token: string,
  channelId: string,
  address: string,
  channelToken: string,
): Promise<{
  resourceId: string;
  expiration: string;
} | null> {
  const res = await googleFetch(token, calendarUrl("/calendars/primary/events/watch"), {
    method: "POST",
    body: JSON.stringify({ id: channelId, type: "web_hook", address, token: channelToken }),
  });
  if (!res.ok) return null;
  const json = await res.json();
  return {
    resourceId: json.resourceId as string,
    expiration: new Date(Number(json.expiration)).toISOString(),
  };
}
