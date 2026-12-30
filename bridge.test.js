import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
  section,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj } from "@earendil-works/pi-schema";
import { FileCredentialStore } from "./auth-store.js";
import { createController, serveSocket } from "./bridge.js";

async function makeHarness(storage = new MemoryStorage(), readOnly = false) {
  const models = createModels();
  const faux = fauxProvider({ tokensPerSecond: 100 });
  function reply({ messages }) {
    faux.appendResponses([reply]);
    const last = messages.at(-1);
    const body =
      typeof last.content === "string"
        ? last.content
        : last.content?.map((x) => x.text).join(" ");
    return fauxAssistantMessage("Echo · " + body);
  }
  faux.setResponses([reply]);
  models.setProvider(faux.provider);

  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "demo",
      sections: [section("intro", () => "Hello", { tag: false })],
      tools: [
        defineTool({
          name: "noop",
          description: "No-op test tool",
          parameters: obj({}),
          replay: "safe",
          execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
        }),
      ],
    }),
  );

  const harness = await Harness.open(
    storage,
    { models: () => models, registry, readOnly },
    ctx,
  );
  if (!readOnly) harness.resume();
  return { harness, models, registry };
}

function connectSocket(target) {
  const sock =
    typeof target === "string"
      ? createConnection({ path: target })
      : createConnection(target);
  const messages = [];
  const waiters = [];
  createInterface({ input: sock }).on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(msg)) {
        const [{ resolve }] = waiters.splice(i, 1);
        resolve(msg);
      }
    }
  });
  const closed = new Promise((resolve) => sock.once("close", resolve));
  function waitFor(pred, timeoutMs = 5000) {
    const existing = messages.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for socket message")),
        timeoutMs,
      );
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }
  return {
    sock,
    messages,
    closed,
    waitFor,
    send: (o) => sock.write(JSON.stringify(o) + "\n"),
    raw: (s) => sock.write(s + "\n"),
  };
}

