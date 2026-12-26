// Pure logic: no Obsidian imports, so it can be tested in Node.
import type { TimeFields } from "./convert";
import { expandRecurrence, parseRecurrence, stringRecurrences } from "./recurrence";

export interface TTCalendar {
  id: number;
  name: string;
  deactivated_at?: number | null;
}

export interface TTEvent {
  uuid: string;
  title: string;
  all_day: boolean;
  start_at: number;
  end_at: number;
  start_timezone?: string;
  end_timezone?: string;
  category?: number; // 2 = memo
  location?: string | null;
  url?: string | null;
  attachment?: { url?: string | null } | null;
  recurrences?: unknown[] | null;
  deactivated_at?: number | null;
  updated_at?: number;
  created_at?: number;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string | string[]>;
  text: string;
}
export type Http = (req: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}) => Promise<HttpResult>;

/** Every reply may carry an error instead of what was asked for. */
interface Reply {
  error?: { code?: number } | null;
}

export class SessionError extends Error {}

const BASE = "https://timetreeapp.com/api/v1";
const HEADERS = { "Content-Type": "application/json", "X-Timetreea": "web/2.1.0/en" };
const SESSION_REJECTED = -493;
const CSRF_REJECTED = -1;
const MAX_PAGES = 200;
/** Stands in for the session on phones that keep the cookie to themselves and send it for us. */
const DEVICE_SESSION = "kept-by-device";

const cookie = (session: string | null): Record<string, string> =>
  session && session !== DEVICE_SESSION ? { Cookie: `_session_id=${session}` } : {};

// Not crypto.randomUUID(): it can be missing in phone web views.
const randomId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

function sessionFrom(headers: HttpResult["headers"]): string | null {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "set-cookie") continue;
    const m = [value]
      .flat()
      .join("; ")
      .match(/_session_id=([^;,\s]+)/);
    if (m) return m[1];
  }
  return null;
}

/** TimeTree client (private web API). The only write is updateTimes(). */
export class TimeTreeClient {
  private csrf: string | null = null;

  constructor(
    private http: Http,
    public session: string | null,
    private onSession: (s: string | null) => void,
  ) {}

  private setSession(s: string | null) {
    this.session = s;
    this.csrf = null;
    this.onSession(s);
  }

  signOut() {
    this.setSession(null);
  }

  async login(email: string, password: string): Promise<void> {
    const res = await this.http({
      url: `${BASE}/auth/email/signin`,
      method: "PUT",
      headers: { ...HEADERS },
      body: JSON.stringify({ uid: email, password, uuid: randomId() }),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`sign-in was rejected (HTTP ${res.status}). Check your email and password.`);
    }
    const session = sessionFrom(res.headers);
    if (session) return this.setSession(session);
    if (!(await this.isSignedIn(DEVICE_SESSION)))
      throw new Error("signed in, but this device did not keep the TimeTree login.");
    this.setSession(DEVICE_SESSION);
  }

  private get<T>(path: string): Promise<T> {
    return this.send<T>("GET", path);
  }

  private async send<T>(method: string, path: string, payload?: unknown, retry = true): Promise<T> {
    if (!this.session) throw new SessionError("not signed in");
    const token: Record<string, string> =
      payload !== undefined ? { "X-CSRF-Token": await this.csrfToken() } : {};
    const res = await this.http({
      url: `${BASE}${path}`,
      method,
      headers: {
        ...HEADERS,
        ...cookie(this.session),
        ...token,
      },
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
    });
    let body: (T & Reply) | null = null;
    try {
      body = JSON.parse(res.text) as T & Reply;
    } catch {
      /* handled below */
    }
    if (res.status === 401 || body?.error?.code === SESSION_REJECTED) {
      this.setSession(null);
      throw new SessionError("session expired");
    }
    if (body?.error?.code === CSRF_REJECTED && payload !== undefined && retry) {
      // Rejected before it was applied, so one retry with a fresh token is safe.
      this.csrf = null;
      return this.send<T>(method, path, payload, false);
    }
    if (res.status < 200 || res.status >= 300 || !body)
      throw new Error(`TimeTree returned HTTP ${res.status}`);
    const renewed = sessionFrom(res.headers);
    if (renewed && renewed !== this.session) this.setSession(renewed);
    return body;
  }

