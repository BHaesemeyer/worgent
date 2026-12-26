// Usage tracking and the private /stats page.
//
//   POST /api/track  The client sends a snapshot of the current game (see
//                    trackGame in public/index.html). Snapshots are
//                    idempotent: a repeat or late one changes nothing, and a
//                    lost one is healed by the next.
//
//   GET  /stats      Dashboard, behind HTTP Basic auth. The password is the
//                    STATS_KEY secret; the username is ignored. Until the
//                    secret is set, the page returns 404.
//
// Cost model: one D1 row per game, updated about 6 times as it is played.
// D1 bills per row, so the primary key doubles as the date index (WITHOUT
// ROWID, no secondary index) and the dashboard reads only the games in the
// chosen range, caching the result for a few minutes.
//
// Privacy: player_id is a random id the browser makes up. No IP address,
// user agent, or guessed words are stored. For players in the EU the browser
// is told not to save the id, so theirs lasts for one game and is stored with
// an "anon-" prefix: those games count, but not towards unique players.
// Keep public/privacy.html in step with any change here.

const ROUND_COUNT = 5;
const TOTAL_PROGRESS = ROUND_COUNT * 2;
const MAX_ROUND_SCORE = 2000;
// The clock keeps running while a tab is left open, so one forgotten tab
// could swamp an average. Cap each round's contribution.
const TIME_CAP_SECS = 600;
const EPOCH_UTC = Date.UTC(2025, 0, 1);
const DAY_MS = 86400000;
const MAX_BODY_CHARS = 2000;
const CACHE_SECS = 300;
const RANGES = [7, 30, 90];
// Casual counts guesses double and ignores time, so its scores can't be
// averaged with Expert's: "all" shows no scores.
const STYLES = {
  all: { label: "All", expert: null },
  casual: { label: "Casual", expert: 0 },
  expert: { label: "Expert", expert: 1 },
};
// EEA countries outside the EU, where the same consent rule applies.
const EEA_NON_EU = ["IS", "LI", "NO"];
const PLAYERS = "count(DISTINCT CASE WHEN player_id NOT LIKE 'anon-%' THEN player_id END) AS players";

const SCHEMA = `CREATE TABLE IF NOT EXISTS games (
  site TEXT NOT NULL,
  mode TEXT NOT NULL,
  day_idx INTEGER NOT NULL,
  player_id TEXT NOT NULL,
  session INTEGER NOT NULL,
  progress INTEGER NOT NULL,
  rounds TEXT NOT NULL,
  shared INTEGER NOT NULL,
  expert INTEGER,
  PRIMARY KEY (site, mode, day_idx, player_id, session)
) WITHOUT ROWID`;

// progress = 2 per finished round, +1 for a round in play, so it only ever
// grows. rounds = JSON [[status, secs, guesses, score], ...] for the rounds
// reached, status being "won", "forfeited" or "started". expert = 1 for
// Expert, 0 for Casual, NULL for games from before it was recorded.
const UPSERT = `INSERT INTO games
  (site, mode, day_idx, player_id, session, progress, rounds, shared, expert)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT DO UPDATE SET
    progress = excluded.progress,
    rounds = excluded.rounds,
    shared = max(shared, excluded.shared),
    expert = coalesce(excluded.expert, expert)
  WHERE excluded.progress > progress
    OR (excluded.progress = progress AND excluded.shared > shared)`;

async function createSchema(db) {
  await db.prepare(SCHEMA).run();
  const hasExpert = "SELECT 1 FROM pragma_table_info('games') WHERE name = 'expert'";
  if (await db.prepare(hasExpert).first()) return;
  // The table predates the expert column.
  try {
    await db.prepare("ALTER TABLE games ADD COLUMN expert INTEGER").run();
  } catch (e) {
    // Another isolate may have added it first.
    if (!(await db.prepare(hasExpert).first())) throw e;
  }
}

// Create the table on first use, once per isolate, so deploying needs no
// separate migration step.
let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = createSchema(db).catch((e) => {
      schemaReady = null;
      throw e;
    });
  }
  return schemaReady;
}

// Preview deployments share the production database, so every row carries the
// hostname it was played on and /stats shows only its own site's games.
function siteFor(url) {
  return url.hostname.replace(/^www\./, "");
}

// May this player's browser save an id? Not in the EU or EEA, nor when
// Cloudflare can't tell where they are (XX) or they use Tor (T1).
function maySaveId(request) {
  const { country, isEUCountry } = request.cf || {};
  if (!country || country === "XX" || country === "T1") return false;
  return isEUCountry !== "1" && !EEA_NON_EU.includes(country);
}

