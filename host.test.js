import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

function startHost(t, home, name, extraArgs = []) {
  const child = spawn(process.execPath, ["host.js", name, ...extraArgs], {
    env: { ...process.env, PI_PLAYGROUND_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  });
  const messages = [];
  const waiters = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const [{ resolve }] = waiters.splice(i, 1);
        resolve(msg);
      }
    }
  });
  const closed = new Promise((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal })),
  );
  function waitClose(timeoutMs = 5000) {
    return Promise.race([
      closed,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Timed out waiting for host to close")),
          timeoutMs,
        ),
      ),
    ]);
  }
  function waitFor(pred, timeoutMs = 5000) {
    const existing = messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for host message")),
        timeoutMs,
      );
      waiters.push({
        pred,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
  }
  return {
    child,
    messages,
    waitClose,
    waitFor,
    stderr: () => stderr,
    send: (obj) => child.stdin.write(JSON.stringify(obj) + "\n"),
    raw: (line) => child.stdin.write(line + "\n"),
  };
}

test("host stdio lifecycle, invalid JSON resilience, and exclusive lock", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "playground-host-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const h1 = startHost(t, home, "alpha");
  await h1.waitFor((m) => m.ready === true);

  // Blank lines are ignored; malformed JSON reports an error without killing the host.
  h1.raw("   ");
  h1.raw("{bad json");
  const errMsg = await h1.waitFor((m) => typeof m.error === "string");
  assert.ok(errMsg.error.length > 0);

  // Second host against the same instance fails cleanly due to the SQLite lock.
  const h2 = startHost(t, home, "alpha");
  const h2Exit = await h2.waitClose();
  assert.notEqual(h2Exit.code, 0);
  assert.match(h2.stderr(), /Instance already running/);

  // First host still processes commands and closes cleanly.
  h1.send({ op: "send", value: "ping" });
  const resultMsg = await h1.waitFor((m) => m.result?.status === "done");
  assert.equal(resultMsg.result.status, "done");
  h1.send({ op: "close" });
  const h1Exit = await h1.waitClose();
  assert.equal(h1Exit.code, 0);

  // After clean close, the lock is released and another host can start.
  const h3 = startHost(t, home, "alpha");
  await h3.waitFor((m) => m.ready === true);
  h3.child.stdin.end();
  const h3Exit = await h3.waitClose();
  assert.equal(h3Exit.code, 0);
});

test("host rejects invalid instance name and shuts down cleanly on SIGTERM", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "playground-host-sig-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const bad = startHost(t, home, "../escape");
  const badExit = await bad.waitClose();
  assert.notEqual(badExit.code, 0);
  assert.match(bad.stderr(), /Invalid instance name/);

  const h = startHost(t, home, "beta");
  await h.waitFor((m) => m.ready === true);
  h.child.kill("SIGTERM");
  const exit = await h.waitClose();
  assert.equal(exit.code, 0);

  // Lock must be released after SIGTERM shutdown.
  const h2 = startHost(t, home, "beta");
  await h2.waitFor((m) => m.ready === true);
  h2.send({ op: "close" });
  const exit2 = await h2.waitClose();
  assert.equal(exit2.code, 0);
});

test("host supports --storage=memory, concurrent --read-only observer, and rejects unknown flags", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "playground-host-flags-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const badFlag = startHost(t, home, "gamma", ["--unknown"]);
  const badExit = await badFlag.waitClose();
  assert.notEqual(badExit.code, 0);
  assert.match(badFlag.stderr(), /Unknown option/);

  // Two memory hosts with the same name do not contend on a SQLite lock.
  const m1 = startHost(t, home, "scratch", ["--storage=memory"]);
  const m2 = startHost(t, home, "scratch", ["--storage=memory"]);
  await m1.waitFor((m) => m.ready === true);
  await m2.waitFor((m) => m.ready === true);
  m1.send({ op: "close" });
  m2.send({ op: "close" });
  assert.equal((await m1.waitClose()).code, 0);
  assert.equal((await m2.waitClose()).code, 0);

  // Instance names starting with '-' work when passed after '--'.
  const dash = startHost(t, home, "--storage=memory", ["--", "-demo"]);
  await dash.waitFor((m) => m.ready === true);
  dash.send({ op: "close" });
  assert.equal((await dash.waitClose()).code, 0);

  // Read-only viewer can attach alongside a running read-write SQLite host.
  const rw = startHost(t, home, "shared", ["--storage=sqlite"]);
  await rw.waitFor((m) => m.ready === true);
  const ro = startHost(t, home, "shared", ["--storage=sqlite", "--read-only"]);
  await ro.waitFor((m) => m.ready === true);
  const roList = await ro.waitFor((m) => m.runtimeOptions?.readOnly === true);
  assert.equal(roList.runtimeOptions.readOnly, true);
  ro.send({ op: "close" });
  rw.send({ op: "close" });
  assert.equal((await ro.waitClose()).code, 0);
  assert.equal((await rw.waitClose()).code, 0);
});
