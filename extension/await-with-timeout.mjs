/**
 * Wait for a best-effort async operation up to `timeoutMs` without letting a
 * stalled promise block teardown or produce an unhandled rejection if it later
 * rejects. Passing `null`, `undefined`, `Infinity`, or a negative number waits
 * without a timeout; passing `0` yields immediately without waiting.
 *
 * @param {Promise<unknown>|unknown} promise
 * @param {number|null|undefined} timeoutMs
 * @returns {Promise<void>}
 */
export async function awaitWithTimeout(promise, timeoutMs) {
  const p = Promise.resolve(promise);
  if (timeoutMs == null || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    await p;
    return;
  }
  let timer;
  try {
    await Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    p.catch(() => {});
  }
}
