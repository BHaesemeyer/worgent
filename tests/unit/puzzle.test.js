import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_ANSWERS, HOLIDAYS, PINNED_DAYS, dailyAnswer, randomAnswer } from "../../worker/puzzle.js";
import { ANSWERS } from "../../worker/words.js";

const LENGTHS = [3, 4, 5, 6, 7];
const dayIdx = (y, m, d) => (Date.UTC(y, m - 1, d) - Date.UTC(2025, 0, 1)) / 86400000;
const dateKey = (day) => new Date(Date.UTC(2025, 0, 1 + day)).toISOString().slice(5, 10);

test("every answer in the word lists has the right length and only letters", () => {
  for (const length of LENGTHS) {
    const bad = ANSWERS[length].filter((w) => !new RegExp(`^[a-z]{${length}}$`).test(w));
    assert.deepEqual(bad, [], `${length}-letter list`);
  }
});

test("the word lists have no duplicates or blocked words", () => {
  for (const length of LENGTHS) {
    assert.equal(new Set(ANSWERS[length]).size, ANSWERS[length].length, `${length}-letter list`);
    assert.deepEqual(ANSWERS[length].filter((w) => BLOCKED_ANSWERS.has(w)), []);
  }
});

test("pinned days keep their original answers", () => {
  for (const [day, words] of Object.entries(PINNED_DAYS)) {
    const answers = LENGTHS.map((length) => dailyAnswer(length, Number(day)));
    assert.deepEqual(answers, words.map((w) => w.toUpperCase()));
  }
});

test("every day for ten years has a usable answer in each round", () => {
  for (let day = 0; day < 3653; day++) {
    for (const length of LENGTHS) {
      const answer = dailyAnswer(length, day);
      assert.match(answer, new RegExp(`^[A-Z]{${length}}$`), `day ${day}, ${length} letters`);
      assert.ok(!BLOCKED_ANSWERS.has(answer.toLowerCase()), `${answer} is blocked`);
    }
  }
});

test("daily words don't repeat until the list runs out", () => {
  for (const length of LENGTHS) {
    const pool = ANSWERS[length].filter((w) => !BLOCKED_ANSWERS.has(w));
    const words = [];
    for (let day = 0; day < pool.length; day++) {
      if (!HOLIDAYS[dateKey(day)] && !PINNED_DAYS[day]) words.push(dailyAnswer(length, day));
    }
    assert.equal(new Set(words).size, words.length, `${length}-letter words repeat early`);
  }
});

for (const [date, words] of Object.entries(HOLIDAYS)) {
  test(`holiday ${date} uses its themed word in every round`, () => {
    assert.deepEqual(words.map((w) => w.length), LENGTHS, words.join(", "));
    const [month, day] = date.split("-").map(Number);
    for (const year of [2026, 2028]) {
      const answers = LENGTHS.map((length) => dailyAnswer(length, dayIdx(year, month, day)));
      assert.deepEqual(answers, words.map((w) => w.toUpperCase()));
    }
  });
}

test("freeplay never picks a blocked word", () => {
  for (const length of LENGTHS) {
    for (let i = 0; i < 5000; i++) {
      const answer = randomAnswer(length);
      assert.equal(answer.length, length);
      assert.ok(!BLOCKED_ANSWERS.has(answer.toLowerCase()), `${answer} is blocked`);
    }
  }
});
