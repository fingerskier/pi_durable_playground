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
import { createController, isTailnetOrigin, serveHttp, serveSocket } from "./bridge.js";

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

async function openSse(url, headers = {}) {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  assert.equal(res.status, 200, `Expected 200 from ${url}, got ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const events = [];
  const waiters = [];

  (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const msg = JSON.parse(line.slice(6));
            events.push(msg);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(msg)) {
                waiters.splice(i, 1)[0].resolve(msg);
              }
            }
          }
        }
      }
    } catch {}
  })();

  function waitFor(pred, timeoutMs = 5000) {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for SSE event")),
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
    events,
    waitFor,
    close: () => controller.abort(),
  };
}

test("serveHttp streams SSE events, dispatches commands, enforces token & loopback guard, and survives client detach", async (t) => {
  const { harness, models, registry } = await makeHarness();
  t.after(() => harness.close(ctx));

  await assert.rejects(
    () => serveHttp(harness, { port: 0, host: "0.0.0.0" }),
    /non-loopback/i,
  );

  const token = "secret-mobile-token";
  const srv = await serveHttp(harness, {
    port: 0,
    token,
    corsOrigin: (origin) => (isTailnetOrigin(origin) ? origin : null),
    models: () => models,
    registry,
    defaultAgent: { model: { provider: "faux", modelId: "faux-1" }, maxTurns: 6 },
    staticDir: join(import.meta.dirname, "mobile"),
    info: { agentName: "http-demo" },
  });
  t.after(() => srv.close());

  const base = `http://127.0.0.1:${srv.address.port}`;

  // Health probe without token reports authRequired + authenticated=false without leaking info
  const hUnauth = await fetch(`${base}/api/health`).then((r) => r.json());
  assert.equal(hUnauth.ok, true);
  assert.equal(hUnauth.authRequired, true);
  assert.equal(hUnauth.authenticated, false);
  assert.equal(hUnauth.info, undefined);

  // Health probe with token returns authenticated=true and info
  const hAuthRes = await fetch(`${base}/api/health`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: "https://omarchy.tail1661e1.ts.net:7743",
    },
  });
  assert.equal(
    hAuthRes.headers.get("access-control-allow-origin"),
    "https://omarchy.tail1661e1.ts.net:7743",
  );
  const hAuth = await hAuthRes.json();
  assert.equal(hAuth.authenticated, true);
  assert.equal(hAuth.info.agentName, "http-demo");
  assert.equal(hAuth.info.endpoints.http, base);
  assert.equal(hAuth.info.endpoints.httpPort, srv.address.port);
  assert.equal(hAuth.info.endpoints.authRequired, true);

  // Non-tailnet origin does not receive CORS allow-origin
  const evilOriginRes = await fetch(`${base}/api/health`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(evilOriginRes.headers.get("access-control-allow-origin"), null);

  // Unauthorized SSE (including ?token= in URL) & command rejected
  const badSse = await fetch(`${base}/api/events`);
  assert.equal(badSse.status, 401);
  const queryTokenSse = await fetch(`${base}/api/events?token=${encodeURIComponent(token)}`);
  assert.equal(queryTokenSse.status, 401);
  const badCmd = await fetch(`${base}/api/command`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: "x", op: "ping" }),
  });
  assert.equal(badCmd.status, 401);

  // Static PWA file served safely; path traversal blocked
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(await htmlRes.text(), /Pi\.Durable Remote/);
  const traversalRes = await fetch(`${base}/../package.json`);
  assert.equal(traversalRes.status, 404);

  // Connect client 1 via SSE (Authorization: Bearer header) and send a prompt
  const c1 = await openSse(`${base}/api/events`, {
    Authorization: `Bearer ${token}`,
  });
  t.after(() => c1.close());
  const ready = await c1.waitFor((m) => m.ready === true && m.sessionId);

  const sendRes = await fetch(`${base}/api/command`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      sessionId: ready.sessionId,
      op: "send",
      value: "hello from mobile",
    }),
  });
  assert.equal(sendRes.status, 200);

  const done = await c1.waitFor((m) => m.result?.status === "done");
  assert.equal(done.result.status, "done");

  // Detach client 1 and verify client 2 still sees the conversation
  const detachRes = await fetch(`${base}/api/command`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ sessionId: ready.sessionId, op: "detach" }),
  });
  assert.equal(detachRes.status, 200);
  c1.close();

  const c2 = await openSse(`${base}/api/events`, {
    Authorization: `Bearer ${token}`,
  });
  t.after(() => c2.close());
  await c2.waitFor((m) => m.ready === true);
  assert.ok(
    c2.events.some(
      (m) =>
        m.view && JSON.stringify(m.view.entries).includes("Echo · hello from mobile"),
    ),
  );
  c2.close();
});

