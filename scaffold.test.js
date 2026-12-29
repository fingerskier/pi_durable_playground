import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectProjectDir, scaffoldProject } from "./scaffold.js";

test("scaffoldProject creates a standalone valid Node.js Pi.Durable project and inspectProjectDir reads it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scaffold-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const target = join(dir, "my-agent");
  const created = scaffoldProject(target, { name: "My Agent" });
  assert.equal(created.name, "my-agent");
  assert.ok(existsSync(join(target, "package.json")));
  assert.ok(existsSync(join(target, "index.js")));
  assert.ok(existsSync(join(target, "bridge.js")));
  assert.ok(existsSync(join(target, "extensions", "lab.js")));
  assert.ok(existsSync(join(target, "README.md")));

  // Refuses to overwrite existing package.json or any other scaffold target file.
  assert.throws(
    () => scaffoldProject(target, { name: "My Agent" }),
    /already contains/,
  );
  const partial = join(dir, "partial-agent");
  rmSync(partial, { recursive: true, force: true });
  scaffoldProject(partial, { name: "Partial" });
  rmSync(join(partial, "package.json"));
  assert.throws(
    () => scaffoldProject(partial, { name: "Partial" }),
    /already contains/,
  );

  // Generated JS files pass Node syntax check.
  for (const rel of ["index.js", "bridge.js", "extensions/lab.js"]) {
    const chk = spawnSync(process.execPath, ["--check", join(target, rel)], {
      encoding: "utf8",
    });
    assert.equal(chk.status, 0, `${rel} syntax error: ${chk.stderr}`);
  }

  // inspectProjectDir detects package metadata and data files.
  writeFileSync(join(target, "data", "state.sqlite"), "");
  writeFileSync(join(target, "data", "playground.sock"), "");
  const info = inspectProjectDir(target);
  assert.equal(info.exists, true);
  assert.equal(info.packageName, "my-agent");
  assert.ok(info.piDurableVersion);
  assert.ok(info.scripts.includes("start"));
  assert.ok(info.scripts.includes("stdio"));
  assert.equal(info.sqliteFiles.length, 1);
  assert.equal(info.socketFiles.length, 1);
});
