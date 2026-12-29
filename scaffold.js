import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

/**
 * Scaffold a standalone external Pi.Durable Node.js project directory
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
    join(dir, "package.json"),
    join(dir, "bridge.js"),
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

  copyFileSync(
    join(import.meta.dirname, "bridge.js"),
    join(dir, "bridge.js"),
  );

  writeFileSync(
    join(dir, "extensions", "lab.js"),
    `import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  section,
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

export const labExtension = defineExtension({
  name: "lab",
  sections: [
    section("preamble", () => "You are a concise, helpful Pi.Durable agent.", {
      tag: false,
    }),
  ],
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
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { serveSocket, serveStdio } from "./bridge.js";
import { labExtension } from "./extensions/lab.js";

const dataDir = join(import.meta.dirname, "data");
mkdirSync(dataDir, { recursive: true });
const dbPath = join(dataDir, "state.sqlite");
const socketPath = join(dataDir, "playground.sock");

const models = createModels();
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
models.setProvider(openaiProvider());

const registry = createRegistry();
registry.install(labExtension);

const harness = await Harness.open(
  await openNodeSqliteStorage(dbPath),
  { models: () => models, registry },
  ctx,
);
harness.resume();

const bridgeOptions = {
  registry,
  models: () => models,
  defaultAgent: { model: { provider: "faux", modelId: "faux-1" }, maxTurns: 6 },
  info: { projectDir: import.meta.dirname, dbPath },
};

if (process.argv.includes("--stdio")) {
  await serveStdio(harness, bridgeOptions);
} else {
  const srv = await serveSocket(harness, { socketPath, ...bridgeOptions });
  console.log("Pi.Durable daemon listening on", socketPath);
  const shutdown = async () => {
    await srv.close();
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

Standalone Pi.Durable Node.js instance scaffolded by Pi Durable Playground.

## Setup

\`\`\`sh
npm install
\`\`\`

## Run

- **Daemon mode (Unix socket, attach/detach from Playground):**
  \`\`\`sh
  npm start
  \`\`\`
  Socket: \`./data/playground.sock\`

- **Managed stdio mode (launched directly by Playground):**
  \`\`\`sh
  npm run stdio
  \`\`\`

## Customize

Edit \`extensions/lab.js\` or \`index.js\` directly—or click **Edit in Pi CLI** in Pi Durable Playground to open a coding agent in this directory.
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

  return {
    exists: true,
    dir,
    packageName: pkg?.name || null,
    piDurableVersion: deps["@earendil-works/pi-durable"] || null,
    hasNodeModules: existsSync(join(dir, "node_modules")),
    scripts: pkg?.scripts ? Object.keys(pkg.scripts) : [],
    sqliteFiles,
    socketFiles,
  };
}