test("createController handles registry introspection, configure, fork, history, and readOnly", async (t) => {
  const { harness, models, registry } = await makeHarness();
  t.after(() => harness.close(ctx));

  const dir = mkdtempSync(join(tmpdir(), "ctrl-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentials = new FileCredentialStore(join(dir, "auth.json"));
  await credentials.modify("openai-codex", async () => ({
    type: "oauth",
    access: "secret-access",
    refresh: "secret-refresh",
    expires: 1900000000000,
  }));

  const controller = createController(harness, {
    registry,
    models,
    credentials,
    defaultAgent: { model: { provider: "faux", modelId: "faux-1" }, maxTurns: 6 },
  });
  const state = {};
  const client = await controller.attachClient((d) => Object.assign(state, d));
  t.after(() => client.detach());

  assert.equal(state.registry.extensions[0].name, "demo");
  assert.equal(state.registry.tools[0].name, "noop");
  assert.equal(state.providerAuth.faux.authenticated, true);
  assert.equal(state.providerAuth.faux.source, "offline");
  assert.equal(state.providerAuth["openai-codex"].authenticated, true);
  assert.equal(state.providerAuth["openai-codex"].source, "oauth");
  assert.equal("access" in state.providerAuth["openai-codex"], false);

  await client.command({
    op: "configure",
    value: {
      model: { provider: "faux", modelId: "faux-1" },
      maxTurns: 4,
      tools: true,
      thinkingLevel: "low",
      instructions: "Be concise.",
      cwd: "/tmp/work",
    },
  });
  await client.command({ op: "send", value: "hello" });
  for (let i = 0; i < 100 && !state.result; i++) await sleep(20);
  assert.equal(state.result.status, "done");
  assert.equal(state.resultConversationId, state.id);

  await client.command({ op: "inspect" });
  assert.equal(state.inspection.agent.thinkingLevel, "low");
  assert.equal(state.inspection.agent.instructions, "Be concise.");
  assert.equal(state.inspection.agent.cwd, "/tmp/work");

  await client.command({ op: "history" });
  assert.ok(state.history.items.length >= 2);
});

test("serveSocket allows attach, detach without stopping daemon, and reconnect over Unix socket", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-sock-"));
  const socketPath = join(dir, "playground.sock");
  const { harness, models, registry } = await makeHarness();
  const srv = await serveSocket(harness, {
    socketPath,
    registry,
    models,
    defaultAgent: { model: { provider: "faux", modelId: "faux-1" }, maxTurns: 6 },
  });
  t.after(async () => {
    await srv.close();
    await harness.close(ctx);
    rmSync(dir, { recursive: true, force: true });
  });

  const c1 = connectSocket(socketPath);
  await c1.waitFor((m) => m.ready === true);
  c1.raw("{invalid");
  const err = await c1.waitFor((m) => typeof m.error === "string");
  assert.ok(err.error.length > 0);

  c1.send({ op: "send", value: "from-client-1" });
  const done = await c1.waitFor((m) => m.result?.status === "done");
  assert.equal(done.result.status, "done");
  c1.send({ op: "detach" });
  await c1.closed;

  // Daemon is still running; a second client attaches and sees the prior conversation.
  const c2 = connectSocket(socketPath);
  await c2.waitFor((m) => m.ready === true);
  const view = await c2.waitFor(
    (m) => m.view && JSON.stringify(m.view.entries).includes("from-client-1"),
  );
  assert.ok(view);
  c2.send({ op: "detach" });
  await c2.closed;

  // Second daemon refuses to hijack the live socket path, and refuses non-socket files.
  await assert.rejects(
    serveSocket(harness, { socketPath }),
    /already listening/,
  );
  const regularFile = join(dir, "not-a-socket.txt");
  writeFileSync(regularFile, "keep me");
  await assert.rejects(
    serveSocket(harness, { socketPath: regularFile }),
    /non-socket/,
  );

  // TCP mode refuses non-loopback host unless allowRemote is explicitly set.
  await assert.rejects(
    serveSocket(harness, { host: "0.0.0.0", port: 4123 }),
    /non-loopback/,
  );
});

test("observe.js does not mutate an unrelated SQLite database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "observe-ro-"));
  const otherDb = join(dir, "other.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = new DatabaseSync(otherDb);
  db.exec("CREATE TABLE unrelated (id INTEGER)");
  db.close();

  const child = spawn(process.execPath, ["observe.js", "--", otherDb], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    child.once("close", (code) => {
      try {
        assert.notEqual(code, 0);
        const after = new DatabaseSync(otherDb, { readOnly: true });
        const tables = after
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
          .all()
          .map((r) => r.name);
        after.close();
        assert.deepEqual(tables, ["unrelated"]);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });
});

test("observe.js inspects an existing SQLite database read-only and rejects writes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "observe-test-"));
  const dbPath = join(dir, "state.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Seed a real SQLite database
  const { harness, models, registry } = await makeHarness(
    await openNodeSqliteStorage(dbPath),
  );
  const controller = createController(harness, {
    registry,
    models,
    defaultAgent: { model: { provider: "faux", modelId: "faux-1" }, maxTurns: 6 },
  });
  const state = {};
  const client = await controller.attachClient((d) => Object.assign(state, d));
  await client.command({ op: "send", value: "seeded-entry" });
  for (let i = 0; i < 100 && !state.result; i++) await sleep(20);
  await client.detach();
  await harness.close(ctx);

  // Spawn observe.js against the seeded DB
  const child = spawn(process.execPath, ["observe.js", "--", dbPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  });
  const msgs = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(m)) waiters.splice(i, 1)[0].resolve(m);
    }
  });
  const waitFor = (pred) =>
    msgs.find(pred)
      ? Promise.resolve(msgs.find(pred))
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timeout")), 5000);
          waiters.push({
            pred,
            resolve: (m) => {
              clearTimeout(timer);
              resolve(m);
            },
          });
        });

  await waitFor((m) => m.ready === true);
  assert.ok(
    msgs.some(
      (m) => m.view && JSON.stringify(m.view.entries).includes("seeded-entry"),
    ),
  );

  // Mutations are rejected in read-only observer mode.
  child.stdin.write(JSON.stringify({ op: "new" }) + "\n");
  const err = await waitFor((m) => typeof m.error === "string");
  assert.match(err.error, /read-only/i);

  child.stdin.write(JSON.stringify({ op: "close" }) + "\n");
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0);
});
