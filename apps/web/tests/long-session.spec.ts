import type { ChatBlock, ChatMessage, SessionDetail } from "@apex/protocol/sessions";
import type { Page } from "@playwright/test";

import { expect, ids, test } from "./app.ts";
import { fixtures } from "./mock/api.ts";

const REPLIES = 6;
const STEPS = 24;

/** A question and a reply of many steps, again and again; each says where it belongs. */
const messages = Array.from({ length: REPLIES }, (_, i): ChatMessage[] => {
  const blocks = Array.from({ length: STEPS }, (_, k): ChatBlock =>
    k % 3
      ? { type: "tool", id: `tool-${k}`, name: `Tool_${i}_${k}`, state: "output-available", input: {}, output: "Done" }
      : { type: "text", id: `text-${k}`, text: `Step ${i}.${k} of the work.\n\n\`\`\`ts\n${"const a = 1;\n".repeat(k)}\`\`\`` }
  );
  return [
    { id: `question-${i}`, role: "user", versions: [`Question ${i}?`] },
    { id: `reply-${i}`, role: "assistant", versions: [`Reply ${i}`], blocks },
  ];
}).flat();

const log = (page: Page) => page.getByRole("log");
const earlier = (page: Page) => page.getByRole("button", { name: "Show earlier messages" });
/** How far the conversation is from its end, in pixels. */
const fromEnd = (page: Page) =>
  log(page).evaluate((element) => {
    const scroller = element.firstElementChild!;
    return Math.round(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
  });

test.beforeEach(async ({ page }) => {
  const { session } = fixtures[`/api/sessions/${ids.chat}`] as { session: SessionDetail };
  await page.route(`**/api/sessions/${ids.chat}`, (route) =>
    route.fulfill({ json: { session: { ...session, messages } } })
  );
  await page.goto(`/sessions/${ids.chat}`);
  await expect(log(page).getByText(`Question ${REPLIES - 1}?`)).toBeAttached();
});

test("a long session opens at its end, with only that on the page", async ({ page }) => {
  await expect(log(page).getByText(`Tool_${REPLIES - 1}_${STEPS - 1}`)).toBeInViewport();
  expect(await fromEnd(page)).toBeLessThan(5);
  await expect(earlier(page)).toBeAttached();
  await expect(log(page).getByText("Question 0?")).toHaveCount(0);
});

test("scrolling up brings the rest, in order, and moves nothing on the screen", async ({ page }) => {
  const box = (await log(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

  const moved = await log(page).evaluate(async (element) => {
    const scroller = element.firstElementChild!;
    const frame = () => new Promise(requestAnimationFrame);
    // Chromium corrects some of it by itself; Safari doesn't.
    (scroller as HTMLElement).style.overflowAnchor = "none";
    // Scrolling by hand lets go of the end.
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
    let worst = 0;
    for (let i = 0; i < 2_000; i++) {
      if (scroller.scrollTop === 0 && !element.textContent!.includes("Show earlier messages")) break;
      const top = scroller.getBoundingClientRect().top;
      const seen = [...scroller.querySelectorAll("p, [data-slot=collapsible-trigger]")].find(
        (part) => part.getBoundingClientRect().top > top
      )!;
      const before = seen.getBoundingClientRect().top;
      const by = Math.min(200, scroller.scrollTop);
      scroller.scrollTop -= by;
      await frame();
      await frame();
      worst = Math.max(worst, Math.abs(seen.getBoundingClientRect().top - before - by));
    }
    return worst;
  });
  expect(moved).toBeLessThan(2);

  await expect(earlier(page)).toHaveCount(0);
  const text = await log(page).innerText();
  const found = [...text.matchAll(/Question (\d+)\?|Step (\d+)\.(\d+) of|Tool_(\d+)_(\d+)/g)].map(([match]) => match);
  const wanted = messages.flatMap((message, i) =>
    message.role === "user"
      ? [`Question ${i / 2}?`]
      : message.blocks!.map((_, k) => (k % 3 ? `Tool_${(i - 1) / 2}_${k}` : `Step ${(i - 1) / 2}.${k} of`))
  );
  expect(found).toEqual(wanted);
});

test("the browser's search finds what wasn't on the page", async ({ page }) => {
  await expect(log(page).getByText("Question 0?")).toHaveCount(0);
  await page.keyboard.press("Control+f");
  await expect(log(page).getByText("Question 0?")).toBeAttached();
  await expect(earlier(page)).toHaveCount(0);
  expect(await fromEnd(page)).toBeLessThan(5);
});

test("a session scrolled up is where it was after another page", async ({ page }) => {
  const box = (await log(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1_500);
  await expect.poll(() => fromEnd(page)).toBeGreaterThan(1_400);
  const before = await fromEnd(page);
  await page.getByRole("link", { name: "Tasks", exact: true }).first().click();
  await expect(log(page)).toBeHidden();
  await page.goBack();
  await expect(log(page)).toBeVisible();
  expect(await fromEnd(page)).toBe(before);
});
