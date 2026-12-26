// Server-side puzzle generation. Determines today's answer for a given
// (length, dayIdx) pair using:
//   1. A holiday-override table (themed words for specific calendar dates).
//   2. Otherwise, a deterministic permutation of the answer pool seeded by
//      length so each word in the pool is visited exactly once before any
//      repeats.
//
// This logic used to live in the client. It's been moved here so the
// answer for any (length, dayIdx) can only be derived by code that has
// access to the ANSWERS lists -- which now only the Worker does.
//
// Date math note: the Worker runtime uses UTC for "local" time, so we
// explicitly use Date.UTC() / getUTCMonth() / getUTCDate() to make the
// dayIdx -> calendar-date mapping fully timezone-independent. This avoids
// edge cases at midnight in extreme timezones.

import { ANSWERS } from "./words.js";

// Words that must never be selected as the daily or freeplay answer.
//
// ANSWERS is already curated to leave these out. This set is a safety net,
// so a word that is added back to words.js by mistake still can't be picked.
// Players can still type these as guesses: the guess dictionary is VALID in
// public/index.html.
//
// Criterion: "would this be jarring or insensitive to land on as the
// word of the day?" -- covers vulgar slang, anatomical/sexual terms,
// graphic violence, sensitive medical/disease terms, drug names, and
// weapons heavy enough to feel out of place as a daily puzzle.
//
// Out of scope for this list: slurs. Delete those from VALID as well.
export const BLOCKED_ANSWERS = new Set([
  // 4-letter
  "aids", "bomb", "cock", "crap", "fart", "hump", "jerk",
  "lust", "pimp", "porn", "puke", "shag", "slay", "snog",
  "snot", "stab",
  // 5-letter
  "butch", "drunk", "horny", "pubic", "screw", "slain", "sperm",
  "spunk", "thong", "tumor",
  // 6-letter
  "addict", "behead", "bomber", "breast", "cancer", "corpse", "crotch",
  "diddle", "douche", "heroin", "killer", "mugged", "mugger", "murder",
  "nipple", "nudism", "nudist", "nudity", "opiate", "orgasm",
  // 7-letter
  "asshole", "cholera", "cocaine", "dildoes", "scrotal", "topless",
  // Risque or crude words from the old answer lists
  "bras", "butt", "dink", "kink", "knob", "lick", "moan", "muff", "poop",
  "scat", "sexy", "slut", "smut", "suck", "teat",
  "booty", "bitch", "groin", "lover", "penis", "prick", "pussy", "spank",
  "whore", "bikini", "bloody", "bugger", "erotic", "escort", "eunuch",
  "flange", "fucked", "pissed", "sexual", "shitty", "virgin", "bestial",
  "blowjob", "bondage", "brothel", "fucking", "goddamn", "obscene",
  "sensual", "sucking", "vaginal",
]);

// Themed-day overrides: each entry is 'MM-DD' -> [3, 4, 5, 6, 7] letter words.
// Kept in sync with the original list previously embedded in index.html.
export const HOLIDAYS = {
  "01-01": ["end", "bash", "party", "cheers", "goodbye"],
  "02-02": ["den", "snow", "wakes", "rodent", "prophet"],
  "02-14": ["hug", "love", "heart", "cupids", "romance"],
  "03-14": ["pie", "math", "slice", "number", "dessert"],
  "03-17": ["ale", "gold", "irish", "clover", "emerald"],
  "04-01": ["hah", "fool", "joker", "clowns", "tricked"],
  "04-22": ["oak", "tree", "earth", "planet", "ecology"],
  "05-04": ["foe", "jedi", "force", "galaxy", "trooper"],
  "05-05": ["eat", "taco", "spicy", "fiesta", "burrito"],
  "06-21": ["sun", "heat", "beach", "summer", "sunburn"],
  "07-04": ["pie", "flag", "stars", "nation", "freedom"],
  "09-19": ["arr", "grog", "pearl", "parrot", "pirates"],
  "10-31": ["boo", "bats", "witch", "spider", "pumpkin"],
  "11-11": ["war", "flag", "honor", "heroes", "respect"],
  "12-21": ["eve", "dark", "night", "winter", "longest"],
  "12-24": ["eve", "tree", "jolly", "sleigh", "caroler"],
  "12-25": ["elf", "tree", "carol", "sleigh", "present"],
  "12-31": ["eve", "kiss", "toast", "cheers", "newyear"],
};

// Days whose answers were already public when the word lists changed, as
// dayIdx -> [3, 4, 5, 6, 7] letter words. They keep the old answers so that a
// deploy can't swap the word on someone partway through a game.
export const PINNED_DAYS = {
  724: ["opt", "core", "pilot", "assume", "antonym"], // 2026-12-26
  725: ["sub", "home", "spook", "dinned", "bromide"], // 2026-12-27
};

// Linear-congruential shuffle — reproducible across runtimes.
function seedShuffle(arr, seed) {
  const a = arr.slice();
  let s = (seed | 0) || 1;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    const t = a[i];
    a[i] = a[j];
    a[j] = t;
  }
  return a;
}

// Cache the shuffled permutation per length. Worker isolates may keep this
// cache across requests, which is fine — the seed is fixed per length.
//
// We filter ANSWERS[length] through BLOCKED_ANSWERS before shuffling so
// blocked words can never be picked as the daily or freeplay answer.
//
// SHUFFLE_SEED was chosen so that no answer from the 30 days before the
// December 2026 word list change comes up again in the 30 days after it.
const SHUFFLE_SEED = 5;
const _permCache = {};
function dailyPermutation(length) {
  if (!_permCache[length]) {
    const pool = ANSWERS[length].filter((w) => !BLOCKED_ANSWERS.has(w));
    _permCache[length] = seedShuffle(pool, length * 7919 + SHUFFLE_SEED);
  }
  return _permCache[length];
}

// Map a dayIdx (integer days since 2025-01-01) to a 'MM-DD' key, in UTC.
function holidayKeyFor(dayIdx) {
  const ms = Date.UTC(2025, 0, 1) + dayIdx * 86400000;
  const d = new Date(ms);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return mm + "-" + dd;
}

function holidayWord(length, dayIdx) {
  const key = holidayKeyFor(dayIdx);
  const set = HOLIDAYS[key];
  if (!set) return null;
  const w = set[length - 3];
  if (!w || w.length !== length) return null;
  return w.toUpperCase();
}

export function dailyAnswer(length, dayIdx) {
  const pinned = PINNED_DAYS[dayIdx];
  if (pinned) return pinned[length - 3].toUpperCase();
  const ho = holidayWord(length, dayIdx);
  if (ho) return ho;
  const p = dailyPermutation(length);
  const idx = ((dayIdx % p.length) + p.length) % p.length;
  return p[idx].toUpperCase();
}

// Used by the freeplay endpoint to pick random words. We reuse the
// filtered/shuffled pool from dailyPermutation so freeplay also avoids
// blocked words; selection within the pool is uniform random.
export function randomAnswer(length) {
  const pool = dailyPermutation(length);
  return pool[Math.floor(Math.random() * pool.length)].toUpperCase();
}
