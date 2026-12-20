import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renameWithRetrySync } from "./atomic-rename.mjs";

const defaultFs = { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync };

function sessionKey(sessionId) {
  return createHash("sha256").update(sessionId).digest("hex");
}

function removeFile(fs, path) {
  try {
    fs.unlinkSync(path);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

function writeAtomic(fs, path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameWithRetrySync(() => fs.renameSync(temporary, path));
  } catch (err) {
    try {
      removeFile(fs, temporary);
    } catch {
      // Never mask the primary write/rename failure with a cleanup error.
    }
    throw err;
  }
}

/**
 * Publish the registration result locally, independent of the active transport.
 * The current-owner pointer changes only at startup. Each runtime updates and
 * removes only its own snapshot, so delayed callbacks cannot overwrite a newer
 * runtime's identity. Only successful registration/name-change events write a
 * name; there is no background refresh or time-based expiration.
 */
export function createRegisteredNamePublisher({ dir, sessionId, deps = {}, isStopped }) {
  if (typeof sessionId !== "string" || !sessionId) throw new Error("session id is required");
  if (isStopped?.()) return null;
  const fs = deps.fs ?? defaultFs;
  const directory = join(dir, "registered-names");
  const key = sessionKey(sessionId);
  const owner = randomUUID();
  const path = join(directory, `${key}.${owner}.json`);
  const pointer = join(directory, `${key}.current`);
  const record = { sessionId, owner, pid: process.pid };
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // Pointing to this runtime's absent snapshot hides the previous run's name
  // while connecting without pre-creating a file that initial publish must overwrite.
  writeAtomic(fs, pointer, owner);
  let closed = false;
  let publishedName = null;

  function writeName(name) {
    try {
      writeAtomic(fs, path, { ...record, name });
    } catch (err) {
      publishedName = null;
      // Do not leave a previous alias displayable after registration changed it.
      try {
        removeFile(fs, path);
      } catch (invalidationError) {
        throw new AggregateError([err, invalidationError], "statusline name write and invalidation failed");
      }
      throw err;
    }
  }

  return {
    publish(name) {
      if (closed) throw new Error("registered-name publisher is closed");
      if (typeof name !== "string" || !name) throw new Error("registered name is required");
      if (name === publishedName) return;
      writeName(name);
      publishedName = name;
    },
    close() {
      closed = true;
      removeFile(fs, path);
    },
  };
}

/** Two small local reads and lifetime checks; never contacts a transport. */
export function readRegisteredName(sessionId, { dir }) {
  const directory = join(dir, "registered-names");
  const key = sessionKey(sessionId);
  let record;
  try {
    const owner = JSON.parse(readFileSync(join(directory, `${key}.current`), "utf8"));
    if (typeof owner !== "string" || !/^[a-f0-9-]{36}$/.test(owner)) return null;
    record = JSON.parse(readFileSync(join(directory, `${key}.${owner}.json`), "utf8"));
    if (record?.owner !== owner) return null;
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  if (
    record?.sessionId !== sessionId ||
    typeof record.name !== "string" || !record.name ||
    !Number.isSafeInteger(record.pid) || record.pid <= 0
  ) return null;
  try {
    process.kill(record.pid, 0);
  } catch (err) {
    if (err.code === "ESRCH") return null;
    if (err.code !== "EPERM") throw err;
  }
  return record.name;
}
