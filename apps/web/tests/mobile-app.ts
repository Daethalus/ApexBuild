// The mobile app's end of a page: the script the Android app runs in it
// (apps/android/src/main/assets/bridge.js), and a stand-in for what is native.
import { readFileSync } from "node:fs";

import type { BrowserContext, Page } from "@playwright/test";

const bridge = readFileSync(new URL("../../android/src/main/assets/bridge.js", import.meta.url), "utf8");

export type Message = { type: string; [key: string]: unknown };
export type Phone = { sent: Message[]; answer: string; apexAndroid: { onmessage: (event: { data: string }) => void } };

/** What a WebView calls itself on a phone; the server names a paired device after it. */
export const webViewAgent = (model: string) =>
  `Mozilla/5.0 (Linux; Android 16; ${model} Build/BP2A.250605.031; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36`;

/** Pages opened from now on are in the app. */
export async function inMobileApp(target: Page | BrowserContext) {
  await target.addInitScript(() => {
    const phone = window as unknown as Phone;
    phone.sent = [];
    phone.answer = "granted";
    const tell = (message: Message) => phone.apexAndroid.onmessage({ data: JSON.stringify(message) });
    Object.assign(window, {
      apexAndroid: {
        postMessage(text: string) {
          const message = JSON.parse(text) as Message;
          phone.sent.push(message);
          if (message.type !== "ask") return;
          const permission = phone.answer === "granted" ? "granted" : "default";
          // For the next pages, as `setPermission` in ServerPage.kt.
          sessionStorage.setItem("phone.permission", permission);
          tell({ type: "permission", value: permission });
          tell({ type: "answer", value: phone.answer });
        },
      },
    });
  });
  await target.addInitScript(bridge.replace('"PERMISSION"', 'sessionStorage.getItem("phone.permission") ?? "default"'));
}

/** What the page told the app since it was loaded. */
export const sent = (page: Page, type: string) =>
  page.evaluate((type) => (window as unknown as Phone).sent.filter((message) => message.type === type), type);

export const tell = (page: Page, message: Message) =>
  page.evaluate((message) => (window as unknown as Phone).apexAndroid.onmessage({ data: JSON.stringify(message) }), message);

/** The phone's back button, as ServerPage.kt asks. True when the page took it. */
export const back = (page: Page) =>
  page.evaluate(() => !window.dispatchEvent(new CustomEvent("apex-back", { cancelable: true })));
