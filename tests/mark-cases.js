// Letter-coloring cases: [guess, answer, marks], where g = green (right
// place), a = amber (wrong place) and r = red (not in the word).
//
// The coloring code exists twice: worker/eval.js for the daily game and
// evaluateGuess in public/index.html for freeplay. Both are tested against
// this list, so they can't drift apart.
export const MARK_CASES = [
  ["CRANE", "CRANE", "ggggg"],
  ["MOIST", "BLEND", "rrrrr"],
  ["TEA", "EAT", "aaa"],
  // Repeated letters: only as many are colored as the answer contains.
  ["EERIE", "EJECT", "garrr"],
  ["ALLOY", "LOCAL", "aaaar"],
  ["LLAMA", "LOCAL", "gaarr"],
  ["SPEED", "ERASE", "araar"],
  // A green uses up the letter before an earlier one can turn amber.
  ["LEVEL", "HOTEL", "rrrgg"],
  ["GEESE", "THOSE", "rrrgg"],
];
