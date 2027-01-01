import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

export const DEFAULT_AGENT_CONFIG = {
  storage: {
    kind: "sqlite",
    path: "./data/state.sqlite",
  },
  transport: {
    mode: "socket",
    socketPath: "./data/playground.sock",
    host: "127.0.0.1",
    port: 4123,
  },
  models: {
    default: { provider: "faux", modelId: "faux-1" },
    defaultsByProvider: { faux: "faux-1" },
    providers: ["faux", "openai"],
    authFile: "./data/auth.json",
  },
  settings: {
    toolExecution: "parallel",
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    afterFailedRun: "keep",
    restartLimit: 5,
    compaction: { enabled: true },
  },
  prompt: "You are a concise, helpful Pi.Durable agent.",
  extensions: {
    disabled: [],
  },
};

export function normalizeAgentConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const storageKind =
    src.storage?.kind === "memory" ? "memory" : "sqlite";
  const storagePath =
    typeof src.storage?.path === "string" && src.storage.path.trim()
      ? src.storage.path.trim()
      : DEFAULT_AGENT_CONFIG.storage.path;

  const transportMode = ["socket", "tcp", "stdio"].includes(src.transport?.mode)
    ? src.transport.mode
    : "socket";
  const socketPath =
    typeof src.transport?.socketPath === "string" &&
    src.transport.socketPath.trim()
      ? src.transport.socketPath.trim()
      : DEFAULT_AGENT_CONFIG.transport.socketPath;
  const tcpHost =
    typeof src.transport?.host === "string" && src.transport.host.trim()
      ? src.transport.host.trim()
      : "127.0.0.1";
  const rawPort = Number(src.transport?.port);
  const tcpPort =
    Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535
      ? rawPort
      : 4123;
  const rawHttpPort = src.transport?.httpPort;
  const httpPort =
    rawHttpPort !== undefined &&
    rawHttpPort !== null &&
    Number.isInteger(Number(rawHttpPort)) &&
    Number(rawHttpPort) >= 1 &&
    Number(rawHttpPort) <= 65535
      ? Number(rawHttpPort)
      : undefined;
  const httpHost =
    typeof src.transport?.httpHost === "string" && src.transport.httpHost.trim()
      ? src.transport.httpHost.trim()
      : undefined;

  const providers = Array.isArray(src.models?.providers)
    ? [
        ...new Set(
          src.models.providers
            .map((p) => String(p || "").trim().toLowerCase())
            .filter((p) => /^[a-z0-9][a-z0-9_-]{0,47}$/.test(p)),
        ),
      ]
    : ["faux", "openai"];
  if (!providers.length) providers.push("faux");
  const defaultProvider =
    typeof src.models?.default?.provider === "string" &&
    src.models.default.provider.trim()
      ? src.models.default.provider.trim()
      : providers[0];
  const defaultModelId =
    typeof src.models?.default?.modelId === "string" &&
    src.models.default.modelId.trim()
      ? src.models.default.modelId.trim()
      : defaultProvider === "faux"
        ? "faux-1"
        : "gpt-4o-mini";

  const defaultsByProvider = {};
  if (
    src.models?.defaultsByProvider &&
    typeof src.models.defaultsByProvider === "object" &&
    !Array.isArray(src.models.defaultsByProvider)
  ) {
    for (const [k, v] of Object.entries(src.models.defaultsByProvider)) {
      const pid = String(k || "").trim().toLowerCase();
      const mid = String(v || "").trim();
      if (/^[a-z0-9][a-z0-9_-]{0,47}$/.test(pid) && mid) {
        defaultsByProvider[pid] = mid;
      }
    }
  }
  defaultsByProvider[defaultProvider] = defaultModelId;
  const authFile =
    typeof src.models?.authFile === "string" && src.models.authFile.trim()
      ? src.models.authFile.trim()
      : "./data/auth.json";
  const s = src.settings && typeof src.settings === "object" ? src.settings : {};
  const rawRestartLimit = Number(s.restartLimit);
  const settings = {
    toolExecution:
      s.toolExecution === "sequential" ? "sequential" : "parallel",
    steeringMode: s.steeringMode === "all" ? "all" : "one-at-a-time",
    followUpMode: s.followUpMode === "all" ? "all" : "one-at-a-time",
    afterFailedRun: ["keep", "continue", "withdraw"].includes(s.afterFailedRun)
      ? s.afterFailedRun
      : "keep",
    restartLimit:
      Number.isInteger(rawRestartLimit) && rawRestartLimit >= 1
        ? rawRestartLimit
        : 5,
    compaction: {
      enabled:
        typeof s.compaction?.enabled === "boolean"
          ? s.compaction.enabled
          : true,
    },
  };

  const prompt =
    typeof src.prompt === "string" ? src.prompt : DEFAULT_AGENT_CONFIG.prompt;

  const disabled = Array.isArray(src.extensions?.disabled)
    ? [
        ...new Set(
          src.extensions.disabled.filter(
            (name) =>
              typeof name === "string" &&
              name.length > 0 &&
              !name.includes("/") &&
              !name.includes("\\") &&
              name !== "." &&
              name !== "..",
          ),
        ),
      ]
    : [];

  return {
    storage: { kind: storageKind, path: storagePath },
    transport: {
      mode: transportMode,
      socketPath,
      host: tcpHost,
      port: tcpPort,
      ...(httpPort !== undefined ? { httpPort } : {}),
      ...(httpHost !== undefined ? { httpHost } : {}),
    },
    models: {
      default: { provider: defaultProvider, modelId: defaultModelId },
      defaultsByProvider,
      providers,
      authFile,
    },
    settings,
    prompt,
    extensions: { disabled },
  };
}

