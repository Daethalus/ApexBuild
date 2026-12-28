// Runs in the server's pages before their own scripts, and in no other page
// (ServerPage.kt). It gives them what a browser has and a WebView hasn't:
// notifications and saving a `blob:` as a file. And `window.apexMobile`, the calls of
// the app itself: `MobileApp` in apps/web/src/lib/mobile.ts.
(() => {
  // Android's end of it. Only this script talks to it.
  const app = window.apexAndroid;
  if (!app || window !== window.top) return;
  const send = (message) => app.postMessage(JSON.stringify(message));

  // ---- Notifications ------------------------------------------------------

  // Replaced when the page is made: a page reads it without waiting.
  let permission = "PERMISSION";
  let asking = [];
  const shown = new Map();

  class AppNotification extends EventTarget {
    static get permission() {
      return permission;
    }

    static requestPermission(callback) {
      const answer = new Promise((resolve) => asking.push(resolve));
      send({ type: "ask" });
      if (callback) void answer.then(callback);
      return answer;
    }

    constructor(title, options = {}) {
      super();
      this.title = String(title);
      this.body = String(options.body ?? "");
      this.tag = String(options.tag || `page-${Math.random().toString(36).slice(2)}`);
      this.onclick = null;
      if (permission !== "granted") return;
      shown.set(this.tag, this);
      send({ type: "notify", tag: this.tag, title: this.title, body: this.body });
    }

    close() {
      if (shown.get(this.tag) !== this) return;
      shown.delete(this.tag);
      send({ type: "close", tag: this.tag });
    }
  }
  Object.defineProperty(window, "Notification", { value: AppNotification, configurable: true, writable: true });

  app.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === "permission") {
      permission = message.value;
    } else if (message.type === "answer") {
      const waiting = asking;
      asking = [];
      for (const resolve of waiting) resolve(message.value);
    } else if (message.type === "click") {
      const notification = shown.get(message.tag);
      if (!notification) {
        // Shown while no page was open, or by one that is gone.
        if (message.path) window.location.assign(message.path);
        return;
      }
      const event = new Event("click");
      notification.onclick?.(event);
      notification.dispatchEvent(event);
    }
  };

  // ---- Files a page made itself --------------------------------------------

  // Pages take the address back right after the click, so the file is read at once.
  const save = (link) => {
    const name = link.download;
    void fetch(link.href)
      .then((response) => response.blob())
      .then((blob) => {
        const reader = new FileReader();
        reader.onload = () => send({ type: "save", name, mime: blob.type, data: reader.result.split(",")[1] ?? "" });
        reader.readAsDataURL(blob);
      });
  };
  const isFile = (link) => link.hasAttribute("download") && link.href.startsWith("blob:");
  const click = HTMLAnchorElement.prototype.click;
  // A link that isn't in the page has no listener above it.
  HTMLAnchorElement.prototype.click = function () {
    if (isFile(this)) save(this);
    else click.call(this);
  };
  window.addEventListener(
    "click",
    (event) => {
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link || !isFile(link)) return;
      event.preventDefault();
      save(link);
    },
    true,
  );

  // ---- The app --------------------------------------------------------------

  const apexMobile = {
    connect: () => send({ type: "connect" }),
    followInbox: ({ enabled, muted }) => send({ type: "follow", enabled, muted }),
  };
  Object.defineProperty(window, "apexMobile", { value: Object.freeze(apexMobile) });
})();