  /** The web app embeds the write token in its page; it belongs to the session. */
  private async csrfToken(): Promise<string> {
    if (this.csrf) return this.csrf;
    const res = await this.http({
      // Not "/": that redirects, which can lose the cookie and yield a signed-out page.
      url: "https://timetreeapp.com/calendars",
      method: "GET",
      headers: cookie(this.session),
    });
    const renewed = sessionFrom(res.headers);
    if (renewed && renewed !== this.session) {
      // TimeTree gives signed-out visitors a new session too. Keep ours unless the new one works.
      if (!(await this.isSignedIn(renewed)))
        throw new Error("TimeTree did not accept the login for editing. Nothing was changed.");
      this.setSession(renewed);
    }
    const m = res.text.match(/<meta\s+name="csrf-token"\s+content="([^"]+)"/i);
    if (!m) throw new Error("could not get permission to edit (no CSRF token)");
    this.csrf = m[1];
    return m[1];
  }

  private async isSignedIn(session: string): Promise<boolean> {
    const res = await this.http({
      url: `${BASE}/calendars?since=0`,
      method: "GET",
      headers: { ...HEADERS, ...cookie(session) },
    });
    return res.status === 200;
  }

  private eventPath(calendarId: number, uuid: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(uuid)) throw new Error("invalid event id");
    return `/calendar/${Number(calendarId)}/event/${uuid}`;
  }

  async event(calendarId: number, uuid: string): Promise<TTEvent> {
    const body = await this.get<{ event?: TTEvent }>(this.eventPath(calendarId, uuid));
    if (!body.event) throw new Error("unexpected event format");
    return body.event;
  }

  /** Sends only time fields, so titles, notes, attendees and links are not touched. */
  async updateTimes(calendarId: number, uuid: string, fields: TimeFields): Promise<TTEvent> {
    return (
      await this.send<{ event: TTEvent }>("PUT", this.eventPath(calendarId, uuid), {
        ...fields,
        silent: true,
      })
    ).event;
  }

  async calendars(): Promise<TTCalendar[]> {
    const body = await this.get<{ calendars?: TTCalendar[] }>("/calendars?since=0");
    if (!Array.isArray(body.calendars)) throw new Error("unexpected calendar list format");
    return body.calendars.filter((c) => !c.deactivated_at);
  }

  /** All pages, or an error: a partial list would look like deleted events. */
  async events(calendarId: number): Promise<TTEvent[]> {
    const byId = new Map<string, TTEvent>();
    const seen = new Set<number>([0]);
    let since = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.get<{ events?: TTEvent[]; chunk?: boolean; since?: number }>(
        `/calendar/${Number(calendarId)}/events/sync?since=${since}`,
      );
      if (!Array.isArray(body.events)) throw new Error("unexpected event list format");
      for (const e of body.events) {
        const known = byId.get(e.uuid);
        if (!known || (e.updated_at ?? 0) >= (known.updated_at ?? 0)) byId.set(e.uuid, e);
      }
      if (!body.chunk) return [...byId.values()];
      // The cursor may move in either direction; only a repeat means we are stuck.
      if (typeof body.since !== "number" || seen.has(body.since))
        throw new Error("event paging got stuck");
      since = body.since;
      seen.add(since);
    }
    throw new Error("too many event pages");
  }
}

// ── Days ─────────────────────────────────────────────────────────────────────

const DAY = 86400000;
const pad = (n: number) => String(n).padStart(2, "0");
const localKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const utcKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const keyMs = (key: string) => Date.parse(`${key}T00:00:00Z`);
const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** Consecutive YYYY-MM-DD keys around the local day containing `now`. */
export function dayRange(now: number, back: number, ahead: number): string[] {
  const today = keyMs(localKey(now));
  return Array.from({ length: back + ahead + 1 }, (_, i) => utcKey(today + (i - back) * DAY));
}

interface Entry {
  order: number;
  line: string;
}

