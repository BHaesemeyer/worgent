import { test, expect } from "@playwright/test";
import { HOLIDAYS, dailyAnswer } from "../../worker/puzzle.js";
import { ANSWERS } from "../../worker/words.js";
import { MARK_CASES } from "../mark-cases.js";

const LENGTHS = [3, 4, 5, 6, 7];
const DAY = 426; // March 3, 2026: an ordinary day, not a holiday
const DAILY_ANSWERS = LENGTHS.map((length) => dailyAnswer(length, DAY));

test.beforeEach(async ({ page, context, baseURL }) => {
  // Tests only talk to the local server.
  await context.route((url) => url.origin !== new URL(baseURL).origin, (route) => route.abort());
  await page.clock.install({ time: new Date(2026, 2, 3, 12) });
  // Capture shares instead of opening the phone's share sheet.
  await page.addInitScript(() => {
    window.__shared = [];
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: async (data) => { window.__shared.push(data.text); },
    });
  });
});

async function guess(page, word) {
  for (const letter of word) {
    await page.locator("#keyboard").getByRole("button", { name: letter, exact: true }).click();
  }
  await page.locator("#keyboard").getByRole("button", { name: "ENTER", exact: true }).click();
}

async function solve(page, word) {
  await guess(page, word);
  await expect(page.locator("#overlay h2")).toHaveText("Solved");
  await expect(page.locator("#overlay .word")).toHaveText(word);
}

const shared = (page) => page.evaluate(() => window.__shared);

