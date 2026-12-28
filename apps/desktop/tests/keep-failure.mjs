// When an app test fails: screenshots of its windows and the app's logs, in
// APEX_E2E_SHOTS, and the end of each log in the test's output.
import { cpSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const within = (promise, ms = 10_000) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("too slow")), ms).unref())]);

/** `test` is `afterEach`'s context; `app` the Playwright application still running, or null. */
export async function keepFailure(test, app) {
  const directory = process.env.APEX_E2E_SHOTS;
  if (test.passed || !app || !directory) return;
  const target = path.join(directory, `failed-${test.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 60)}`);
  mkdirSync(target, { recursive: true });
  // The app may be what failed: keep what can still be had.
  try {
    for (const [index, page] of app.windows().entries()) await within(page.screenshot({ path: path.join(target, `window-${index}.png`) }));
  } catch (error) {
    console.log(`No screenshot: ${error.message}`);
  }
  try {
    // Not under userData on macOS, so ask the app.
    const logs = await within(app.evaluate(({ app }) => app.getPath("logs")));
    cpSync(logs, target, { recursive: true });
    for (const file of readdirSync(logs).filter((name) => name.endsWith(".log"))) {
      console.log(`---- end of ${file} ----\n${readFileSync(path.join(logs, file), "utf8").split("\n").slice(-40).join("\n")}`);
    }
  } catch (error) {
    console.log(`No logs: ${error.message}`);
  }
}
