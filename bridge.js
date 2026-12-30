import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createInterface } from "node:readline";
import { createConnection, createServer } from "node:net";
import { chmodSync, lstatSync, statSync, unlinkSync } from "node:fs";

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
