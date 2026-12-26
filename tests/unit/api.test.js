import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/index.js";
import { dailyAnswer } from "../../worker/puzzle.js";

const DAY = 426; // March 3, 2026: an ordinary day, not a holiday
const env = { ASSETS: { fetch: async () => new Response("static page") } };

async function call(path, body, method = "POST") {
  const init = method === "GET" ? { method } : { method, body: JSON.stringify(body ?? {}) };
  const res = await worker.fetch(new Request("https://worgent.test" + path, init), env, {});
  return { status: res.status, data: await res.json() };
}

test("a wrong guess gets marks but never the answer", async () => {
  const answer = dailyAnswer(5, DAY);
  const guess = answer === "CRANE" ? "MOIST" : "CRANE";
  const { status, data } = await call("/api/guess", { dayIdx: DAY, roundIndex: 2, guess });
  assert.equal(status, 200);
  assert.equal(data.correct, false);
  assert.equal(data.marks.length, 5);
  assert.ok(!JSON.stringify(data).includes(answer));
});

test("a right guess is correct in every round", async () => {
  for (let roundIndex = 0; roundIndex < 5; roundIndex++) {
    const answer = dailyAnswer(roundIndex + 3, DAY);
    const { data } = await call("/api/guess", { dayIdx: DAY, roundIndex, guess: answer });
    assert.equal(data.correct, true);
    assert.equal(data.answer, answer);
  }
});

test("reveal returns the answer for a forfeited round", async () => {
  const { data } = await call("/api/reveal", { dayIdx: DAY, roundIndex: 4 });
  assert.equal(data.answer, dailyAnswer(7, DAY));
});

test("freeplay returns one word per round", async () => {
  const { data } = await call("/api/freeplay/words");
  assert.deepEqual(data.words.map((w) => w.length), [3, 4, 5, 6, 7]);
});

test("bad requests are refused", async () => {
  const guess = (body) => call("/api/guess", body).then((r) => r.status);
  assert.equal(await guess({ dayIdx: DAY, roundIndex: 0 }), 400);
  assert.equal(await guess({ dayIdx: DAY, roundIndex: 0, guess: "TOOLONG" }), 400);
  assert.equal(await guess({ dayIdx: DAY, roundIndex: 5, guess: "CAT" }), 400);
  assert.equal(await guess({ dayIdx: "x", roundIndex: 0, guess: "CAT" }), 400);
  assert.equal((await call("/api/guess", null, "GET")).status, 405);
  assert.equal((await call("/api/nope")).status, 404);
});

test("other paths serve the site", async () => {
  const res = await worker.fetch(new Request("https://worgent.test/"), env, {});
  assert.equal(await res.text(), "static page");
});
