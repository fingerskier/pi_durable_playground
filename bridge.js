import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createInterface } from "node:readline";
import { createConnection, createServer } from "node:net";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { extname, join, resolve, sep } from "node:path";

const OWNERLESS = { ownership: { kind: "ownerless" } };
const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function summarizeRegistry(registry) {
  if (!registry?.snapshot) return { extensions: [], tools: [], sections: [] };
  const snap = registry.snapshot();
  return {
    extensions: snap.installed().map((ext) => ({
      name: ext.name,
      tools: (ext.tools || []).map((t) => ({
        name: t.name,
        description: t.description || "",
      })),
      sections: (ext.sections || []).map((s) => s.name),
    })),
    tools: snap.tools().map(({ extension, tool }) => ({
      extension: extension.name,
      name: tool.name,
      description: tool.description || "",
    })),
    sections: snap.sections().map(({ extension, section }) => ({
      extension: extension.name,
      name: section.name,
    })),
  };
}

function listModels(models) {
  if (!models) return [];
  const resolved = typeof models === "function" ? models() : models;
  if (!resolved) return [];
  const out = [];
  if (typeof resolved.getProviders === "function") {
    for (const p of resolved.getProviders()) {
      const providerId = p.id || p.name || "unknown";
      for (const m of p.getModels?.() || []) {
        out.push({ provider: providerId, modelId: m.id });
      }
    }
  } else if (Array.isArray(resolved)) {
    return resolved;
  }
  return out;
}

const HOST_ENV_HINTS = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  together: "TOGETHER_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
};

async function summarizeProviderAuth(models, credentials) {
  const out = {};
  const stored = new Map();
  if (credentials?.list) {
    try {
      for (const info of await credentials.list()) {
        stored.set(info.providerId, info.type);
      }
    } catch {}
  }
  const resolved = typeof models === "function" ? models() : models;
  const providerIds = new Set(stored.keys());
  if (resolved && typeof resolved.getProviders === "function") {
    for (const p of resolved.getProviders()) {
      if (p?.id) providerIds.add(p.id);
    }
  }
  for (const id of providerIds) {
    if (id === "faux") {
      out[id] = { authenticated: true, source: "offline" };
    } else if (stored.has(id)) {
      out[id] = { authenticated: true, source: stored.get(id) };
    } else if (Object.hasOwn(HOST_ENV_HINTS, id) && process.env[HOST_ENV_HINTS[id]]) {
      out[id] = { authenticated: true, source: "env" };
    } else {
      out[id] = { authenticated: false, source: "none" };
    }
  }
  return out;
}

/**
 * Create a multi-client controller around any Pi.Durable Harness.
 * Clients can attach and detach independently (essential for daemon/socket mode)
 * without closing the underlying Harness.
 */
