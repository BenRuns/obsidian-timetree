process.env.TZ = "Asia/Tokyo";

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  planConversion,
  applyChanges,
  reverse,
  wallTime,
  zonesIn,
} = require("../.test/convert.cjs");
const { TimeTreeClient } = require("../.test/core.cjs");

const LA = "America/Los_Angeles",
  TYO = "Asia/Tokyo";
const cal = { id: 1, name: "Family" };
const at = (s) => Date.parse(s);
const ev = (o) => ({
  uuid: "u",
  title: "T",
  all_day: false,
  start_timezone: LA,
  end_timezone: LA,
  start_at: at("2027-01-08T09:00-08:00"),
  end_at: at("2027-01-08T10:30-08:00"),
  ...o,
});
const plan = (events, o = {}) =>
  planConversion([{ calendar: cal, events }], {
    from: LA,
    to: TYO,
    firstDay: "2027-01-01",
    lastDay: "2027-12-31",
    ...o,
  });

test("9:00 Friday in Seattle becomes 9:00 Friday in Tokyo, winter and summer", () => {
  const summer = ev({
    start_at: at("2027-07-09T09:00-07:00"),
    end_at: at("2027-07-09T10:30-07:00"),
  });
  const { changes } = plan([ev({}), summer]);
  assert.equal(wallTime(changes[0].before.start_at, TYO), "2027-01-09 02:00");
  assert.equal(changes[0].after.start_at, at("2027-01-08T09:00+09:00"));
  assert.equal(changes[0].after.end_at, at("2027-01-08T10:30+09:00"));
  assert.equal(changes[1].after.start_at, at("2027-07-09T09:00+09:00"));
  assert.equal(changes[0].after.start_timezone, TYO);
});

test("the range uses the originally entered date and includes both ends", () => {
  const late = ev({ start_at: at("2027-01-08T23:00-08:00"), end_at: at("2027-01-08T23:30-08:00") });
  assert.equal(plan([late], { firstDay: "2027-01-08", lastDay: "2027-01-08" }).changes.length, 1);
  assert.equal(plan([late], { firstDay: "2027-01-09", lastDay: "2027-01-09" }).changes.length, 0);
});

test("all-day, memo, deleted and other-timezone entries are left out; flights are skipped with a reason", () => {
  const { changes, skipped } = plan([
    ev({ all_day: true }),
    ev({ category: 2 }),
    ev({ deactivated_at: 1 }),
    ev({ start_timezone: TYO, end_timezone: TYO }),
    ev({ title: "Flight", end_timezone: TYO }),
  ]);
  assert.equal(changes.length, 0);
  assert.deepEqual(skipped, [
    { title: "Flight", reason: "starts and ends in different timezones" },
  ]);
});

test("a repeating series moves its skipped dates and end, across a clock change", () => {
  const { changes } = plan([
    ev({
      start_at: at("2026-11-06T09:00-08:00"),
      end_at: at("2026-11-06T10:00-08:00"),
      recurrences: [
        "RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270604T160000Z",
        "EXDATE:20270115T170000Z,20270402T160000Z",
      ],
    }),
  ]);
  assert.equal(changes[0].repeats, true);
  assert.deepEqual(changes[0].after.recurrences, [
    "RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20270604T000000Z",
    "EXDATE:20270115T000000Z,20270402T000000Z",
  ]);
  const dateOnly = plan([ev({ recurrences: ["RRULE:FREQ=DAILY;UNTIL=20270110"] })]).changes[0];
  assert.deepEqual(dateOnly.after.recurrences, ["RRULE:FREQ=DAILY;UNTIL=20270110"]);
});

test("a series is included only if a repeat falls in the range; odd rules are skipped", () => {
  const weekly = ev({
    start_at: at("2025-01-03T09:00-08:00"),
    end_at: at("2025-01-03T10:00-08:00"),
    recurrences: ["RRULE:FREQ=WEEKLY"],
  });
  assert.equal(plan([weekly]).changes.length, 1);
  assert.equal(plan([{ ...weekly, recurrences: ["RRULE:FREQ=WEEKLY;COUNT=3"] }]).changes.length, 0);
  assert.equal(plan([{ ...weekly, recurrences: ["RRULE:FREQ=HOURLY"] }]).skipped.length, 1);
  assert.equal(
    plan([{ ...weekly, recurrences: ["RRULE:FREQ=WEEKLY", "EXDATE;TZID=X:20270108T090000"] }])
      .skipped.length,
    1,
  );
});

test("bad options are refused", () => {
  assert.throws(() => plan([], { to: LA }), /same/);
  assert.throws(() => plan([], { to: "Mars/Base" }), /timezone/);
  assert.throws(() => plan([], { firstDay: "2028-01-01" }), /range/);
  assert.throws(() => plan([], { firstDay: "" }), /range/);
});

