// Pure logic for "keep the date and time, change the timezone".
import type { TTCalendar, TTEvent } from "./core";
import {
  expandRecurrence,
  formatterFor,
  formatUtcDateTime,
  fromLocal,
  parseRecurrence,
  stringRecurrences,
  toLocal,
} from "./recurrence";

/** The only fields a conversion ever sends to TimeTree. */
export interface TimeFields {
  start_at: number;
  end_at: number;
  start_timezone: string;
  end_timezone: string;
  recurrences?: string[];
}

export interface Change {
  calendar: TTCalendar;
  uuid: string;
  title: string;
  repeats: boolean;
  createdAt?: number;
  before: TimeFields;
  after: TimeFields;
}

export interface Skipped {
  title: string;
  reason: string;
}

export interface ConvertOptions {
  from: string;
  to: string;
  /** Inclusive YYYY-MM-DD dates, as originally entered (in the `from` timezone). */
  firstDay: string;
  lastDay: string;
  /** Only entries created before this YYYY-MM-DD day (in the `to` timezone). Empty = any. */
  createdBefore?: string;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function isTimeZone(zone: string): boolean {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** "YYYY-MM-DD HH:mm" on a clock in `zone`. */
export function wallTime(instant: number, zone: string): string {
  const l = toLocal(instant, formatterFor(zone));
  return `${pad(l.year, 4)}-${pad(l.month)}-${pad(l.day)} ${pad(l.hour)}:${pad(l.minute)}`;
}

/** The instant at which a clock in `to` shows what a clock in `from` shows at `instant`. */
export function moveZone(instant: number, from: string, to: string): number {
  const local = toLocal(instant, formatterFor(from));
  return fromLocal(local, local, formatterFor(to));
}

function dateValue(value: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!m) throw new Error(`unknown date ${value}`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

/**
 * Skipped dates and end times are stored as UTC instants, so they move with the series.
 * A date-only UNTIL is already a local day and stays. Throws on anything unfamiliar.
 */
export function moveRecurrences(lines: string[], from: string, to: string): string[] {
  const move = (v: string) => formatUtcDateTime(moveZone(dateValue(v), from, to));
  return lines.map((line) => {
    if (/^RRULE:/i.test(line)) {
      return line.replace(
        /(UNTIL=)([^;]+)/i,
        (_, key: string, v: string) => key + (/^\d{8}$/.test(v) ? v : move(v)),
      );
    }
    if (/^EXDATE:/i.test(line)) {
      return `EXDATE:${line
        .slice(7)
        .split(",")
        .filter(Boolean)
        .map((v) => move(v.trim()))
        .join(",")}`;
    }
    throw new Error(`unknown rule ${line}`);
  });
}

export function timeFields(e: TTEvent): TimeFields {
  const recurrences = stringRecurrences(e.recurrences);
  return {
    start_at: e.start_at,
    end_at: e.end_at,
    start_timezone: e.start_timezone ?? "",
    end_timezone: e.end_timezone ?? "",
    ...(recurrences.length && { recurrences }),
  };
}

export function sameTimes(a: TimeFields, b: TimeFields): boolean {
  const rules = (f: TimeFields) => [...(f.recurrences ?? [])].sort().join("\n");
  return (
    a.start_at === b.start_at &&
    a.end_at === b.end_at &&
    a.start_timezone === b.start_timezone &&
    a.end_timezone === b.end_timezone &&
    rules(a) === rules(b)
  );
}

const isTimed = (e: TTEvent) => !e.deactivated_at && !e.all_day && e.category !== 2;

/** Timezones used by timed events, most common first. */
export function zonesIn(events: TTEvent[]): { zone: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    if (isTimed(e) && e.start_timezone)
      counts.set(e.start_timezone, (counts.get(e.start_timezone) ?? 0) + 1);
  }
  return [...counts].map(([zone, count]) => ({ zone, count })).sort((a, b) => b.count - a.count);
}

export function planConversion(
  sources: { calendar: TTCalendar; events: TTEvent[] }[],
  { from, to, firstDay, lastDay, createdBefore }: ConvertOptions,
): { changes: Change[]; skipped: Skipped[] } {
  if (!isTimeZone(from) || !isTimeZone(to)) throw new Error("unknown timezone");
  if (from === to) throw new Error("the two timezones are the same");
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(firstDay) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(lastDay) ||
    firstDay > lastDay
  ) {
    throw new Error("check the date range");
  }

  const changes: Change[] = [];
  const skipped: Skipped[] = [];
  const inRange = (instant: number) => {
    const day = wallTime(instant, from).slice(0, 10);
    return day >= firstDay && day <= lastDay;
  };

  for (const { calendar, events } of sources) {
    for (const e of events) {
      if (!isTimed(e) || e.start_timezone !== from) continue;
      const before = timeFields(e);
      const skip = (reason: string) => skipped.push({ title: e.title, reason });

      const rule = before.recurrences ? parseRecurrence(before.recurrences) : null;
      if (before.recurrences && !rule) {
        skip("repeat rule not supported");
        continue;
      }
      const hit = rule
        ? expandRecurrence(rule, {
            start: e.start_at,
            timeZone: from,
            windowStart: Date.parse(`${firstDay}T00:00:00Z`) - 86400000,
            windowEnd: Date.parse(`${lastDay}T00:00:00Z`) + 2 * 86400000,
            maxOccurrences: 20000,
          }).occurrences.some(inRange)
        : inRange(e.start_at);
      if (!hit) continue;

      if (createdBefore) {
        if (!e.created_at) {
          skip("no created date");
          continue;
        }
        if (wallTime(e.created_at, to).slice(0, 10) >= createdBefore) continue;
      }
      // Usually a flight: each end is meant to be in its own place.
      if (before.end_timezone !== from) {
        skip("starts and ends in different timezones");
        continue;
      }
      try {
        const after: TimeFields = {
          start_at: moveZone(e.start_at, from, to),
          end_at: moveZone(e.end_at, from, to),
          start_timezone: to,
          end_timezone: to,
          ...(before.recurrences && { recurrences: moveRecurrences(before.recurrences, from, to) }),
        };
        // Hours skipped by a clock change cannot be kept.
        if (
          wallTime(after.start_at, to) !== wallTime(e.start_at, from) ||
          wallTime(after.end_at, to) !== wallTime(e.end_at, from) ||
          after.end_at < after.start_at
        ) {
          skip("that time does not exist in the new timezone");
          continue;
        }
        changes.push({
          calendar,
          uuid: e.uuid,
          title: e.title,
          repeats: !!rule,
          createdAt: e.created_at,
          before,
          after,
        });
      } catch (err) {
        skip((err as Error).message);
      }
    }
  }
  changes.sort((a, b) => a.before.start_at - b.before.start_at);
  return { changes, skipped };
}

export interface ApplyResult {
  done: Change[];
  stale: Change[];
  error: string | null;
}

export interface EventStore {
  event(calendarId: number, uuid: string): Promise<TTEvent>;
  updateTimes(calendarId: number, uuid: string, fields: TimeFields): Promise<TTEvent>;
}

/**
 * Apply changes one at a time. An event edited since the preview is left alone, and the
 * first failure stops the run (the caller hears how far it got).
 */
export async function applyChanges(
  store: EventStore,
  changes: Change[],
  onProgress: (done: number) => void = () => {},
  pause: () => Promise<void> = () => Promise.resolve(),
): Promise<ApplyResult> {
  const done: Change[] = [];
  const stale: Change[] = [];
  for (const change of changes) {
    try {
      const id = change.calendar.id;
      if (!sameTimes(timeFields(await store.event(id, change.uuid)), change.before)) {
        stale.push(change);
        continue;
      }
      await store.updateTimes(id, change.uuid, change.after);
      // Read it back rather than trusting the reply.
      if (!sameTimes(timeFields(await store.event(id, change.uuid)), change.after)) {
        return {
          done,
          stale,
          error: `"${change.title}" did not save as expected. Check it in TimeTree.`,
        };
      }
      done.push(change);
      onProgress(done.length);
    } catch (e) {
      return { done, stale, error: `stopped at "${change.title}": ${(e as Error).message}` };
    }
    await pause();
  }
  return { done, stale, error: null };
}

export const reverse = (changes: Change[]): Change[] =>
  changes.map((c) => ({ ...c, before: c.after, after: c.before }));