function isIntBetween(n, min, max) {
  return Number.isInteger(n) && n >= min && n <= max;
}

function todayDayIndex() {
  return Math.floor((Date.now() - EPOCH_UTC) / DAY_MS);
}

// Validate a client snapshot. Returns the row to store, or null.
export function parseSnapshot(body) {
  if (!body || typeof body !== "object") return null;
  const { playerId, mode, dayIdx, session, rounds, shared, expert } = body;
  if (typeof playerId !== "string" || !/^[0-9a-f-]{16,36}$/.test(playerId)) return null;
  if (mode !== "daily" && mode !== "freeplay") return null;
  // +1: players ahead of UTC reach the next puzzle first.
  if (!isIntBetween(dayIdx, 0, todayDayIndex() + 1)) return null;
  if (!isIntBetween(session, 0, Number.MAX_SAFE_INTEGER)) return null;
  if (!Array.isArray(rounds) || !isIntBetween(rounds.length, 1, ROUND_COUNT)) return null;

  let progress = 0;
  const clean = [];
  for (let i = 0; i < rounds.length; i++) {
    if (!Array.isArray(rounds[i])) return null;
    const [status, secs, guesses, score] = rounds[i];
    const finished = status === "won" || status === "forfeited";
    // Only the last round reached can still be in play.
    if (!finished && !(status === "started" && i === rounds.length - 1)) return null;
    if (!isIntBetween(secs, 0, Number.MAX_SAFE_INTEGER)) return null;
    if (!isIntBetween(guesses, 0, 100000)) return null;
    if (!isIntBetween(score, 0, status === "won" ? MAX_ROUND_SCORE : 0)) return null;
    progress += finished ? 2 : 1;
    clean.push([status, secs, guesses, score]);
  }
  return {
    playerId, mode, dayIdx,
    session: mode === "daily" ? 0 : session,
    progress,
    rounds: JSON.stringify(clean),
    shared: shared === true ? 1 : 0,
    expert: typeof expert === "boolean" ? Number(expert) : null,
  };
}

export async function handleTrack(request, env, ctx) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response(null, { status: 403 });

  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) return new Response(null, { status: 413 });
  let body = null;
  try { body = JSON.parse(text); } catch (e) { /* rejected just below */ }
  const g = parseSnapshot(body);
  if (!g) return new Response(null, { status: 400 });

  const saveId = maySaveId(request);
  if (!saveId) {
    // An id saved elsewhere (say, before travelling to the EU) must not be
    // recorded. The reply makes the browser drop it; the next snapshot of a
    // game started on this page then arrives with that game's own id.
    if (body.idSaved) return Response.json({ saveId });
    g.playerId = "anon-" + g.playerId;
    g.session = 0;
  }

  // Store after responding. A tracking failure must never reach the player.
  if (env.DB) {
    ctx.waitUntil(
      ensureSchema(env.DB)
        .then(() => env.DB.prepare(UPSERT)
          .bind(siteFor(url), g.mode, g.dayIdx, g.playerId, g.session, g.progress, g.rounds, g.shared, g.expert)
          .run())
        .catch((e) => console.error("track failed", e))
    );
  }
  return Response.json({ saveId });
}

// ---- /stats ----

async function passwordMatches(request, key) {
  const [scheme, encoded] = (request.headers.get("authorization") || "").split(" ");
  if (scheme !== "Basic" || !encoded) return false;
  let decoded;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)));
  } catch (e) {
    return false;
  }
  const password = decoded.slice(decoded.indexOf(":") + 1);
  // Compare digests without an early exit so timing reveals nothing.
  const enc = new TextEncoder();
  const [a, b] = await Promise.all(
    [password, key].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s)))
  );
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

const FILTER = "site = ?1 AND mode = ?2 AND day_idx BETWEEN ?3 AND ?4 AND (?5 IS NULL OR expert = ?5)";
const ROUND_INDEXES = [...Array(ROUND_COUNT).keys()];