export function createController(harness, options = {}) {
  const readOnly = Boolean(options.readOnly);
  const registry = options.registry || null;
  const models = options.models || null;
  const credentials = options.credentials || null;
  const info = options.info || {};
  const defaultAgent = options.defaultAgent || undefined;

  async function scanAllConversations() {
    return harness.commit(async (tx) => {
      let cursor;
      const rows = [];
      do {
        const page = await tx.scanConversations({}, 100, cursor);
        rows.push(...page.items);
        cursor = page.next;
      } while (cursor);
      return rows;
    }, ctx);
  }

  async function attachClient(emit) {
    let detached = false;
    let current = null;
    let watch = null;

    const safeEmit = (data) => {
      if (!detached) emit(data);
    };

    const graph = await harness.watchTaskGraph(ctx);
    safeEmit({ graph: graph.value });
    graph.start((call) => {
      if (call.kind === "value") safeEmit({ graph: call.value });
    });

    async function select(conv) {
      if (!conv) throw Error("Conversation not found");
      await watch?.stop();
      current = conv;
      watch = await conv.watch(ctx);
      const show = (value) => {
        if (!detached && current === conv) safeEmit({ view: value, id: conv.id });
      };
      show(watch.value);
      watch.start((call) => {
        if (call.kind === "value") show(call.value);
      });
    }

    async function list() {
      const conversations = await scanAllConversations();
      const providerAuth = await summarizeProviderAuth(models, credentials);
      safeEmit({
        conversations,
        registry: summarizeRegistry(registry),
        models: listModels(models),
        providerAuth,
        runtimeOptions: { readOnly, ...info },
      });
    }

    const existing = await scanAllConversations();
    if (existing.length) {
      await select(await harness.conversation(existing[0].id, ctx));
    } else if (!readOnly) {
      const root = await harness.root(
        ctx,
        defaultAgent ? { agent: defaultAgent } : undefined,
      );
      await select(root);
    } else {
      safeEmit({ view: null, id: null });
    }
    await list();

    const unsubRegistry = registry?.subscribe
      ? registry.subscribe(() => {
          if (!detached) list().catch(() => {});
        })
      : null;

    function requireConversation() {
      if (!current) throw Error("No conversation selected");
      return current;
    }

    async function command({ op, value }) {
      switch (op) {
        case "ping":
          return safeEmit({ pong: true });
        case "sync":
          safeEmit({ graph: graph.value });
          if (current && watch) {
            safeEmit({ view: watch.value, id: current.id });
          } else {
            safeEmit({ view: null, id: null });
          }
          return list();
        case "list":
          return list();
        case "select":
          return select(await harness.conversation(value, ctx));
        case "new": {
          if (readOnly) throw Error("Instance is read-only");
          const created = await harness.createConversation(
            defaultAgent ? { ...OWNERLESS, agent: defaultAgent } : OWNERLESS,
            ctx,
          );
          await select(created);
          return list();
        }
        case "fork": {
          if (readOnly) throw Error("Instance is read-only");
          await select(await requireConversation().fork(value, OWNERLESS, ctx));
          return list();
        }
        case "configure": {
          if (readOnly) throw Error("Instance is read-only");
          const conv = requireConversation();
          if (
            value?.maxTurns !== undefined &&
            value.maxTurns !== null &&
            (!Number.isInteger(value.maxTurns) || value.maxTurns < 1)
          )
            throw Error(
              "Maximum tool rounds must be a whole number (1 or more).",
            );
          if (value?.thinkingLevel && !THINKING_LEVELS.has(value.thinkingLevel))
            throw Error("Invalid thinking level.");
          const change = {};
          if (value?.model?.provider && value?.model?.modelId)
            change.model = value.model;
          if (value?.maxTurns !== undefined) change.maxTurns = value.maxTurns;
          if ("tools" in (value || {}))
            change.tools = value.tools ? null : [];
          if ("thinkingLevel" in (value || {}))
            change.thinkingLevel = value.thinkingLevel || null;
          if ("instructions" in (value || {}))
            change.instructions =
              typeof value.instructions === "string" &&
              value.instructions.trim()
                ? value.instructions.trim()
                : null;
          if ("cwd" in (value || {}))
            change.cwd =
              typeof value.cwd === "string" && value.cwd.trim()
                ? value.cwd.trim()
                : null;
          await conv.configure(change, ctx);
          return;
        }
        case "send":
        case "steer":
        case "continue": {
          if (readOnly) throw Error("Instance is read-only");
          const conv = requireConversation();
          const submission = await conv.submit(
            op === "continue"
              ? { type: "continue" }
              : {
                  type: "input",
                  content: value,
                  whenBusy: op === "steer" ? "steer" : "followUp",
                },
            ctx,
          );
          const id = conv.id;
          submission
            .wait(ctx)
            .then(async (result) => {
              if (!detached) {
                safeEmit({ result, resultConversationId: id });
                await list();
              }
            })
            .catch((e) => safeEmit({ error: e.message }));
          return;
        }
        case "abort":
          if (readOnly) throw Error("Instance is read-only");
          return requireConversation().abort(ctx, { background: true });
        case "cancel":
          if (readOnly) throw Error("Instance is read-only");
          return harness.abortTask(value, ctx);
        case "compact":
          if (readOnly) throw Error("Instance is read-only");
          return requireConversation().compact(value || undefined, ctx);
        case "reset":
          if (readOnly) throw Error("Instance is read-only");
          return requireConversation().reset(value || undefined, ctx);
        case "history": {
          const conv = requireConversation();
          const id = conv.id;
          const page = await conv.entries({}, 25, value || undefined, ctx);
          return safeEmit({ history: page, conversationId: id });
        }
        case "inspect": {
          const conv = current;
          return safeEmit({
            conversationId: conv?.id ?? null,
            inspection: {
              runtime: await harness.inspect(ctx),
              usage: await harness.usage(ctx),
              agent: conv ? await conv.agent(ctx) : null,
              context: conv ? await conv.context(ctx) : null,
              registry: summarizeRegistry(registry),
              providerAuth: await summarizeProviderAuth(models, credentials),
              runtimeOptions: { readOnly, ...info },
            },
          });
        }
        default:
          if (typeof options.onCommand === "function") {
            return options.onCommand({ op, value, emit: safeEmit, list });
          }
          throw Error("Unknown operation: " + op);
      }
    }

    async function detach() {
      if (detached) return;
      detached = true;
      unsubRegistry?.();
      await watch?.stop();
      await graph?.stop();
    }

    return { command, detach };
  }

  return { attachClient };
}