/** Make text from shared calendars inert inside a one-line Markdown list item. */
export function clean(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>#|$~=%^]/g, "\\$&");
}

function describe(e: TTEvent, calendar: string): string {
  let out = clean(e.title || "(untitled)");
  if (e.location?.trim()) out += ` (${clean(e.location)})`;
  const url = e.attachment?.url || e.url;
  if (url && /^https?:\/\/[^\s<>]+$/i.test(url))
    out += ` [link](<${url.replace(/%%/g, "%25%25")}>)`;
  return `${out} · ${clean(calendar)}`;
}

/** Group events into lines per day. Days without events map to an empty array. */
export function buildDays(
  sources: { calendar: TTCalendar; events: TTEvent[] }[],
  days: string[],
): { days: Map<string, string[]>; unexpanded: string[] } {
  const entries = new Map<string, Entry[]>(days.map((d) => [d, []]));
  const unexpanded: string[] = [];
  const first = days[0];
  const last = days[days.length - 1];

  for (const { calendar, events } of sources) {
    for (const e of events) {
      if (e.deactivated_at || e.category === 2) continue;
      const length = Math.max(0, e.end_at - e.start_at);
      let starts = [e.start_at];
      const lines = stringRecurrences(e.recurrences);
      if (lines.length) {
        const rule = parseRecurrence(lines);
        if (rule) {
          starts = expandRecurrence(rule, {
            start: e.start_at,
            timeZone: e.all_day ? "UTC" : e.start_timezone,
            windowStart: keyMs(first) - length - DAY,
            windowEnd: keyMs(last) + 2 * DAY,
            maxOccurrences: 5000,
          }).occurrences;
        } else {
          unexpanded.push(e.title);
        }
      }

      const text = describe(e, calendar.name);
      for (const start of starts) {
        const end = start + length;
        // All-day events are UTC midnights with an inclusive end day.
        const from = e.all_day ? utcKey(start) : localKey(start);
        // An event ending exactly at midnight does not touch the next day.
        const to = e.all_day ? utcKey(end) : localKey(end > start ? end - 1 : end);
        const stop = to < last ? to : last;
        for (let k = from > first ? from : first; k <= stop; k = utcKey(keyMs(k) + DAY)) {
          let when: string;
          let order = -1;
          if (e.all_day || (k !== from && k !== to)) when = "All day";
          else if (from === to) {
            when = length ? `${clock(start)}–${clock(end)}` : clock(start);
            order = start;
          } else if (k === from) {
            when = `From ${clock(start)}`;
            order = start;
          } else when = `Until ${clock(end)}`;
          entries.get(k)?.push({ order, line: `- **${when}** ${text}` });
        }
      }
    }
  }

  const result = new Map<string, string[]>();
  for (const [day, list] of entries) {
    list.sort((a, b) => a.order - b.order || (a.line < b.line ? -1 : a.line > b.line ? 1 : 0));
    result.set(
      day,
      list.map((x) => x.line),
    );
  }
  return { days: result, unexpanded };
}

// ── Managed section ──────────────────────────────────────────────────────────

export const START = "%% timetree:start %%";
export const END = "%% timetree:end %%";

/**
 * Replace only the text between our markers. Returns null when the markers are damaged,
 * so the caller leaves the note alone.
 */
export function updateSection(note: string, lines: string[], heading: string): string | null {
  const starts = note.split(START).length - 1;
  const ends = note.split(END).length - 1;
  const body = [
    START,
    ...(heading ? [heading, ""] : []),
    ...(lines.length ? lines : ["No events."]),
    "",
    END,
  ].join("\n");

  if (starts === 0 && ends === 0) {
    if (!lines.length) return note;
    const gap = !note ? "" : note.endsWith("\n\n") ? "" : note.endsWith("\n") ? "\n" : "\n\n";
    return `${note}${gap}${body}\n`;
  }
  const a = note.indexOf(START);
  const b = note.indexOf(END);
  if (starts !== 1 || ends !== 1 || b < a) return null;
  return note.slice(0, a) + body + note.slice(b + END.length);
}
