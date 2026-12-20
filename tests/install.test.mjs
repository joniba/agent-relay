import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../scripts/install.mjs", import.meta.url));

test("an installer without the source tree can still run maintenance commands", (t) => {
  const home = mkdtempSync(join(tmpdir(), "relay-standalone-install-"));
  t.after(() => rmSync(home, { recursive: true }));
  const standalone = join(home, "scripts", "install.mjs");
  mkdirSync(dirname(standalone), { recursive: true });
  copyFileSync(installer, standalone);
  const result = spawnSync(process.execPath, [standalone, "--uninstall"], {
    encoding: "utf8", env: { ...process.env, COPILOT_HOME: home }, timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Nothing installed/);
});

test("Windows core upgrades retry transient rename errors and preserve the old file on persistent contention", {
  skip: process.platform !== "win32",
}, async (t) => {
  for (const persistent of [false, true]) {
    await t.test(persistent ? "persistent sharing error" : "transient sharing error", (t) => {
      const home = mkdtempSync(join(tmpdir(), "relay-rename-install-"));
      t.after(() => rmSync(home, { recursive: true }));
      const core = join(home, "extensions", "agent-relay");
      const target = join(core, "bin", "agent-relay-statusline.mjs");
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, "// original status line");
      const settings = join(home, "settings.json");
      writeFileSync(settings, '{"statusLine":{"command":"original"}}');
      const preload = `data:text/javascript;base64,${Buffer.from(`
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const rename = fs.renameSync;
        let targetAttempts = 0;
        fs.renameSync = (src, dst) => {
          if (dst === ${JSON.stringify(target)} && (++targetAttempts === 1 || ${persistent})) {
            throw Object.assign(new Error("simulated sharing failure"), { code: "EPERM" });
          }
          return rename(src, dst);
        };
        syncBuiltinESMExports();
      `).toString("base64")}`;
      const result = spawnSync(process.execPath, ["--import", preload, installer, "--no-statusline"], {
        encoding: "utf8", env: { ...process.env, COPILOT_HOME: home }, timeout: 15_000,
      });
      assert.ifError(result.error);
      assert.equal(readFileSync(settings, "utf8"), '{"statusLine":{"command":"original"}}');
      assert.deepEqual(readdirSync(dirname(target)), ["agent-relay-statusline.mjs"]);
      if (persistent) {
        assert.equal(result.status, 1);
        assert.match(result.stderr, /could not write.*simulated sharing failure/);
        assert.equal(readFileSync(target, "utf8"), "// original status line");
      } else {
        assert.equal(result.status, 0, result.stderr);
        assert.notEqual(readFileSync(target, "utf8"), "// original status line");
        const statusline = spawnSync(process.execPath, [target], {
          input: "{}", encoding: "utf8", timeout: 15_000,
        });
        assert.ifError(statusline.error);
        assert.equal(statusline.status, 0, statusline.stderr);
        assert.equal(statusline.stdout, "");
      }
    });
  }
});