/**
 * Serve a single NDJSON Playground client over stdin/stdout.
 * Closes the Harness cleanly when stdin ends, "close" is received, or SIGTERM/SIGINT arrives.
 */
export async function serveStdio(harness, options = {}) {
  const controller = createController(harness, options);
  let broken = false;
  let stopping = false;
  process.stdout.on("error", () => {
    broken = true;
  });
  const send = (data) => {
    if (!broken && !process.stdout.writableEnded) {
      process.stdout.write(JSON.stringify(data) + "\n");
    }
  };
  const lines = createInterface({ input: process.stdin });
  const stop = () => {
    stopping = true;
    lines.close();
  };
  lines.once("close", () => {
    stopping = true;
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);

  const client = await controller.attachClient(send);
  try {
    if (!stopping) {
      send({ ready: true });
      for await (const line of lines) {
        if (stopping) break;
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.op === "close") break;
          await client.command(msg);
        } catch (e) {
          send({ error: e.message });
        }
      }
    }
  } finally {
    lines.close();
    await client.detach();
    await harness.close(ctx);
  }
}

async function ensureUnusedSocketPath(socketPath) {
  let st;
  try {
    st = lstatSync(socketPath);
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw e;
  }
  if (!st.isSocket()) {
    throw Error("Refusing to overwrite non-socket path: " + socketPath);
  }
  const active = await new Promise((resolve) => {
    const probe = createConnection({ path: socketPath });
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (active) {
    throw Error("Another daemon is already listening on " + socketPath);
  }
  unlinkSync(socketPath);
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Serve multiple attach/detach NDJSON Playground clients over a Unix socket or TCP port.
 * Disconnecting a client leaves the Harness running.
 */
export async function serveSocket(harness, options = {}) {
  const {
    socketPath,
    port,
    host = "127.0.0.1",
    allowRemote = false,
    ...controllerOptions
  } = options;
  if (!socketPath && !port)
    throw Error("serveSocket requires socketPath or port");
  if (!socketPath && !allowRemote && !LOOPBACK_HOSTS.has(host)) {
    throw Error(
      `Refusing to bind unauthenticated TCP bridge on non-loopback host "${host}". Bind to 127.0.0.1 and tunnel over SSH, or pass allowRemote: true.`,
    );
  }
  if (socketPath) await ensureUnusedSocketPath(socketPath);
  const info = controllerOptions.info || (controllerOptions.info = {});
  if (!info.endpoints || typeof info.endpoints !== "object") {
    info.endpoints = {};
  }
  const controller = createController(harness, controllerOptions);
  const clients = new Set();
  const server = createServer((socket) => {
    let broken = false;
    let cleaned = false;
    const send = (data) => {
      if (!broken && !cleaned && !socket.destroyed && socket.writable) {
        socket.write(JSON.stringify(data) + "\n");
      }
    };
    socket.on("error", () => {
      broken = true;
    });
    const rl = createInterface({ input: socket });
    rl.on("error", () => {
      broken = true;
    });
    let clientPromise = null;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      rl.close();
      clients.delete(socket);
      try {
        const c = await clientPromise;
        await c?.detach();
      } catch {}
    };
    clients.add(socket);
    socket.once("close", cleanup);

    clientPromise = controller
      .attachClient(send)
      .then((c) => {
        if (!broken && !cleaned) send({ ready: true });
        return c;
      })
      .catch((e) => {
        send({ error: e.message });
        socket.end();
        return null;
      });

    let queue = Promise.resolve();
    rl.on("line", (line) => {
      if (broken || cleaned || !line.trim()) return;
      queue = queue.then(async () => {
        if (broken || cleaned) return;
        try {
          const msg = JSON.parse(line);
          if (msg.op === "close" || msg.op === "detach") {
            socket.end();
            return;
          }
          const c = await clientPromise;
          if (c && !broken && !cleaned) await c.command(msg);
        } catch (e) {
          send({ error: e.message });
        }
      });
    });
  });

  let createdIno = null;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    if (socketPath) {
      server.listen(socketPath, () => {
        try {
          chmodSync(socketPath, 0o600);
          createdIno = statSync(socketPath).ino;
        } catch {}
        resolve();
      });
    } else {
      server.listen(port, host, resolve);
    }
  });

  const boundAddr = server.address();
  if (socketPath) {
    info.endpoints.socket = socketPath;
  } else if (boundAddr && typeof boundAddr === "object") {
    const h = boundAddr.address.includes(":")
      ? `[${boundAddr.address}]`
      : boundAddr.address;
    info.endpoints.tcp = `${h}:${boundAddr.port}`;
  }

  async function close() {
    for (const s of clients) s.destroy();
    await new Promise((resolve) => server.close(resolve));
    if (socketPath && createdIno !== null) {
      try {
        const st = lstatSync(socketPath);
        if (st.isSocket() && st.ino === createdIno) unlinkSync(socketPath);
      } catch {}
    }
  }

  return { server, address: server.address(), close };
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function tokensMatch(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        const err = new Error("Request body too large");
        err.statusCode = 413;
        rejectBody(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        rejectBody(err);
      }
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      rejectBody(err);
    });
  });
}