export function saveAgentConfig(dir, rawConfig) {
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
    throw Error("Project directory not found: " + (dir || "(empty)"));
  }
  const resolvedDir = resolve(dir);
  const configPath = join(resolvedDir, "agent.config.json");
  let existing = {};
  try {
    const st = lstatSync(configPath);
    if (st.isSymbolicLink()) {
      throw Error("Refusing to overwrite symlinked agent.config.json");
    }
    if (st.isFile()) {
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
  } catch (e) {
    if (e.code !== "ENOENT") {
      if (e instanceof SyntaxError) {
        throw Error(
          "Existing agent.config.json is invalid JSON; fix it in Pi CLI before saving.",
        );
      }
      throw e;
    }
  }
  const normalized = normalizeAgentConfig(rawConfig);
  const merged = { ...existing, ...normalized };
  const tmpPath = join(
    resolvedDir,
    `.agent.config.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    writeFileSync(fd, JSON.stringify(merged, null, 2) + "\n", "utf8");
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, configPath);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
  return merged;
}

function parseModuleHints(source) {
  const extMatch = /defineExtension\s*\(\s*\{[\s\S]*?name\s*:\s*["'`]([^"'`]+)["'`]/.exec(
    source,
  );
  const tools = [];
  for (const m of source.matchAll(
    /defineTool\s*\(\s*\{[\s\S]*?name\s*:\s*["'`]([^"'`]+)["'`]/g,
  )) {
    tools.push(m[1]);
  }
  const sections = [];
  for (const m of source.matchAll(/section\s*\(\s*["'`]([^"'`]+)["'`]/g)) {
    sections.push(m[1]);
  }
  const tasks = [];
  for (const m of source.matchAll(
    /defineTask\s*\(\s*\{[\s\S]*?name\s*:\s*["'`]([^"'`]+)["'`]/g,
  )) {
    tasks.push(m[1]);
  }
  const hasHooks = /\bhook\s*\(/.test(source);
  return {
    extensionName: extMatch ? extMatch[1] : null,
    tools: [...new Set(tools)],
    sections: [...new Set(sections)],
    tasks: [...new Set(tasks)],
    hasHooks,
  };
}

function scanExtensionModules(dir, disabledList = []) {
  const disabled = new Set(disabledList);
  const modules = [];
  for (const relDir of ["extensions", "src/extensions"]) {
    const extDir = join(dir, relDir);
    if (!existsSync(extDir)) continue;
    let entries;
    try {
      entries = readdirSync(extDir).sort();
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!/\.(js|mjs|cjs|ts|mts)$/.test(file)) continue;
      const fullPath = join(extDir, file);
      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      let hints = {
        extensionName: null,
        tools: [],
        sections: [],
        tasks: [],
        hasHooks: false,
      };
      if (st.size <= 65536) {
        try {
          hints = parseModuleHints(readFileSync(fullPath, "utf8"));
        } catch {}
      }
      const autoLoaded = relDir === "extensions" && /\.(js|mjs)$/.test(file);
      modules.push({
        file,
        relPath: relDir + "/" + file,
        autoLoaded,
        enabled: autoLoaded && !disabled.has(file),
        ...hints,
      });
    }
  }
  return modules;
}

/**
 * Scaffold a standalone external Pi.Durable Node.js project directory
 * driven by agent.config.json + auto-loaded extensions/*.js modules,
 * wired with both daemon-socket mode (default) and managed stdio mode (--stdio).
 */
export function scaffoldProject(targetDir, options = {}) {
  const dir = resolve(targetDir);
  const rawName = (options.name || basename(dir) || "my-pi-durable").trim();
  const slug =
    rawName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "pi-durable-instance";

  const plannedFiles = [
    join(dir, ".gitignore"),
    join(dir, "package.json"),
    join(dir, "agent.config.json"),
    join(dir, "auth-store.js"),
    join(dir, "bridge.js"),
    join(dir, "login.js"),
    join(dir, "extensions", "lab.js"),
    join(dir, "index.js"),
    join(dir, "README.md"),
  ];
  if (!options.overwrite) {
    for (const filePath of plannedFiles) {
      try {
        lstatSync(filePath);
        throw Error("Target directory already contains " + basename(filePath));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
  }

  mkdirSync(join(dir, "extensions"), { recursive: true });
  mkdirSync(join(dir, "data"), { recursive: true });

  writeFileSync(
    join(dir, ".gitignore"),
    "node_modules/\ndata/\n*.sqlite*\n*.sock\n*.lock\n",
  );

  const pkgPath = join(dir, "package.json");
  const playgroundPkg = JSON.parse(
    readFileSync(join(import.meta.dirname, "package.json"), "utf8"),
  );
  const pkg = {
    name: slug,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      start: "node index.js",
      stdio: "node index.js --stdio",
      login: "node login.js",
    },
    dependencies: {
      "@earendil-works/chord": playgroundPkg.dependencies["@earendil-works/chord"],
      "@earendil-works/pi-ai": playgroundPkg.dependencies["@earendil-works/pi-ai"],
      "@earendil-works/pi-durable":
        playgroundPkg.dependencies["@earendil-works/pi-durable"],
      "@earendil-works/pi-schema":
        playgroundPkg.dependencies["@earendil-works/pi-schema"],
    },
  };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

  const agentConfig = normalizeAgentConfig(options.agentConfig);
  writeFileSync(
    join(dir, "agent.config.json"),
    JSON.stringify(agentConfig, null, 2) + "\n",
  );

  copyFileSync(
    join(import.meta.dirname, "auth-store.js"),
    join(dir, "auth-store.js"),
  );

  copyFileSync(
    join(import.meta.dirname, "bridge.js"),
    join(dir, "bridge.js"),
  );

  writeFileSync(
    join(dir, "login.js"),
    `import { createModels } from "@earendil-works/pi-ai";
import {
  builtinProviders,
  googleAiUltraProvider,
} from "@earendil-works/pi-ai/providers/all";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { FileCredentialStore } from "./auth-store.js";

const rootDir = import.meta.dirname;
const configPath = join(rootDir, "agent.config.json");
const config = existsSync(configPath)
  ? JSON.parse(readFileSync(configPath, "utf8"))
  : {};
const rawAuth = config.models?.authFile || "./data/auth.json";
const authPath = rawAuth.startsWith("~/")
  ? join(homedir(), rawAuth.slice(2))
  : resolve(rootDir, rawAuth);

const providerId = process.argv[2];
if (!providerId) {
  console.error(
    "Usage: npm run login -- <providerId> (e.g. anthropic, openai-codex, google-ai-ultra, openrouter)",
  );
  process.exit(1);
}

const models = createModels({ credentials: new FileCredentialStore(authPath) });
for (const p of builtinProviders()) models.setProvider(p);
if (
  providerId === "google-ai-ultra" &&
  process.env.GOOGLE_AI_ULTRA_CLIENT_ID &&
  process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET
) {
  models.setProvider(
    googleAiUltraProvider({
      clientId: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      clientSecret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    }),
  );
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  await models.login(providerId, "oauth", {
    notify(ev) {
      if (ev.type === "auth_url") {
        console.log("\\nOpen in browser:", ev.url);
        if (ev.instructions) console.log(ev.instructions);
      } else if (ev.type === "device_code") {
        console.log("\\nVerification URL:", ev.verificationUriComplete || ev.verificationUri);
        console.log("Code:", ev.userCode);
      } else if (ev.type === "progress" || ev.type === "info") {
        console.log(ev.message);
      }
    },
    async prompt(p) {
      if (p.type === "select" && Array.isArray(p.options) && p.options.length) {
        console.log("\\n" + (p.message || "Select an option:"));
        p.options.forEach((opt, idx) => {
          const mark = opt.id === p.default ? " (default)" : "";
          console.log(\`  \${idx + 1}. \${opt.label || opt.id} [\${opt.id}]\${mark}\`);
        });
        const ans = (await rl.question("Choose [1-" + p.options.length + "]: ")).trim();
        if (!ans && p.default) return p.default;
        const num = Number(ans);
        if (Number.isInteger(num) && num >= 1 && num <= p.options.length) {
          return p.options[num - 1].id;
        }
        return ans;
      }
      return (await rl.question((p.message || "Enter value") + ": ")).trim();
    },
  });
  console.log("Saved OAuth credentials for", providerId, "to", authPath);
} finally {
  rl.close();
}
`,
  );

  writeFileSync(
    join(dir, "extensions", "lab.js"),
    `import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const text = (answer) => ({ output: [{ type: "text", text: answer }] });

export const delay = defineTool({
  name: "delay",
  description: "Durable 5-second timer using api.memo",
  parameters: obj({}),
  replay: "safe",
  execute: async (_, api, c) => {
    const until = await api.memo("deadline", api.now() + 5000, c);
    return api.now() >= until
      ? text("Timer finished")
      : { kind: "sleep", until, checkpoint: {} };
  },
});

export const delegate = defineTool({
  name: "delegate",
  description: "Delegate a subtask to a task-owned child conversation",
  parameters: obj({ task: str() }),
  replay: "safe",
  async execute({ task }, api, c) {
    const id = await api.commit(async (tx) => {
      const existing = (
        await tx.scanConversations({ ownerTaskId: api.taskId }, 1)
      ).items[0];
      if (existing) return existing.id;
      const child = await tx.createConversation({
        ownership: { kind: "task", taskId: api.taskId },
      });
      await configure(tx, child.id, { tools: [] });
      return child.id;
    }, c);
    const child = await api.conversation(id, c);
    const result = await (
      await child.submit(
        { type: "input", content: task, requestId: "delegate:" + api.taskId },
        c,
      )
    ).wait(c);
    if (result.status !== "done") return text("Child " + result.status);
    const entry = await api.commit(
      (tx) => tx.entry(AssistantEntry, result.answer),
      c,
    );
    const parts = (entry?.model?.[0]?.content || [])
      .filter((x) => x.type === "text" && x.text)
      .map((x) => x.text);
    return text(parts.join("\\n") || "(empty child reply)");
  },
});

export default defineExtension({
  name: "lab",
  tools: [delay, delegate],
});
`,
  );

  writeFileSync(
    join(dir, "index.js"),
    `import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  builtinProviders,
  googleAiUltraProvider,
} from "@earendil-works/pi-ai/providers/all";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  section,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { FileCredentialStore } from "./auth-store.js";
import { isTailnetOrigin, serveHttp, serveSocket, serveStdio } from "./bridge.js";

const rootDir = import.meta.dirname;
const configPath = join(rootDir, "agent.config.json");
const config = existsSync(configPath)
  ? JSON.parse(readFileSync(configPath, "utf8"))
  : {};

const storageKind = config.storage?.kind === "memory" ? "memory" : "sqlite";
const dbPath = resolve(rootDir, config.storage?.path || "./data/state.sqlite");
if (storageKind === "sqlite") mkdirSync(dirname(dbPath), { recursive: true });

const rawAuthFile = config.models?.authFile || "./data/auth.json";
const authPath = rawAuthFile.startsWith("~/")
  ? join(homedir(), rawAuthFile.slice(2))
  : resolve(rootDir, rawAuthFile);
const credentials = new FileCredentialStore(authPath);
const models = createModels({ credentials });
const enabledProviders = new Set(config.models?.providers || ["faux", "openai"]);
if (enabledProviders.has("faux")) {
  const faux = fauxProvider({ tokensPerSecond: 35 });
  function reply({ messages }) {
    faux.appendResponses([reply]);
    const last = messages.at(-1);
    const body =
      typeof last.content === "string"
        ? last.content
        : last.content?.map((x) => x.text).join(" ");
    if (last.role === "user" && body === "/wait")
      return fauxAssistantMessage(fauxToolCall("delay", {}), {
        stopReason: "toolUse",
      });
    if (last.role === "user" && body?.startsWith("/delegate "))
      return fauxAssistantMessage(
        fauxToolCall("delegate", { task: body.slice(10) }),
        { stopReason: "toolUse" },
      );
    return fauxAssistantMessage("Offline echo · " + body);
  }
  faux.setResponses([reply]);
  models.setProvider(faux.provider);
}
for (const provider of builtinProviders()) {
  if (enabledProviders.has(provider.id)) {
    models.setProvider(provider);
  }
}
if (
  enabledProviders.has("google-ai-ultra") &&
  process.env.GOOGLE_AI_ULTRA_CLIENT_ID &&
  process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET
) {
  models.setProvider(
    googleAiUltraProvider({
      clientId: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      clientSecret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    }),
  );
}

const registry = createRegistry();
registry.install(
  defineExtension({
    name: "preamble",
    sections: [
      section(
        "preamble",
        () => config.prompt || "You are a concise, helpful Pi.Durable agent.",
        { tag: false },
      ),
    ],
  }),
);

// Auto-load every enabled extension module in ./extensions/*.js|mjs
const extDir = join(rootDir, "extensions");
const disabled = new Set(config.extensions?.disabled || []);
if (existsSync(extDir)) {
  for (const file of readdirSync(extDir).sort()) {
    if (!/\\.(js|mjs)$/.test(file) || disabled.has(file)) continue;
    const mod = await import(pathToFileURL(join(extDir, file)).href);
    const exported = mod.default ?? mod.extension;
    const ext = typeof exported === "function" ? await exported(config) : exported;
    if (ext) registry.install(ext);
  }
}

const storage =
  storageKind === "memory"
    ? new MemoryStorage()
    : await openNodeSqliteStorage(dbPath);

const harness = await Harness.open(
  storage,
  {
    models: () => models,
    registry,
    settings: () => config.settings,
  },
  ctx,
);
harness.resume();

const bridgeOptions = {
  registry,
  models: () => models,
  credentials,
  defaultAgent: {
    model: config.models?.default || { provider: "faux", modelId: "faux-1" },
    maxTurns: 6,
  },
  info: {
    projectDir: rootDir,
    dbPath: storageKind === "sqlite" ? dbPath : ":memory:",
    endpoints: {},
  },
};

const transport = config.transport || {};
const httpFlagIdx = process.argv.indexOf("--http");
const rawHttpPort =
  (httpFlagIdx >= 0 ? process.argv[httpFlagIdx + 1] : null) ??
  process.env.PI_HTTP_PORT ??
  transport.httpPort ??
  null;
const httpPort = rawHttpPort !== null ? Number(rawHttpPort) : null;

async function startOptionalHttp() {
  if (!(Number.isInteger(httpPort) && httpPort > 0 && httpPort <= 65535)) {
    return null;
  }
  const httpHost = process.env.PI_HTTP_HOST || transport.httpHost || "127.0.0.1";
  const corsOrigin = process.env.PI_HTTP_CORS_ORIGIN
    ? process.env.PI_HTTP_CORS_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean)
    : (origin) => (isTailnetOrigin(origin) ? origin : null);
  return serveHttp(harness, {
    host: httpHost,
    port: httpPort,
    token: process.env.PI_HTTP_TOKEN || null,
    corsOrigin,
    ...bridgeOptions,
  });
}

if (process.argv.includes("--stdio") || transport.mode === "stdio") {
  let httpSrv = null;
  try {
    httpSrv = await startOptionalHttp();
    await serveStdio(harness, bridgeOptions);
  } finally {
    await httpSrv?.close().catch(() => {});
  }
} else {
  const servers = [];

  if (!process.argv.includes("--http-only")) {
    const listenOpts =
      transport.mode === "tcp"
        ? { host: transport.host || "127.0.0.1", port: Number(transport.port) || 4123 }
        : {
            socketPath: resolve(
              rootDir,
              transport.socketPath || "./data/playground.sock",
            ),
          };
    if (listenOpts.socketPath) mkdirSync(dirname(listenOpts.socketPath), { recursive: true });
    const srv = await serveSocket(harness, { ...listenOpts, ...bridgeOptions });
    servers.push(srv);
    console.log(
      "Pi.Durable daemon listening on",
      listenOpts.socketPath || listenOpts.host + ":" + listenOpts.port,
    );
  }

  const httpSrv = await startOptionalHttp();
  if (httpSrv) {
    servers.push(httpSrv);
    const httpHost = process.env.PI_HTTP_HOST || transport.httpHost || "127.0.0.1";
    console.log("Pi.Durable HTTP/SSE bridge listening on http://" + httpHost + ":" + httpPort);
  }

  const shutdown = async () => {
    for (const s of servers) await s.close();
    await harness.close(ctx);
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
`,
  );

  writeFileSync(
    join(dir, "README.md"),
    `# ${slug}

Standalone Pi.Durable Node.js instance scaffolded by Pi Durable Studio.

## Structure

- \`agent.config.json\` — Declarative instance properties (storage, transport, models, harness settings, system prompt, enabled/disabled extensions). Editable visually in Studio.
- \`extensions/*.js\` — Auto-loaded Pi.Durable extension modules. Add or edit modules directly or via **Edit in Pi CLI**.
- \`index.js\` — Boots the Harness from \`agent.config.json\` and \`extensions/\`.
- \`bridge.js\` — NDJSON stdio & daemon socket bridge for Pi Durable Studio.

## Setup & Run

\`\`\`sh
npm install
npm start       # Daemon mode (socket/TCP per agent.config.json)
npm run stdio   # Managed stdio mode
\`\`\`
`,
  );

  return {
    projectDir: dir,
    name: slug,
    command: "node index.js --stdio",
    endpoint: join(dir, "data", "playground.sock"),
    dbPath: join(dir, "data", "state.sqlite"),
  };
}

/**
 * Inspect a local external Pi.Durable project directory without executing it.
 * Discovers package.json, agent.config.json, extensions/* modules, and data files.
 */
export function inspectProjectDir(dir) {
  if (!dir || !existsSync(dir)) return { exists: false, dir };
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    return { exists: false, dir };
  }
  if (!isDir) return { exists: false, dir };

  let pkg = null;
  const pkgPath = join(dir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    } catch {}
  }

  let hasAgentConfig = false;
  let agentConfig = null;
  let agentConfigError = null;
  const agentConfigPath = join(dir, "agent.config.json");
  if (existsSync(agentConfigPath)) {
    hasAgentConfig = true;
    try {
      const parsed = JSON.parse(readFileSync(agentConfigPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw Error("agent.config.json must be a JSON object");
      }
      agentConfig = normalizeAgentConfig(parsed);
    } catch (e) {
      agentConfigError = e.message || "Invalid JSON in agent.config.json";
    }
  }

  let entrypoint = null;
  let usesAgentConfig = false;
  for (const candidate of ["index.js", "index.ts", "src/index.js", "src/index.ts"]) {
    const p = join(dir, candidate);
    if (!existsSync(p)) continue;
    entrypoint = candidate;
    try {
      usesAgentConfig = readFileSync(p, "utf8").includes("agent.config.json");
    } catch {}
    break;
  }

  const modules = scanExtensionModules(
    dir,
    agentConfig?.extensions?.disabled || [],
  );

  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const sqliteFiles = [];
  const socketFiles = [];
  for (const sub of [dir, join(dir, "data")]) {
    if (!existsSync(sub)) continue;
    try {
      for (const entry of readdirSync(sub)) {
        if (entry.endsWith(".sqlite") || entry.endsWith(".db")) {
          sqliteFiles.push(join(sub, entry));
        } else if (entry.endsWith(".sock")) {
          socketFiles.push(join(sub, entry));
        }
      }
    } catch {}
  }

  const suggestedCommand =
    typeof pkg?.scripts?.stdio === "string" && pkg.scripts.stdio.trim()
      ? pkg.scripts.stdio.trim()
      : entrypoint
        ? `node ${entrypoint} --stdio`
        : "node index.js --stdio";
  const suggestedEndpoint =
    socketFiles[0] ||
    (agentConfig?.transport?.mode === "tcp"
      ? `${agentConfig.transport.host}:${agentConfig.transport.port}`
      : agentConfig?.transport?.socketPath
        ? resolve(dir, agentConfig.transport.socketPath)
        : "");
  const suggestedDbPath =
    sqliteFiles[0] ||
    (agentConfig?.storage?.kind === "sqlite" && agentConfig?.storage?.path
      ? resolve(dir, agentConfig.storage.path)
      : "");

  return {
    exists: true,
    dir,
    packageName: pkg?.name || null,
    piDurableVersion: deps["@earendil-works/pi-durable"] || null,
    hasNodeModules: existsSync(join(dir, "node_modules")),
    scripts: pkg?.scripts ? Object.keys(pkg.scripts) : [],
    hasAgentConfig,
    agentConfig,
    agentConfigError,
    entrypoint,
    usesAgentConfig,
    suggestedCommand,
    suggestedEndpoint,
    suggestedDbPath,
    modules,
    sqliteFiles,
    socketFiles,
  };
}
