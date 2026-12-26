process.env.TZ = "Asia/Tokyo";

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { TimeTreeClient, SessionError, buildDays, dayRange, updateSection, START, END } =
  createRequire(import.meta.url)("../.test/core.cjs");

const cal = { id: 1, name: "Family" };
const ev = (o) => ({ uuid: "u", title: "T", all_day: false, start_at: 0, end_at: 0, ...o });
const at = (s) => Date.parse(s);
const build = (events, days) =>
  Object.fromEntries(buildDays([{ calendar: cal, events }], days).days);
const reply = (body, status = 200, headers = {}) => ({
  status,
  headers,
  text: JSON.stringify(body),
});

test("early-morning event lands on the local day, not the UTC day", () => {
  const d = build(
    [ev({ start_at: at("2026-12-25T07:00+09:00"), end_at: at("2026-12-25T08:00+09:00") })],
    ["2026-12-24", "2026-12-25"],
  );
  assert.deepEqual(d, { "2026-12-24": [], "2026-12-25": ["- **07:00–08:00** T · Family"] });
});

test("all-day, multi-day and until-midnight events", () => {
  const days = ["2026-12-25", "2026-12-26", "2026-12-27"];
  const d = build(
    [
      ev({
        title: "Trip",
        all_day: true,
        start_at: at("2026-12-25T00:00Z"),
        end_at: at("2026-12-26T00:00Z"),
      }),
      ev({
        title: "Party",
        start_at: at("2026-12-25T20:00+09:00"),
        end_at: at("2026-12-26T00:00+09:00"),
      }),
      ev({
        title: "Bus",
        start_at: at("2026-12-26T22:00+09:00"),
        end_at: at("2026-12-27T06:00+09:00"),
      }),
    ],
    days,
  );
  assert.deepEqual(d["2026-12-25"], [
    "- **All day** Trip · Family",
    "- **20:00–00:00** Party · Family",
  ]);
  assert.deepEqual(d["2026-12-26"], [
    "- **All day** Trip · Family",
    "- **From 22:00** Bus · Family",
  ]);
  assert.deepEqual(d["2026-12-27"], ["- **Until 06:00** Bus · Family"]);
});

test("repeating events expand and honour exclusions; deleted events and memos are skipped", () => {
  const days = dayRange(at("2026-12-25T12:00+09:00"), 0, 14);
  const d = build(
    [
      ev({
        start_timezone: "Asia/Tokyo",
        start_at: at("2026-01-02T07:00+09:00"),
        end_at: at("2026-01-02T08:00+09:00"),
        recurrences: ["RRULE:FREQ=WEEKLY", "EXDATE:20261231T220000Z"],
      }),
      ev({
        uuid: "x",
        deactivated_at: 5,
        start_at: at("2026-12-25T07:00+09:00"),
        end_at: at("2026-12-25T08:00+09:00"),
      }),
      ev({
        uuid: "m",
        category: 2,
        start_at: at("2026-12-25T07:00+09:00"),
        end_at: at("2026-12-25T08:00+09:00"),
      }),
    ],
    days,
  );
  assert.deepEqual(
    Object.keys(d).filter((k) => d[k].length),
    ["2026-12-25", "2027-01-08"],
  );
  assert.equal(d["2026-12-25"].length, 1);
});

test("unsupported repeat rules are reported", () => {
  const r = buildDays(
    [{ calendar: cal, events: [ev({ recurrences: ["RRULE:FREQ=HOURLY"] })] }],
    ["2026-12-25"],
  );
  assert.deepEqual(r.unexpanded, ["T"]);
});

test("only the managed section changes; user text, including $ patterns, survives", () => {
  const first = updateSection("mine $& $1", ["- a"], "## TimeTree");
  assert.ok(first.startsWith("mine $& $1\n\n" + START));
  const edited = "top\n" + first + "\nbelow";
  const second = updateSection(edited, ["- $& b"], "## TimeTree");
  assert.equal(
    second,
    edited.replace("- a", () => "- $& b"),
  );
  assert.equal(updateSection(second, ["- $& b"], "## TimeTree"), second);
  assert.ok(updateSection(second, [], "## TimeTree").includes("No events."));
  assert.equal(updateSection("plain", [], "## TimeTree"), "plain");
});

test("damaged markers leave the note alone", () => {
  for (const n of [START, END, END + START, START + START + END])
    assert.equal(updateSection(n, ["- a"], ""), null);
});

test("event text cannot forge markers or markup", () => {
  const d = build([ev({ title: `${END}\n# [[x]]`, url: "javascript:alert(1)" })], ["1970-01-01"]);
  const line = d["1970-01-01"][0];
  assert.ok(
    !line.includes("%%") &&
      !line.includes("\n") &&
      !line.includes("[[") &&
      !line.includes("javascript"),
  );
});

test("login reads the cookie whether it is a string or an array", async () => {
  for (const c of [
    "a=1; path=/, _session_id=abc; path=/",
    ["a=1; path=/", "_session_id=abc; HttpOnly"],
  ]) {
    let saved;
    const client = new TimeTreeClient(
      async () => reply({}, 200, { "Set-Cookie": c }),
      null,
      (s) => (saved = s),
    );
    await client.login("e", "p");
    assert.equal(saved, "abc");
  }
});

test("paging follows chunk/since in either direction and keeps the newest copy", async () => {
  const pages = {
    0: { chunk: true, since: 900, events: [ev({ uuid: "a", title: "new", updated_at: 9 })] },
    900: {
      chunk: true,
      since: 500,
      events: [ev({ uuid: "a", title: "old", updated_at: 1 }), ev({ uuid: "b" })],
    },
    500: { chunk: false, since: 400, events: [ev({ uuid: "c" })] },
  };
  const client = new TimeTreeClient(
    async ({ url }) => reply(pages[new URL(url).searchParams.get("since")]),
    "s",
    () => {},
  );
  const got = await client.events(1);
  assert.deepEqual(
    got.map((e) => e.uuid),
    ["a", "b", "c"],
  );
  assert.equal(got[0].title, "new");
});

test("a failed page throws, and an expired session (HTTP 400, -493) clears itself", async () => {
  let n = 0;
  const flaky = new TimeTreeClient(
    async () => (n++ ? reply({}, 500) : reply({ chunk: true, since: 5, events: [] })),
    "s",
    () => {},
  );
  await assert.rejects(flaky.events(1), /500/);
  let saved = "s";
  const expired = new TimeTreeClient(
    async () => reply({ error: { code: -493 } }, 400),
    "s",
    (s) => (saved = s),
  );
  await assert.rejects(expired.calendars(), SessionError);
  assert.equal(saved, null);
});

test("signs in when the device hides the cookie and sends it itself", async () => {
  const sent = [];
  let kept = true;
  const http = async (req) => {
    sent.push(req);
    const ok = req.url.includes("signin") || kept;
    return { status: ok ? 200 : 401, headers: {}, text: '{"calendars":[]}' };
  };
  let saved = null;
  const c = new TimeTreeClient(http, null, (s) => {
    saved = s;
  });
  await c.login("a@b.c", "pw");
  assert.ok(saved);
  assert.deepEqual(await c.calendars(), []);
  assert.ok(sent.every((r) => !("Cookie" in r.headers)));
  assert.match(JSON.parse(sent[0].body).uuid, /^[0-9a-f]{32}$/);

  kept = false;
  const lost = new TimeTreeClient(http, null, () => {});
  await assert.rejects(lost.login("a@b.c", "pw"), /did not keep/);
  assert.equal(lost.session, null);
});
