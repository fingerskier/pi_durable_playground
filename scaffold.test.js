import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  inspectProjectDir,
  saveAgentConfig,
  scaffoldProject,
} from "./scaffold.js";

test("scaffoldProject creates agent.config.json + auto-loaded extensions and inspectProjectDir discovers them", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scaffold-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const target = join(dir, "my-agent");
  const created = scaffoldProject(target, { name: "My Agent" });
  assert.equal(created.name, "my-agent");
  assert.ok(existsSync(join(target, "package.json")));
  assert.ok(existsSync(join(target, "agent.config.json")));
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
  scaffoldProject(partial, { name: "Partial" });
  rmSync(join(partial, "package.json"));
  assert.throws(
    () => scaffoldProject(partial, { name: "Partial" }),
    /already contains/,
  );

  // Generated JS files pass Node syntax check.
  for (const rel of ["index.js", "auth-store.js", "bridge.js", "login.js", "extensions/lab.js"]) {
    const chk = spawnSync(process.execPath, ["--check", join(target, rel)], {
      encoding: "utf8",
    });
    assert.equal(chk.status, 0, `${rel} syntax error: ${chk.stderr}`);
  }

  // inspectProjectDir discovers agent.config.json, static module hints, and data files.
  writeFileSync(join(target, "data", "state.sqlite"), "");
  writeFileSync(join(target, "data", "playground.sock"), "");
  const info = inspectProjectDir(target);
  assert.equal(info.exists, true);
  assert.equal(info.packageName, "my-agent");
  assert.equal(info.hasAgentConfig, true);
  assert.equal(info.agentConfig.storage.kind, "sqlite");
  assert.equal(info.modules.length, 1);
  assert.equal(info.modules[0].file, "lab.js");
  assert.equal(info.modules[0].extensionName, "lab");
  assert.deepEqual(info.modules[0].tools, ["delay", "delegate"]);
  assert.equal(info.modules[0].enabled, true);
  assert.equal(info.sqliteFiles.length, 1);
  assert.equal(info.socketFiles.length, 1);
  assert.equal(info.suggestedCommand, "node index.js --stdio");
  assert.equal(info.suggestedEndpoint, join(target, "data", "playground.sock"));
  assert.equal(info.suggestedDbPath, join(target, "data", "state.sqlite"));

  // Projects with custom scripts.stdio (e.g. TypeScript src/index.ts) suggest that exact command.
  const tsDir = join(dir, "ts-agent");
  scaffoldProject(tsDir, { name: "TS Agent" });
  writeFileSync(
    join(tsDir, "package.json"),
    JSON.stringify({
      name: "ts-agent",
      scripts: { stdio: "node --env-file-if-exists=.env src/index.ts --stdio" },
    }),
  );
  const tsInfo = inspectProjectDir(tsDir);
  assert.equal(
    tsInfo.suggestedCommand,
    "node --env-file-if-exists=.env src/index.ts --stdio",
  );

  // saveAgentConfig normalizes fields and toggles disabled extensions.
  const updated = saveAgentConfig(target, {
    ...info.agentConfig,
    storage: { kind: "memory", path: "./data/state.sqlite" },
    settings: { ...info.agentConfig.settings, toolExecution: "sequential", restartLimit: 2 },
    extensions: { disabled: ["lab.js", "../escape.js"] },
  });
  assert.equal(updated.storage.kind, "memory");
  assert.equal(updated.settings.toolExecution, "sequential");
  assert.equal(updated.settings.restartLimit, 2);
  assert.deepEqual(updated.extensions.disabled, ["lab.js"]);

  const after = inspectProjectDir(target);
  assert.equal(after.modules[0].enabled, false);

  // Refuses to overwrite a symlinked agent.config.json.
  const symDir = join(dir, "sym-agent");
  scaffoldProject(symDir, { name: "Sym" });
  rmSync(join(symDir, "agent.config.json"));
  symlinkSync(join(target, "agent.config.json"), join(symDir, "agent.config.json"));
  assert.throws(() => saveAgentConfig(symDir, updated), /symlinked/);

  // Preserves unknown custom keys in agent.config.json and rejects malformed JSON.
  const customDir = join(dir, "custom-agent");
  scaffoldProject(customDir, { name: "Custom" });
  writeFileSync(
    join(customDir, "agent.config.json"),
    JSON.stringify({ customKey: "keep-me", prompt: "hi" }),
  );
  const merged = saveAgentConfig(customDir, { prompt: "updated" });
  assert.equal(merged.customKey, "keep-me");
  assert.equal(merged.prompt, "updated");

  // Source-only .ts modules are discovered with autoLoaded=false.
  writeFileSync(
    join(customDir, "extensions", "draft.ts"),
    'export default defineExtension({ name: "draft", tools: [] });',
  );
  const customInfo = inspectProjectDir(customDir);
  const tsMod = customInfo.modules.find((m) => m.file === "draft.ts");
  assert.equal(tsMod.autoLoaded, false);
  assert.equal(tsMod.enabled, false);
  assert.equal(customInfo.usesAgentConfig, true);

  writeFileSync(join(customDir, "agent.config.json"), "{broken json");
  const brokenInfo = inspectProjectDir(customDir);
  assert.ok(brokenInfo.agentConfigError);
  assert.equal(brokenInfo.agentConfig, null);
  assert.throws(() => saveAgentConfig(customDir, { prompt: "x" }), /invalid JSON/);
});

test("scaffolded project boots from agent.config.json and auto-loads or skips extensions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scaffold-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const target = join(dir, "live-agent");
  scaffoldProject(target, {
    name: "Live Agent",
    agentConfig: { storage: { kind: "memory" } },
  });
  // Reuse workspace node_modules so the generated project can run offline in tests.
  symlinkSync(
    join(import.meta.dirname, "node_modules"),
    join(target, "node_modules"),
  );

  async function runOnce() {
    const child = spawn(process.execPath, ["index.js", "--stdio"], {
      cwd: target,
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    });
    const msgs = [];
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 5000);
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.trim()) return;
        const m = JSON.parse(line);
        msgs.push(m);
        if (m.ready) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await ready;
    child.stdin.write(JSON.stringify({ op: "close" }) + "\n");
    const code = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(code, 0);
    return msgs;
  }

  const msgs1 = await runOnce();
  const list1 = msgs1.find((m) => m.registry);
  assert.ok(list1.registry.extensions.some((e) => e.name === "preamble"));
  assert.ok(list1.registry.extensions.some((e) => e.name === "lab"));
  assert.deepEqual(
    list1.registry.tools.map((t) => t.name).sort(),
    ["delay", "delegate"],
  );

  // Disable lab.js via agent.config.json and verify it is skipped on next boot.
  const info = inspectProjectDir(target);
  saveAgentConfig(target, {
    ...info.agentConfig,
    extensions: { disabled: ["lab.js"] },
  });
  const msgs2 = await runOnce();
  const list2 = msgs2.find((m) => m.registry);
  assert.ok(list2.registry.extensions.some((e) => e.name === "preamble"));
  assert.equal(
    list2.registry.extensions.some((e) => e.name === "lab"),
    false,
  );
  assert.equal(list2.registry.tools.length, 0);
});
