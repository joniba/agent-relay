const RETRY_DELAYS_MS = [10, 20, 40, 80, 100];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Briefly retry Windows sharing failures without releasing the staged file. */
export function renameWithRetrySync(rename, { platform = process.platform, sleep = sleepSync, beforeRetry } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      rename();
      return;
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (platform !== "win32" || delay === undefined ||
          !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) {
        throw error;
      }
      sleep(delay);
      beforeRetry?.(error);
    }
  }
}