function perDaySql() {
  const field = (i, f) => `json_extract(rounds, '$[${i}][${f}]')`;
  const total = ROUND_INDEXES.map((i) => `coalesce(${field(i, 3)}, 0)`).join(" + ");
  const cols = ROUND_INDEXES.flatMap((i) => {
    const won = `${field(i, 0)} = 'won'`;
    return [
      `sum(progress > ${i * 2}) AS r${i}_started`,
      `coalesce(sum(${won}), 0) AS r${i}_won`,
      `coalesce(sum(${field(i, 0)} = 'forfeited'), 0) AS r${i}_forfeited`,
      `coalesce(sum(CASE WHEN ${won} THEN min(${field(i, 1)}, ${TIME_CAP_SECS}) END), 0) AS r${i}_secs`,
      `coalesce(sum(CASE WHEN ${won} THEN ${field(i, 2)} END), 0) AS r${i}_guesses`,
      `coalesce(sum(CASE WHEN ${won} THEN ${field(i, 3)} END), 0) AS r${i}_score`,
    ];
  });
  const finished = `progress = ${TOTAL_PROGRESS}`;
  const buckets = [...Array(10).keys()].map(
    (b) => `sum(${finished} AND min(total / 1000, 9) = ${b}) AS b${b}`
  );
  return `SELECT day_idx, ${PLAYERS}, count(*) AS games,
      sum(${finished}) AS finished, sum(shared) AS shared,
      coalesce(sum(expert = 1), 0) AS expert, coalesce(sum(expert = 0), 0) AS casual,
      sum(instr(rounds, 'forfeited') > 0) AS forfeited,
      sum(CASE WHEN ${finished} THEN total ELSE 0 END) AS score,
      ${[...cols, ...buckets].join(",\n      ")}
    FROM (SELECT *, ${total} AS total FROM games WHERE ${FILTER})
    GROUP BY day_idx ORDER BY day_idx DESC`;
}

async function loadStats(db, site, mode, days, style) {
  await ensureSchema(db);
  const today = todayDayIndex();
  // +1 again covers players already on tomorrow's puzzle.
  const args = [site, mode, today - days + 1, today + 1, STYLES[style].expert];
  const [perDay, unique] = await db.batch([
    db.prepare(perDaySql()).bind(...args),
    db.prepare(`SELECT ${PLAYERS} FROM games WHERE ${FILTER}`).bind(...args),
  ]);
  const rows = perDay.results;
  const totals = {};
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) totals[k] = (totals[k] || 0) + v;
  }
  totals.players = unique.results[0].players;
  return { rows, totals };
}

const num = (n) => Math.round(n || 0).toLocaleString("en-US");
const pct = (a, b) => (b ? Math.round((100 * a) / b) + "%" : "–");
const avg = (a, b, digits = 0) =>
  b ? (a / b).toLocaleString("en-US", { maximumFractionDigits: digits }) : "–";