test("expert daily game: play, forfeit a round, finish and share", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("switch", { name: "Expert mode" }).check();
  await page.getByRole("button", { name: /Start today's puzzle/ }).click();

  // Round 1: a word that isn't real is refused, a wrong guess is colored.
  await guess(page, "QQQ");
  await expect(page.locator("#message")).toHaveText("Not a word");
  await expect(page.locator("#board .tile.filled")).toHaveCount(0);
  const wrong = DAILY_ANSWERS[0] === "CAT" ? "DOG" : "CAT";
  await guess(page, wrong);
  const tiles = page.locator("#board .row").first().locator(".tile");
  for (let i = 0; i < 3; i++) await expect(tiles.nth(i)).toHaveClass(/green|amber|red/);
  // Typing is ignored until the reveal ends, which is when the keys get colored.
  const key = page.locator("#keyboard").getByRole("button", { name: wrong[0], exact: true });
  await expect(key).toHaveClass(/green|amber|red/);
  await solve(page, DAILY_ANSWERS[0]);
  await page.getByRole("button", { name: /Next round/ }).click();

  // Round 2: progress survives a reload.
  await expect(page.locator("#roundlbl")).toHaveText("Round 2 — 4 letters");
  await page.reload();
  await expect(page.locator("#roundlbl")).toHaveText("Round 2 — 4 letters");
  await solve(page, DAILY_ANSWERS[1]);
  await page.getByRole("button", { name: /Next round/ }).click();

  // Round 3: the white flag appears after a minute.
  await expect(page.locator("#roundlbl")).toHaveText("Round 3 — 5 letters");
  await expect(page.locator("#flagbtn")).toBeHidden();
  await page.clock.fastForward(61_000);
  await page.locator("#flagbtn").click();
  await page.getByRole("button", { name: "Yes, forfeit" }).click();
  await expect(page.locator("#overlay h2")).toContainText("White flag waved");
  await expect(page.locator("#overlay .word")).toHaveText(DAILY_ANSWERS[2]);
  await page.getByRole("button", { name: /Next round/ }).click();

  await solve(page, DAILY_ANSWERS[3]);
  await page.getByRole("button", { name: /Next round/ }).click();
  await solve(page, DAILY_ANSWERS[4]);
  await page.getByRole("button", { name: /See results/ }).click();

  // Results: the total is the sum of the rounds.
  await expect(page.locator("#overlay h2")).toHaveText("Worgent · Mar 3, 2026");
  const scores = (await page.locator(".results-table td.score").allTextContents()).map(Number);
  expect(scores).toHaveLength(5);
  expect(scores[2]).toBe(0);
  for (const i of [0, 1, 3, 4]) expect(scores[i]).toBeGreaterThan(0);
  const total = scores.reduce((a, b) => a + b);
  await expect(page.locator("#totalscore")).toHaveText(`${total}/10000`);

  await page.getByRole("button", { name: "Share result" }).click();
  await expect.poll(() => shared(page)).toHaveLength(1);
  const [text] = await shared(page);
  const lines = text.split("\n");
  expect(lines[0]).toBe(`Worgent · Mar 3, 2026 — ${total} of 10000`);
  expect(lines[2]).toMatch(new RegExp(`^3️⃣ ${scores[0]} pts · ⏱\\d+:\\d\\d · 2 guess\\(es\\)$`));
  expect(lines[3]).toMatch(new RegExp(`^4️⃣ ${scores[1]} pts · ⏱\\d+:\\d\\d · 1 guess$`));
  expect(lines[4]).toBe("5️⃣ 🏳️ · 0 guess(es)");
  expect(lines.at(-1)).toBe("https://worgent.com");
  for (const answer of DAILY_ANSWERS) expect(text).not.toContain(answer);

  // Coming back later the same day shows the finished game, not a new one.
  await page.reload();
  await expect(page.locator("#overlay h2")).toHaveText("Worgent · Mar 3, 2026");
  await expect(page.locator("#totalscore")).toHaveText(`${total}/10000`);
});

test("casual daily game: the default, with no clock and double guess points", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("switch", { name: "Expert mode" })).not.toBeChecked();
  await page.getByRole("button", { name: /Start today's puzzle/ }).click();

  // Two guesses, slowly: 1000 * e^(-1/4) = 779, doubled. Time costs nothing.
  await guess(page, DAILY_ANSWERS[0] === "CAT" ? "DOG" : "CAT");
  await expect(page.locator("#keyboard .key:is(.green, .amber, .red)").first()).toBeVisible();
  await page.clock.fastForward(300_000);
  await expect(page.locator("#timer")).toHaveText("Casual");
  await solve(page, DAILY_ANSWERS[0]);
  await expect(page.locator("#rscore")).toHaveText("1558");
  await expect(page.locator("#overlay .card")).not.toContainText("Time");
  await page.getByRole("button", { name: /Next round/ }).click();

  // The game stays casual after a reload, and the white flag still works.
  await page.reload();
  await expect(page.locator("#timer")).toHaveText("Casual");
  await page.clock.fastForward(61_000);
  await page.locator("#flagbtn").click();
  await page.getByRole("button", { name: "Yes, forfeit" }).click();
  await page.getByRole("button", { name: /Next round/ }).click();
  for (const i of [2, 3, 4]) {
    await solve(page, DAILY_ANSWERS[i]);
    await page.getByRole("button", { name: i < 4 ? /Next round/ : /See results/ }).click();
  }

  await expect(page.locator("#overlay h2")).toHaveText("Worgent Casual · Mar 3, 2026");
  await expect(page.locator(".results-table th")).toHaveText(["Round", "Guesses", "Score"]);
  await expect(page.locator("#totalscore")).toHaveText("7558/10000");
  await page.getByRole("button", { name: "Share result" }).click();
  await expect.poll(() => shared(page)).toHaveLength(1);
  expect((await shared(page))[0].split("\n")).toEqual([
    "Worgent Casual · Mar 3, 2026 — 7558 of 10000",
    "",
    "3️⃣ 1558 pts · 2 guess(es)",
    "4️⃣ 🏳️ · 0 guess(es)",
    "5️⃣ 2000 pts · 1 guess",
    "6️⃣ 2000 pts · 1 guess",
    "7️⃣ 2000 pts · 1 guess",
    "",
    "https://worgent.com",
  ]);

  // Casual rounds count in the stats, but never as a best time.
  await page.getByRole("button", { name: "View stats" }).click();
  await expect(page.locator(".perround-table tbody tr").first().locator("td"))
    .toHaveText(["3", "1", "100%", "—", "1558", "2.0"]);
});

test("the expert choice is remembered, and doesn't change a game in progress", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Start today's puzzle/ }).click();
  await guess(page, DAILY_ANSWERS[0] === "CAT" ? "DOG" : "CAT");
  await expect(page.locator("#board .row")).toHaveCount(2);

  await page.getByRole("tab", { name: "Freeplay" }).click();
  await page.getByRole("switch", { name: "Expert mode" }).check();
  await page.reload();
  await expect(page.getByRole("switch", { name: "Expert mode" })).toBeChecked();
  await page.getByRole("button", { name: /Start freeplay/ }).click();
  await expect(page.locator("#timer")).toHaveText(/^0:\d\d$/);

  await page.getByRole("tab", { name: "Daily" }).click();
  await expect(page.locator("#timer")).toHaveText("Casual");
});

test("a timed game saved before casual existed stays timed", async ({ page }) => {
  await page.addInitScript(() => {
    const rounds = [3, 4, 5, 6, 7].map((length, i) => ({
      length, guesses: [], wrong: 0, secs: i ? 0 : 10, score: i ? 0 : 1000, status: i ? "pending" : "won",
    }));
    const state = { mode: "daily", dayIdx: 426, round: 1, words: ["X", null, null, null, null], rounds, finished: false };
    localStorage.setItem("worgent_date_v1", "426");
    localStorage.setItem("worgent_state_v1", JSON.stringify(state));
  });
  await page.goto("/");
  await expect(page.locator("#timer")).toHaveText(/^0:\d\d$/);
});