const TAILNET_ORIGIN_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9-]+\.ts\.net(?::\d{1,5})?$/i;

export function isTailnetOrigin(origin) {
  return typeof origin === "string" && TAILNET_ORIGIN_RE.test(origin);
}

/**
 * Serve multiple attach/detach Playground clients over HTTP + Server-Sent Events (SSE).
 * Suitable for direct browser / mobile PWA connections (e.g. via Tailscale Serve).
 * Disconnecting a client leaves the Harness running.
 */
export async function serveHttp(harness, options = {}) {
  const {
    port,
    host = "127.0.0.1",
    allowRemote = false,
    token = null,
    corsOrigin = null,
    staticDir = null,
    heartbeatMs = 20000,
    maxSseBufferBytes = 1024 * 1024,
    ...controllerOptions
  } = options;
  if (port === undefined || port === null) {
    throw Error("serveHttp requires port");
  }
  if (!allowRemote && !LOOPBACK_HOSTS.has(host)) {
    throw Error(
      `Refusing to bind HTTP bridge on non-loopback host "${host}". Bind to 127.0.0.1 and expose via Tailscale Serve, or pass allowRemote: true.`,
    );
  }

  const info = controllerOptions.info || (controllerOptions.info = {});
  if (!info.endpoints || typeof info.endpoints !== "object") {
    info.endpoints = {};
  }
  const controller = createController(harness, controllerOptions);
  const sessions = new Map();
  const resolvedStaticDir =
    staticDir && existsSync(staticDir) ? realpathSync(resolve(staticDir)) : null;

  function applyCors(req, res) {
    const reqOrigin = req.headers.origin;
    let allowedOrigin = null;
    if (typeof corsOrigin === "function") {
      allowedOrigin = corsOrigin(reqOrigin) || null;
    } else if (Array.isArray(corsOrigin)) {
      if (reqOrigin && corsOrigin.includes(reqOrigin)) allowedOrigin = reqOrigin;
    } else if (typeof corsOrigin === "string" && corsOrigin) {
      allowedOrigin = corsOrigin;
    }
    if (allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      if (allowedOrigin !== "*") res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization",
      );
      if (req.headers["access-control-request-private-network"] === "true") {
        res.setHeader("Access-Control-Allow-Private-Network", "true");
      }
    }
  }

  function isAuthorized(req) {
    if (!token) return true;
    const auth = req.headers.authorization || "";
    if (auth.startsWith("Bearer ") && tokensMatch(auth.slice(7).trim(), token)) {
      return true;
    }
    return false;
  }

  function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }

  const server = createHttpServer(async (req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      const authed = isAuthorized(req);
      sendJson(res, 200, {
        ok: true,
        transport: "http",
        authRequired: Boolean(token),
        authenticated: authed,
        ...(authed
          ? {
              readOnly: Boolean(controllerOptions.readOnly),
              info: controllerOptions.info || {},
            }
          : {}),
      });
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      if (!isAuthorized(req)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/events") {
        const sessionId = randomUUID();
        let closed = false;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        let clientPromise = null;
        let heartbeat = null;
        const cleanup = async () => {
          if (closed) return;
          closed = true;
          if (heartbeat) clearInterval(heartbeat);
          sessions.delete(sessionId);
          try {
            const c = await clientPromise;
            await c?.detach();
          } catch {}
        };

        const sendEvent = (data) => {
          if (closed || res.writableEnded || res.destroyed) return;
          if (res.writableLength > maxSseBufferBytes) {
            res.destroy();
            cleanup();
            return;
          }
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        };

        heartbeat =
          heartbeatMs > 0
            ? setInterval(() => {
                if (closed || res.writableEnded || res.destroyed) return;
                if (res.writableLength > maxSseBufferBytes) {
                  res.destroy();
                  cleanup();
                  return;
                }
                res.write(": keepalive\n\n");
              }, heartbeatMs)
            : null;
        heartbeat?.unref?.();

        const session = {
          sessionId,
          queue: Promise.resolve(),
          res,
          cleanup,
          get clientPromise() {
            return clientPromise;
          },
        };
        sessions.set(sessionId, session);
        req.once("close", cleanup);
        res.once("close", cleanup);

        sendEvent({ sessionId });
        clientPromise = controller
          .attachClient(sendEvent)
          .then((c) => {
            if (!closed) sendEvent({ ready: true, sessionId });
            return c;
          })
          .catch((e) => {
            sendEvent({ error: e.message });
            res.end();
            cleanup();
            return null;
          });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/command") {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          sendJson(res, e.statusCode || 400, { error: e.message });
          return;
        }
        const { sessionId, op, value } = body || {};
        if (!sessionId || typeof sessionId !== "string") {
          sendJson(res, 400, { error: "Missing sessionId" });
          return;
        }
        if (!op || typeof op !== "string") {
          sendJson(res, 400, { error: "Missing op" });
          return;
        }
        const session = sessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { error: "Unknown or closed session" });
          return;
        }
        if (op === "close" || op === "detach") {
          session.res.end();
          await session.cleanup();
          sendJson(res, 200, { ok: true });
          return;
        }
        try {
          await (session.queue = session.queue
            .catch(() => {})
            .then(async () => {
              const c = await session.clientPromise;
              if (!c || !sessions.has(sessionId)) {
                throw new Error("Session closed");
              }
              await c.command({ op, value });
            }));
          sendJson(res, 200, { ok: true });
        } catch (e) {
          sendJson(res, 400, { error: e.message });
        }
        return;
      }

      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (resolvedStaticDir && (req.method === "GET" || req.method === "HEAD")) {
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(url.pathname);
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Bad request");
        return;
      }
      const rel = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
      const candidate = resolve(resolvedStaticDir, rel);
      if (
        (candidate === resolvedStaticDir ||
          candidate.startsWith(resolvedStaticDir + sep)) &&
        existsSync(candidate)
      ) {
        try {
          const realFile = realpathSync(candidate);
          if (
            realFile === resolvedStaticDir ||
            realFile.startsWith(resolvedStaticDir + sep)
          ) {
            const st = statSync(realFile);
            if (st.isFile()) {
              const ext = extname(realFile).toLowerCase();
              const mime = MIME_TYPES[ext] || "application/octet-stream";
              const data = readFileSync(realFile);
              res.writeHead(200, {
                "Content-Type": mime,
                "Content-Length": data.length,
                "Cache-Control":
                  ext === ".html" || ext === ".js" || ext === ".css"
                    ? "no-cache"
                    : "public, max-age=3600",
              });
              if (req.method === "HEAD") res.end();
              else res.end(data);
              return;
            }
          }
        } catch {}
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, resolveListen);
  });

  const boundHttp = server.address();
  if (boundHttp && typeof boundHttp === "object") {
    const h = boundHttp.address.includes(":")
      ? `[${boundHttp.address}]`
      : boundHttp.address;
    info.endpoints.http = `http://${h}:${boundHttp.port}`;
    info.endpoints.httpPort = boundHttp.port;
    info.endpoints.authRequired = Boolean(token);
  }

  async function close() {
    const active = [...sessions.values()];
    for (const s of active) {
      s.res.end();
      await s.cleanup();
    }
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
  }

  return { server, address: server.address(), close };
}