test("zones are counted from timed events", () => {
  assert.deepEqual(
    zonesIn([
      ev({}),
      ev({}),
      ev({ start_timezone: TYO }),
      ev({ all_day: true, start_timezone: "UTC" }),
    ]),
    [
      { zone: LA, count: 2 },
      { zone: TYO, count: 1 },
    ],
  );
});

/** Fake TimeTree server behind the real client. */
function server(events, { failOn, staleCsrf } = {}) {
  const db = Object.fromEntries(events.map((e) => [e.uuid, e]));
  const puts = [];
  let token = staleCsrf ? "old" : "good";
  const http = async (req) => {
    const ok = (b, status = 200) => ({
      status,
      headers: {},
      text: typeof b === "string" ? b : JSON.stringify(b),
    });
    if (req.url === "https://timetreeapp.com/calendars") {
      const page = ok(`<meta name="csrf-token" content="${token}" />`);
      token = "good";
      return page;
    }
    const uuid = req.url.split("/").pop();
    if (req.method === "PUT") {
      if (req.headers["X-CSRF-Token"] !== "good") return ok({ error: { code: -1 } }, 422);
      if (uuid === failOn) return ok({}, 500);
      const { silent, ...fields } = JSON.parse(req.body);
      puts.push({ uuid, fields });
      Object.assign(db[uuid], fields);
    }
    return ok({ event: db[uuid] });
  };
  return { db, puts, client: new TimeTreeClient(http, "s", () => {}) };
}

test("convert sends only time fields, and undo restores the original exactly", async () => {
  const original = ev({
    uuid: "a",
    note: "keep",
    attendees: [1],
    recurrences: ["RRULE:FREQ=WEEKLY", "EXDATE:20270115T170000Z"],
  });
  const s = server([structuredClone(original)], { staleCsrf: true });
  const { changes } = plan([original]);
  const r = await applyChanges(s.client, changes);
  assert.deepEqual([r.done.length, r.error], [1, null]);
  assert.deepEqual(Object.keys(s.puts[0].fields).sort(), [
    "end_at",
    "end_timezone",
    "recurrences",
    "start_at",
    "start_timezone",
  ]);
  assert.equal(s.db.a.start_at, at("2027-01-08T09:00+09:00"));
  const u = await applyChanges(s.client, reverse(changes));
  assert.equal(u.done.length, 1);
  assert.deepEqual(s.db.a, original);
});

test("entries edited since the preview are left alone, and a failure stops the run", async () => {
  const events = ["a", "b", "c"].map((uuid) => ev({ uuid, title: uuid }));
  const s = server(structuredClone(events), { failOn: "b" });
  const { changes } = plan(events);
  s.db.a.start_at += 1;
  const r = await applyChanges(s.client, changes);
  assert.deepEqual([r.done.length, r.stale.length], [0, 1]);
  assert.match(r.error, /"b".*500/);
  assert.equal(s.puts.length, 0);
});

test("created-before keeps only entries made before that day, and reports unknown dates", () => {
  const events = [
    ev({ title: "before", created_at: at("2026-03-11T23:59+09:00") }),
    ev({ title: "same day", created_at: at("2026-03-12T00:00+09:00") }),
    ev({ title: "unknown" }),
  ];
  const r = plan(events, { createdBefore: "2026-03-12" });
  assert.deepEqual(
    r.changes.map((c) => [c.title, c.createdAt]),
    [["before", events[0].created_at]],
  );
  assert.deepEqual(r.skipped, [{ title: "unknown", reason: "no created date" }]);
  assert.equal(plan(events, { createdBefore: "" }).changes.length, 3);
});

test("a signed-out page never replaces a working login; a valid renewed session does", async () => {
  for (const [renewed, valid] of [
    ["anon", false],
    ["fresh", true],
  ]) {
    const event = ev({ uuid: "a" });
    let saved = "mine",
      puts = 0;
    const http = async (req) => {
      const session = req.headers.Cookie.split("=")[1];
      if (req.url === "https://timetreeapp.com/calendars")
        return {
          status: 200,
          headers: { "set-cookie": `_session_id=${renewed}; path=/` },
          text: '<meta name="csrf-token" content="t" />',
        };
      if (session === "anon") return { status: 400, headers: {}, text: '{"error":{"code":-493}}' };
      if (req.method === "PUT") {
        assert.equal(session, "fresh");
        puts++;
        const { silent, ...fields } = JSON.parse(req.body);
        Object.assign(event, fields);
      }
      return { status: 200, headers: {}, text: JSON.stringify({ event, calendars: [] }) };
    };
    const client = new TimeTreeClient(http, "mine", (s) => (saved = s));
    const r = await applyChanges(client, plan([structuredClone(event)]).changes);
    assert.equal(saved, valid ? "fresh" : "mine");
    assert.equal(puts, valid ? 1 : 0);
    assert.equal(r.error === null, valid);
  }
});