test("freeplay game: play, finish, share and start again", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("switch", { name: "Expert mode" }).check(); // the clock is checked below
  const response = page.waitForResponse("**/api/freeplay/words");
  // The welcome card covers the toggle on small screens, so begin first.
  await page.getByRole("button", { name: /Start today's puzzle/ }).click();
  await page.getByRole("tab", { name: "Freeplay" }).click();
  const { words } = await (await response).json();
  await page.getByRole("button", { name: /Start freeplay/ }).click();

  for (let i = 0; i < 5; i++) {
    await expect(page.locator("#roundlbl")).toHaveText(`Round ${i + 1} — ${LENGTHS[i]} letters`);
    await solve(page, words[i]);
    await page.getByRole("button", { name: i < 4 ? /Next round/ : /See results/ }).click();
  }

  await expect(page.locator("#overlay h2")).toHaveText("Worgent Freeplay");
  await page.getByRole("button", { name: "Share result" }).click();
  await expect.poll(() => shared(page)).toHaveLength(1);
  expect((await shared(page))[0]).toMatch(/^Worgent Freeplay — \d+ of 10000\n/);

  // A new game waits on a short start card, with the clock at zero.
  await page.getByRole("button", { name: /New game/ }).click();
  await expect(page.locator("#overlay h2")).toHaveText("New freeplay game");
  await page.clock.fastForward(5_000);
  await expect(page.locator("#timer")).toHaveText("0:00");

  // It still waits after a reload, and the rules are one tap away.
  await page.reload();
  await expect(page.locator("#overlay h2")).toHaveText("New freeplay game");
  await page.getByRole("button", { name: "How to play" }).click();
  await expect(page.locator("#overlay h2")).toHaveText("How to play");
  await page.getByRole("button", { name: /Start freeplay/ }).click();
  await expect(page.locator("#overlay")).toBeHidden();
  await expect(page.locator("#roundlbl")).toHaveText("Round 1 — 3 letters");
  await page.clock.fastForward(5_000);
  await expect(page.locator("#timer")).toHaveText(/^0:0[5-9]$/);
});

test("sharing copies the result when there is no share sheet", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined });
    // A finished game, saved the way the site saves it.
    const rounds = [3, 4, 5, 6, 7].map((length) => ({
      length, guesses: [], wrong: 0, secs: 10, score: 1000, status: "won",
    }));
    const state = { mode: "daily", dayIdx: 426, round: 5, words: Array(5).fill("X"), rounds, finished: true };
    localStorage.setItem("worgent_date_v1", "426");
    localStorage.setItem("worgent_state_v1", JSON.stringify(state));
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Share result" }).click();
  await expect(page.locator("#toast")).toHaveText("Copied!");
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain("Worgent · Mar 3, 2026 — 5000 of 10000");
});

test("freeplay from the daily results: retry when offline, start with Enter", async ({ page }) => {
  await page.addInitScript(() => {
    const rounds = [3, 4, 5, 6, 7].map((length) => ({
      length, guesses: [], wrong: 0, secs: 10, score: 1000, status: "won",
    }));
    const state = { mode: "daily", dayIdx: 426, round: 5, words: Array(5).fill("X"), rounds, finished: true };
    localStorage.setItem("worgent_date_v1", "426");
    localStorage.setItem("worgent_state_v1", JSON.stringify(state));
  });
  await page.goto("/");
  const play = page.getByRole("button", { name: /Play Freeplay/ });

  await page.route("**/api/freeplay/words", (route) => route.abort());
  await play.click();
  await expect(page.locator("#toast")).toContainText("Try again");
  await expect(play).toBeEnabled();
  await page.unroute("**/api/freeplay/words");

  await play.click();
  await expect(page.locator("#overlay h2")).toHaveText("New freeplay game");
  await page.keyboard.press("Enter");
  await expect(page.locator("#overlay")).toBeHidden();
  await page.keyboard.press("c");
  await expect(page.locator("#board .tile.filled")).toHaveText(["C"]);
});

test("every possible answer is accepted as a guess", async ({ page }) => {
  await page.goto("/");
  const words = [...Object.values(ANSWERS).flat(), ...Object.values(HOLIDAYS).flat()];
  const refused = await page.evaluate((all) => all.filter((w) => !VALID[w.length]?.has(w)), words);
  expect(refused).toEqual([]);
});

test("freeplay colors letters the same way as the daily game", async ({ page }) => {
  await page.goto("/");
  for (const [word, answer, expected] of MARK_CASES) {
    const marks = await page.evaluate(([g, a]) => evaluateGuess(g, a), [word, answer]);
    expect(marks.map((m) => m[0]).join(""), `${word} against ${answer}`).toBe(expected);
  }
});
