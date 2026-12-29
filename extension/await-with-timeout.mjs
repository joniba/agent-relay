/**
 * Wait for a best-effort async operation up to `timeoutMs` without letting a
 * stalled promise block teardown or produce an unhandled rejection if it later
 * rejects. Passing `null`, `undefined`, `Infinity`, or a negative number waits
 * without a timeout; `0` races against a 0 ms timer turn. The timer stays
 * referenced while awaited (and is always cleared in `finally`) so a stalled
 * promise with no other handles cannot let Node exit before teardown advances.
 *
 * @param {Promise<unknown>|unknown} promise
 * @param {number|null|undefined} timeoutMs
 * @returns {Promise<void>}
 */
export async function awaitWithTimeout(promise, timeoutMs) {
  const p = Promise.resolve(promise);
  if (timeoutMs == null || timeoutMs === Infinity || timeoutMs < 0) {
    await p;
    return;
  }

  const ms = Number.isFinite(timeoutMs) ? timeoutMs : 0;
  let timer;
  try {
    await Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    p.catch(() => {});
  }
}

/** A timed-out cleanup can still complete later. It is not safe to replace its resources. */
export async function cleanupWithin(action, timeoutMs) {
  let completed = false;
  try {
    await awaitWithTimeout(Promise.resolve().then(action).then(result => {
      completed = result !== false;
    }), timeoutMs);
  } catch {
    return false;
  }
  return completed;
}
