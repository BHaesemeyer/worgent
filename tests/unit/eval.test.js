import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateGuess } from "../../worker/eval.js";
import { MARK_CASES } from "../mark-cases.js";

for (const [guess, answer, expected] of MARK_CASES) {
  test(`${guess} against ${answer} is ${expected}`, () => {
    const marks = evaluateGuess(guess, answer);
    assert.equal(marks.map((m) => m[0]).join(""), expected);
  });
}

test("ignores upper and lower case", () => {
  assert.deepEqual(evaluateGuess("crane", "CRANE"), Array(5).fill("green"));
});

test("rejects a guess of the wrong length", () => {
  assert.throws(() => evaluateGuess("cat", "crane"));
});
