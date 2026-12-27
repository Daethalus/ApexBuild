import "./helpers/env.ts";
import assert from "node:assert/strict";
import test from "node:test";

import { mutedKinds, updateKind } from "../src/lib/inbox/notification-preferences.ts";
import {
  INBOX_NOTIFICATION_KINDS_KEY,
  INBOX_NOTIFICATIONS_KEY,
  showInboxNotification,
  showTestNotification,
} from "../src/lib/inbox/notifications.ts";
import { INBOX_KINDS } from "../src/lib/inbox/types.ts";

test("missing, corrupt, legacy and unknown values mute nothing", () => {
  for (const raw of [null, "", "[", "on", "off", "null", "{}", "42", '"review"', '["other"]']) {
    assert.deepEqual(mutedKinds(raw), []);
  }
});

for (const kind of INBOX_KINDS) {
  test(`${kind} can be muted and restored independently`, () => {
    const raw = updateKind(null, kind, false);
    assert.deepEqual(mutedKinds(raw), [kind]);
    assert.equal(updateKind(raw, kind, true), "[]");
  });
}

test("updates preserve other kinds and normalize duplicates and unknown entries", () => {
  const dirty = '["done",null,"other",42,"review","done"]';
  assert.deepEqual(mutedKinds(dirty), ["review", "done"]);
  const raw = updateKind(dirty, "approval", false);
  assert.equal(raw, '["approval","review","done"]');
  assert.equal(updateKind(raw, "approval", false), raw);
  const restored = updateKind(raw, "review", true);
  assert.equal(restored, '["approval","done"]');
  assert.equal(updateKind(restored, "review", true), restored);
});

test("a series of toggles keeps the stored value normalized", () => {
  let raw = updateKind(null, "failure", false);
  raw = updateKind(raw, "mention", false);
  raw = updateKind(raw, "failure", true);
  assert.deepEqual(mutedKinds(raw), ["mention"]);
  // Muting an already-muted kind changes nothing.
  assert.equal(updateKind(raw, "mention", false), raw);
  assert.equal(updateKind(raw, "mention", true), "[]");
});

test("all six muted kinds round-trip in canonical order", () => {
  let raw = null;
  for (const kind of [...INBOX_KINDS].reverse()) raw = updateKind(raw, kind, false);
  assert.deepEqual(mutedKinds(raw), ["approval", "review", "failure", "mention", "done", "workflow"]);
  assert.equal(raw, JSON.stringify(INBOX_KINDS));
});

test("delivery checks current permission, master switch and kind; tests ignore kinds", () => {
  const calls = [];
  class FakeNotification {
    static permission = "granted";
    constructor(title) {
      calls.push(title);
    }
  }
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const globals = {
    window: { Notification: FakeNotification },
    Notification: FakeNotification,
    localStorage: storage,
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    const item = { id: "1", kind: "review", title: "Review requested" };
    const deliver = () => showInboxNotification(item, () => {});
    storage.setItem(INBOX_NOTIFICATIONS_KEY, "off");
    assert.equal(deliver(), false);
    assert.equal(showTestNotification(), false);

    storage.setItem(INBOX_NOTIFICATIONS_KEY, "on");
    FakeNotification.permission = "denied";
    assert.equal(deliver(), false);
    assert.equal(showTestNotification(), false);

    FakeNotification.permission = "granted";
    storage.setItem(INBOX_NOTIFICATION_KINDS_KEY, '["review"]');
    assert.equal(deliver(), false);
    assert.deepEqual(calls, []);

    storage.setItem(INBOX_NOTIFICATION_KINDS_KEY, '["mention"]');
    assert.equal(deliver(), true);
    assert.deepEqual(calls, [item.title]);

    storage.setItem(INBOX_NOTIFICATION_KINDS_KEY, JSON.stringify(INBOX_KINDS));
    assert.equal(showTestNotification(), true);
    assert.equal(calls.length, 2);
  } finally {
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  }
});

test("a browser that refuses storage neither throws nor notifies", () => {
  const calls = [];
  class FakeNotification {
    static permission = "granted";
    constructor(title) {
      calls.push(title);
    }
  }
  const throwing = {
    getItem: () => {
      throw new Error("storage is disabled");
    },
    setItem: () => {
      throw new Error("storage is disabled");
    },
  };
  const globals = {
    window: { Notification: FakeNotification },
    Notification: FakeNotification,
    localStorage: throwing,
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    const item = { id: "2", kind: "review", title: "Review requested" };
    // An unreadable preference counts as off, so nothing is constructed.
    assert.equal(showInboxNotification(item, () => {}), false);
    assert.equal(showTestNotification(), false);
    assert.deepEqual(calls, []);
  } finally {
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  }
});
