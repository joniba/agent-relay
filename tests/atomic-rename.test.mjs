import assert from "node:assert/strict";
import { test } from "node:test";
import { renameWithRetrySync } from "../extension/storage/atomic-rename.mjs";

test("Windows rename retries sharing errors, then stops as soon as the rename succeeds", () => {
  const errors = ["EPERM", "EBUSY", "EACCES"];
  const delays = [];
  renameWithRetrySync(() => {
    if (errors.length) throw Object.assign(new Error("file busy"), { code: errors.shift() });
  }, { platform: "win32", sleep: (ms) => delays.push(ms) });
  assert.deepEqual(delays, [10, 20, 40]);
});

test("Windows rename surfaces a persistent sharing error after the bounded retries", () => {
  const error = Object.assign(new Error("file busy"), { code: "EPERM" });
  const delays = [];
  assert.throws(() => renameWithRetrySync(() => { throw error; }, {
    platform: "win32", sleep: (ms) => delays.push(ms),
  }), (thrown) => thrown === error);
  assert.deepEqual(delays, [10, 20, 40, 80, 100]);
});

test("rename failures other than Windows sharing errors propagate without waiting", () => {
  for (const [platform, code] of [["linux", "EPERM"], ["win32", "ENOSPC"]]) {
    const error = Object.assign(new Error("rename failed"), { code });
    assert.throws(() => renameWithRetrySync(() => { throw error; }, {
      platform, sleep: () => assert.fail("unexpected retry"),
    }), (thrown) => thrown === error);
  }
});