function clock(secs) {
  const s = Math.round(secs);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function dateLabel(dayIdx) {
  return new Date(EPOCH_UTC + dayIdx * DAY_MS).toLocaleDateString("en-US", {
    timeZone: "UTC", weekday: "short", month: "short", day: "numeric",
  });
}

function renderRounds(t, showScores) {
  const max = Math.max(1, t.r0_started || 0);
  const bars = [];
  const table = [];
  for (const i of ROUND_INDEXES) {
    const started = t[`r${i}_started`] || 0;
    const won = t[`r${i}_won`] || 0;
    const forfeited = t[`r${i}_forfeited`] || 0;
    const left = started - won - forfeited;
    const name = `Round ${i + 1}`;
    const segments = [["Solved", won, "won"], ["Forfeited", forfeited, "forfeited"], ["Not finished", left, "left"]]
      .filter(([, n]) => n > 0)
      .map(([label, n, cls]) =>
        `<i class="seg ${cls}" style="width:${(100 * n) / max}%" tabindex="0" role="img" data-tip="${name}: ${num(n)} ${label.toLowerCase()} (${pct(n, started)})" aria-label="${name}: ${num(n)} ${label.toLowerCase()} (${pct(n, started)})"></i>`)
      .join("");
    bars.push(`<div class="hbar"><span>${name}</span><div class="track">${segments}</div><b>${num(started)}</b></div>`);
    table.push(`<tr><th scope="row">${name} <small>${i + 3} letters</small></th><td>${num(started)}</td><td>${num(won)}</td><td>${num(forfeited)}</td><td>${num(left)}</td><td>${won ? clock(t[`r${i}_secs`] / won) : "–"}</td><td>${avg(t[`r${i}_guesses`], won, 1)}</td>${showScores ? `<td>${avg(t[`r${i}_score`], won)}</td>` : ""}</tr>`);
  }
  return `<section><h2>Games reaching each round</h2>
    <p class="legend"><span><i class="won"></i>Solved</span><span><i class="forfeited"></i>Forfeited</span><span><i class="left"></i>Not finished</span></p>
    ${bars.join("")}
    <div class="scroll"><table><thead><tr><th scope="col">Round</th><th scope="col">Played</th><th scope="col">Solved</th><th scope="col">Forfeited</th><th scope="col">Not finished</th><th scope="col">Avg time</th><th scope="col">Avg guesses</th>${showScores ? '<th scope="col">Avg score</th>' : ""}</tr></thead><tbody>${table.join("")}</tbody></table></div>
    <p class="note">Averages cover solved rounds. Each time counts as at most ${TIME_CAP_SECS / 60} minutes, because the clock keeps running in a tab left open. "Not finished" includes people still playing.</p></section>`;
}

function renderScores(t) {
  const counts = [...Array(10).keys()].map((b) => t[`b${b}`] || 0);
  const max = Math.max(1, ...counts);
  const cols = counts.map((n, b) => {
    const range = b === 9 ? "9,000–10,000" : `${num(b * 1000)}–${num(b * 1000 + 999)}`;
    const tip = `${range} points: ${num(n)} ${n === 1 ? "game" : "games"}`;
    return `<div class="col" tabindex="0" role="img" data-tip="${tip}" aria-label="${tip}"><b>${n ? num(n) : ""}</b><i style="height:${(120 * n) / max}px"></i><span>${b}K</span></div>`;
  });
  return `<section><h2>Final scores of finished games</h2><div class="cols">${cols.join("")}</div></section>`;
}

function renderDays(rows, showScores) {
  const body = rows.map((r) =>
    `<tr><th scope="row">${dateLabel(r.day_idx)}</th><td>${num(r.players)}</td><td>${num(r.games)}</td><td>${num(r.finished)}</td><td>${num(r.forfeited)}</td><td>${num(r.shared)}</td>${showScores ? `<td>${avg(r.score, r.finished)}</td>` : ""}</tr>`);
  return `<section><h2>By puzzle day</h2><div class="scroll"><table><thead><tr><th scope="col">Day</th><th scope="col">Players</th><th scope="col">Games</th><th scope="col">Finished</th><th scope="col">With a forfeit</th><th scope="col">Shared</th>${showScores ? '<th scope="col">Avg score</th>' : ""}</tr></thead><tbody>${body.join("")}</tbody></table></div></section>`;
}

const CSS = `
:root{color-scheme:light dark;--page:#f9f9f9;--card:#fff;--ink:#191919;--ink2:#666;--line:#e7e7e7;--axis:#c2c2c2;--s1:#257de0;--s2:#f47230;--rest:#c2c2c2}
@media (prefers-color-scheme:dark){:root{--page:#0b0b0b;--card:#191919;--ink:#efefef;--ink2:#9c9c9c;--line:#303030;--axis:#474747;--s1:#338ced;--s2:#e76624;--rest:#5c5c5c}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:22px;margin:0 0 12px}h2{font-size:16px;margin:0 0 12px}
nav{display:flex;flex-wrap:wrap;gap:8px 20px;margin-bottom:16px}nav div{display:flex;gap:4px}
nav a{color:var(--ink2);text-decoration:none;padding:6px 10px;border-radius:6px}
nav a[aria-current]{background:var(--card);color:var(--ink);font-weight:600;box-shadow:0 0 0 1px var(--axis)}
section,.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}
section{margin-top:12px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px}
.tile span,.tile small{display:block;color:var(--ink2);font-size:13px}.tile b{display:block;font-size:28px;font-weight:600}
.legend{display:flex;flex-wrap:wrap;gap:4px 16px;margin:0 0 10px;color:var(--ink2);font-size:13px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px}
.won{background:var(--s1)}.forfeited{background:var(--s2)}.left{background:var(--rest)}
.hbar{display:grid;grid-template-columns:64px 1fr 56px;gap:10px;align-items:center;margin:8px 0;font-size:13px}
.track{display:flex;height:20px}.seg{height:100%;border-right:2px solid var(--card);min-width:3px}.seg:last-child{border-radius:0 4px 4px 0;border-right:0}
.seg:hover,.col:hover i{filter:brightness(1.12)}
.cols{display:flex;gap:2px;align-items:flex-end;height:176px}
.col{flex:1;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;font-size:12px}
.col b{font-weight:500}.col i{display:block;width:100%;max-width:24px;background:var(--s1);border-radius:4px 4px 0 0}
.col span{width:100%;text-align:center;border-top:1px solid var(--axis);color:var(--ink2);padding-top:4px}
.scroll{overflow-x:auto;margin-top:12px}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;font-size:14px}
th,td{text-align:right;padding:7px 8px;border-top:1px solid var(--line);white-space:nowrap;font-weight:400}
th:first-child{text-align:left}thead th{color:var(--ink2);font-size:13px;border-top:0}th small{color:var(--ink2)}
.note{color:var(--ink2);font-size:13px;margin:12px 0 0}
#tip{position:fixed;z-index:1;pointer-events:none;background:var(--ink);color:var(--card);font-size:13px;padding:5px 9px;border-radius:6px;max-width:260px}
`;

const TIP_JS = `
const tip = document.getElementById('tip');
function show(e){
  const el = e.target.closest('[data-tip]');
  tip.hidden = !el;
  if (!el) return;
  tip.textContent = el.dataset.tip;
  const box = el.getBoundingClientRect();
  const x = e.type === 'focusin' ? box.left : e.clientX;
  const y = e.type === 'focusin' ? box.top : e.clientY;
  tip.style.left = Math.max(4, Math.min(x + 10, innerWidth - tip.offsetWidth - 4)) + 'px';
  tip.style.top = Math.max(4, y - tip.offsetHeight - 10) + 'px';
}
document.addEventListener('pointermove', show);
document.addEventListener('focusin', show);
document.addEventListener('focusout', () => { tip.hidden = true; });
`;

function renderPage(mode, days, style, { rows, totals: t }) {
  const showScores = style !== "all";
  const link = (m, d, s, label, current) =>
    `<a href="/stats?mode=${m}&amp;days=${d}&amp;style=${s}"${current ? ' aria-current="page"' : ""}>${label}</a>`;
  const tile = (label, value, sub) =>
    `<div class="tile"><span>${label}</span><b>${value}</b><small>${sub}</small></div>`;
  const body = t.games
    ? `<div class="tiles">
        ${tile("Players", num(t.players), `${num(t.games)} games`)}
        ${tile("Finished all 5 rounds", pct(t.finished, t.games), `${num(t.finished)} games`)}
        ${tile("Used a forfeit", pct(t.forfeited, t.games), `${num(t.forfeited)} games`)}
        ${tile("Shared", pct(t.shared, t.finished), `${num(t.shared)} of ${num(t.finished)} finished`)}
        ${showScores
          ? tile("Average score", avg(t.score, t.finished), "finished games, of 10,000")
          : tile("Played Expert", pct(t.expert, t.expert + t.casual), `${num(t.expert)} Expert, ${num(t.casual)} Casual`)}
      </div>${renderRounds(t, showScores)}${showScores ? renderScores(t) : ""}${renderDays(rows, showScores)}
      ${showScores ? "" : '<p class="note">Casual and Expert score differently, so pick one above to see scores. Games from before the choice was recorded appear only under All.</p>'}`
    : "<section>No games recorded in this range yet.</section>";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Worgent stats</title><style>${CSS}</style></head><body><main>
    <h1>Worgent stats</h1>
    <nav><div>${RANGES.map((d) => link(mode, d, style, `${d} days`, d === days)).join("")}</div>
    <div>${link("daily", days, style, "Daily", mode === "daily")}${link("freeplay", days, style, "Freeplay", mode === "freeplay")}</div>
    <div>${Object.entries(STYLES).map(([s, { label }]) => link(mode, days, s, label, s === style)).join("")}</div></nav>
    ${body}
    <p class="note">Updates every ${CACHE_SECS / 60} minutes. A player is one browser, so someone who plays on two devices counts twice. No player ID is saved in the EU, so those games count as games but not as players, and one reopened partway shows as not finished.</p>
  </main><div id="tip" hidden></div><script>${TIP_JS}</script></body></html>`;
}

export async function handleStats(request, env, ctx) {
  if (!env.STATS_KEY || !env.DB) return new Response("Not found", { status: 404 });
  if (!(await passwordMatches(request, env.STATS_KEY))) {
    return new Response("Password required", {
      status: 401,
      headers: { "www-authenticate": 'Basic realm="Worgent stats", charset="UTF-8"', "cache-control": "no-store" },
    });
  }

  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") === "freeplay" ? "freeplay" : "daily";
  const asked = Number(url.searchParams.get("days"));
  const days = RANGES.includes(asked) ? asked : 30;

  const askedStyle = url.searchParams.get("style");
  const style = Object.hasOwn(STYLES, askedStyle) ? askedStyle : "all";

  // Cached under an internal path, which the router never serves, so the
  // copy is only reachable through the password check above.
  const cacheKey = new Request(`${url.origin}/api/internal/stats-cache/${mode}/${days}/${style}`);
  let html;
  const hit = await caches.default.match(cacheKey);
  if (hit) {
    html = await hit.text();
  } else {
    html = renderPage(mode, days, style, await loadStats(env.DB, siteFor(url), mode, days, style));
    ctx.waitUntil(caches.default.put(cacheKey, new Response(html, {
      headers: { "cache-control": `max-age=${CACHE_SECS}` },
    })));
  }
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
