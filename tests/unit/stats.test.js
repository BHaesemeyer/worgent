import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

const PLAYER = "0123456789abcdef0123456789abcdef";
const TODAY = Math.floor((Date.now() - Date.UTC(2025, 0, 1)) / 86400000);
const WON = ["won", 20, 3, 1200];
const FINISHED = [WON, WON, ["forfeited", 70, 2, 0], WON, WON];

let sqlite, env, worker;

// The parts of Cloudflare's D1 API that worker/stats.js uses.
function fakeD1(db) {
  const prepare = (sql, args = []) => ({
    bind: (...values) => prepare(sql, values),
    run: async () => { db.prepare(sql).run(...args); },
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { prepare, batch: async (statements) => statements.map((s) => s.all()) };
}

beforeEach(async () => {
  sqlite = new DatabaseSync(":memory:");
  env = { DB: fakeD1(sqlite), STATS_KEY: "test-key" };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  // A fresh copy each time, because the module remembers that the table exists.
  worker = await import(`../../worker/stats.js?${Math.random()}`);
});

async function track(fields, country = "US") {
  const request = new Request("https://worgent.test/api/track", {
    method: "POST",
    body: JSON.stringify({
      playerId: PLAYER, idSaved: false, mode: "daily", dayIdx: TODAY, session: 0,
      rounds: [["started", 0, 0, 0]], shared: false, expert: false, ...fields,
    }),
  });
  Object.defineProperty(request, "cf", { value: { country, isEUCountry: country === "FR" ? "1" : undefined } });
  const pending = [];
  const res = await worker.handleTrack(request, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return { status: res.status, data: res.ok ? await res.json() : null };
}

async function stats(query, password = "test-key") {
  const request = new Request("https://worgent.test/stats?" + query, {
    headers: { authorization: "Basic " + btoa("me:" + password) },
  });
  const res = await worker.handleStats(request, env, { waitUntil: () => {} });
  return { status: res.status, html: await res.text() };
}

const games = () => sqlite.prepare("SELECT * FROM games ORDER BY player_id").all();

test("a game is one row that only moves forward", async () => {
  await track({});
  await track({ rounds: FINISHED });
  await track({ rounds: FINISHED, shared: true });
  await track({}); // a late copy of the first snapshot
  assert.equal(games().length, 1);
  assert.equal(games()[0].progress, 10);
  assert.equal(games()[0].shared, 1);
  assert.equal(games()[0].expert, 0);
});

test("players in the EU get no saved id", async () => {
  assert.equal((await track({})).data.saveId, true);
  assert.equal((await track({}, "FR")).data.saveId, false);
  assert.equal((await track({}, "NO")).data.saveId, false);
  assert.deepEqual(games().map((g) => g.player_id), [PLAYER, "anon-" + PLAYER]);
  // An id saved before travelling to the EU is dropped, not recorded.
  assert.equal((await track({ idSaved: true, mode: "freeplay" }, "FR")).data.saveId, false);
  assert.equal(games().length, 2);
});

test("bad snapshots are refused", async () => {
  for (const bad of [
    { playerId: "<script>" }, { mode: "x" }, { dayIdx: TODAY + 5 }, { rounds: [] },
    { rounds: [["won", 1, 1, 5000]] }, { rounds: [["started", 0, 0, 0], WON] },
  ]) assert.equal((await track(bad)).status, 400);
});

test("scores are shown for casual and expert separately, never mixed", async () => {
  await track({ expert: true, rounds: FINISHED });
  const casual = [WON, WON, WON, WON, WON].map((r) => ["won", r[1], r[2], 1800]);
  await track({ playerId: PLAYER.replace("0", "f"), rounds: casual });
  const all = (await stats("")).html;
  assert.match(all, /1 Expert, 1 Casual/);
  assert.doesNotMatch(all, /Avg score|Average score/);
  assert.match((await stats("style=expert")).html, /Average score<\/span><b>4,800</);
  assert.match((await stats("style=casual")).html, /Average score<\/span><b>9,000</);
});

test("a database from before the expert column is upgraded, keeping its games", async () => {
  sqlite.exec(`CREATE TABLE games (site TEXT NOT NULL, mode TEXT NOT NULL, day_idx INTEGER NOT NULL,
    player_id TEXT NOT NULL, session INTEGER NOT NULL, progress INTEGER NOT NULL, rounds TEXT NOT NULL,
    shared INTEGER NOT NULL, PRIMARY KEY (site, mode, day_idx, player_id, session)) WITHOUT ROWID`);
  sqlite.prepare("INSERT INTO games VALUES ('worgent.test', 'daily', ?, 'old', 0, 10, ?, 0)")
    .run(TODAY, JSON.stringify(FINISHED));
  await track({ expert: true });
  assert.deepEqual(games().map((g) => g.expert), [1, null]);
  assert.match((await stats("")).html, /Players<\/span><b>2</);
  assert.match((await stats("style=expert")).html, /Players<\/span><b>1</);
});

test("the stats page needs the password", async () => {
  assert.equal((await stats("", "wrong")).status, 401);
  delete env.STATS_KEY;
  assert.equal((await stats("")).status, 404);
});
