// The app's own process. On Windows Playwright starts Electron through a shell,
// so `app.process()` is cmd.exe there: a signal to it leaves the app running,
// and a running app keeps the test process from ending.

/** Asks a Playwright application for its main process's id, for `killApp`. */
export async function rememberProcess(app) {
  app.pid = await app.evaluate(() => process.pid);
}

/** Signals the app itself. Windows knows no signals: any of them ends it at once. */
export function killApp(app, signal = "SIGKILL") {
  // It went before it could be asked: what Playwright started is all there is.
  if (!app.pid) return void app.process().kill(signal);
  try {
    process.kill(app.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
