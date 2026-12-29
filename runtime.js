import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
  section,
  configure,
  AssistantEntry,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";

const ownerless = { ownership: { kind: "ownerless" } };
const offline = { provider: "faux", modelId: "faux-1" };
const text = (answer) => ({ output: [{ type: "text", text: answer }] });
const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const DEFAULT_PROMPT = "You are a concise, helpful assistant.";
const DEFAULT_SETTINGS = {
  toolExecution: "parallel",
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  afterFailedRun: "keep",
  restartLimit: 5,
  compaction: { enabled: true },
};
function normalizeSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const toolExecution =
    s.toolExecution === "sequential" ? "sequential" : "parallel";
  const steeringMode = s.steeringMode === "all" ? "all" : "one-at-a-time";
  const followUpMode = s.followUpMode === "all" ? "all" : "one-at-a-time";
  const afterFailedRun = ["keep", "continue", "withdraw"].includes(
    s.afterFailedRun,
  )
    ? s.afterFailedRun
    : "keep";
  const restartLimit =
    Number.isInteger(s.restartLimit) && s.restartLimit >= 1
      ? s.restartLimit
      : 5;
  const compactionEnabled =
    typeof s.compaction?.enabled === "boolean" ? s.compaction.enabled : true;
  return {
    toolExecution,
    steeringMode,
    followUpMode,
    afterFailedRun,
    restartLimit,
    compaction: { enabled: compactionEnabled },
  };
}
const delegate = defineTool({
  name: "delegate",
  description: "Ask one child agent to complete a task",
  parameters: obj({ task: str() }),
  replay: "safe",
  async execute({ task }, api, c) {
    const id = await api.commit(async (tx) => {
      const previous = (
        await tx.scanConversations({ ownerTaskId: api.taskId }, 1)
      ).items[0];
      if (previous) return previous.id;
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
    return text(parts.join("\n") || "(empty child reply)");
  },
});
const delay = defineTool({
  name: "delay",
  description: "Sleep for five seconds",
  parameters: obj({}),
  replay: "safe",
  execute: async (_, api, c) => {
    const until = await api.memo("deadline", api.now() + 5000, c);
    return api.now() >= until
      ? text("Timer finished")
      : { kind: "sleep", until, checkpoint: {} };
  },
});

const BUILTIN_LAB_TOOLS = { delay, delegate };

export async function open(file, emit, options = {}) {
  const storageMode = options.storage === "memory" ? "memory" : "sqlite";
  const readOnly = Boolean(options.readOnly);
  const models = createModels(),
    faux = fauxProvider({ tokensPerSecond: 35 }),
    ai = openaiProvider();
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
  models.setProvider(ai);
  const registry = createRegistry(),
    config = storageMode === "sqlite" ? file + ".json" : null;
  let prompt = DEFAULT_PROMPT;
  let enabledTools = ["delay", "delegate"];
  let harnessSettings = normalizeSettings(DEFAULT_SETTINGS);
  if (config && existsSync(config)) {
    try {
      const parsed = JSON.parse(readFileSync(config, "utf8"));
      if (typeof parsed?.prompt === "string") prompt = parsed.prompt;
      if (Array.isArray(parsed?.tools)) {
        enabledTools = parsed.tools.filter((t) => t in BUILTIN_LAB_TOOLS);
      }
      if (parsed?.settings) {
        harnessSettings = normalizeSettings(parsed.settings);
      }
    } catch {
      prompt = DEFAULT_PROMPT;
    }
  }
  function saveConfig() {
    if (!config) return;
    writeFileSync(
      config + ".tmp",
      JSON.stringify(
        { prompt, tools: enabledTools, settings: harnessSettings },
        null,
        2,
      ),
    );
    renameSync(config + ".tmp", config);
  }
  function install(value, toolNames = enabledTools) {
    registry.install(
      defineExtension({
        name: "lab",
        sections: [section("preamble", () => value, { tag: false })],
        tools: toolNames
          .filter((name) => name in BUILTIN_LAB_TOOLS)
          .map((name) => BUILTIN_LAB_TOOLS[name]),
      }),
    );
  }
  install(prompt, enabledTools);
  const storage =
    storageMode === "memory"
      ? new MemoryStorage()
      : await openNodeSqliteStorage(file);
  const h = await Harness.open(
    storage,
    {
      models: () => models,
      registry,
      settings: () => harnessSettings,
      readOnly,
    },
    ctx,
  );
  let closing = false;
  let current = null,
    watch;
  const graph = await h.watchTaskGraph(ctx);
  const sendGraph = (value) => {
    if (!closing) emit({ graph: value });
  };
  sendGraph(graph.value);
  graph.start((call) => {
    if (call.kind === "value") sendGraph(call.value);
  });
  async function select(c) {
    if (!c) throw Error("Conversation not found");
    await watch?.stop();
    current = c;
    watch = await c.watch(ctx);
    const show = (value) => {
      if (!closing && current === c) emit({ view: value, id: c.id });
    };
    show(watch.value);
    watch.start((call) => {
      if (call.kind === "value") show(call.value);
    });
  }
  function registrySummary() {
    const snap = registry.snapshot();
    return {
      extensions: snap.installed().map((ext) => ({
        name: ext.name,
        tools: (ext.tools || []).map((t) => ({
          name: t.name,
          description: t.description,
        })),
        sections: (ext.sections || []).map((s) => s.name),
      })),
      availableTools: Object.values(BUILTIN_LAB_TOOLS).map((t) => ({
        name: t.name,
        description: t.description,
        enabled: enabledTools.includes(t.name),
      })),
    };
  }
  async function scanAllConversations() {
    return h.commit(async (tx) => {
      let cursor,
        rows = [];
      do {
        const page = await tx.scanConversations({}, 100, cursor);
        rows.push(...page.items);
        cursor = page.next;
      } while (cursor);
      return rows;
    }, ctx);
  }
  async function list() {
    const conversations = await scanAllConversations();
    emit({
      conversations,
      prompt,
      settings: harnessSettings,
      registry: registrySummary(),
      runtimeOptions: { storage: storageMode, readOnly },
      models: [
        offline,
        ...ai.getModels().map((m) => ({ provider: "openai", modelId: m.id })),
      ],
      key: !!process.env.OPENAI_API_KEY,
    });
  }
  if (readOnly) {
    const existing = await scanAllConversations();
    if (existing.length) {
      await select(await h.conversation(existing[0].id, ctx));
    } else {
      emit({ view: null, id: null });
    }
  } else {
    current = await h.root(ctx, { agent: { model: offline, maxTurns: 6 } });
    await select(current);
  }
  await list();
  if (!readOnly) h.resume();
  function requireConversation() {
    if (!current) throw Error("No conversation selected");
    return current;
  }
  return async function command({ op, value }) {
    switch (op) {
      case "close":
        closing = true;
        await watch?.stop();
        await graph?.stop();
        await h.close(ctx);
        return;
      case "list":
        return list();
      case "select":
        return select(await h.conversation(value, ctx));
      case "new":
        await select(
          await h.createConversation(
            { ...ownerless, agent: { model: offline, maxTurns: 6 } },
            ctx,
          ),
        );
        return list();
      case "fork":
        await select(await requireConversation().fork(value, ownerless, ctx));
        return list();
      case "configure": {
        const conv = requireConversation();
        if (!value?.model?.provider || !value?.model?.modelId)
          throw Error("Choose a model first.");
        if (!Number.isInteger(value.maxTurns) || value.maxTurns < 1)
          throw Error("Maximum tool rounds must be a whole number (1 or more).");
        if (value.model.provider === "openai" && !process.env.OPENAI_API_KEY)
          throw Error("Set OPENAI_API_KEY on the host first.");
        if (
          value.thinkingLevel &&
          !THINKING_LEVELS.has(value.thinkingLevel)
        )
          throw Error("Invalid thinking level.");
        const change = {
          model: value.model,
          maxTurns: value.maxTurns,
          tools: value.tools ? null : [],
        };
        if ("thinkingLevel" in value)
          change.thinkingLevel = value.thinkingLevel || null;
        if ("instructions" in value)
          change.instructions =
            typeof value.instructions === "string" && value.instructions.trim()
              ? value.instructions.trim()
              : null;
        if ("cwd" in value)
          change.cwd =
            typeof value.cwd === "string" && value.cwd.trim()
              ? value.cwd.trim()
              : null;
        await conv.configure(change, ctx);
        return;
      }
      case "settings": {
        if (readOnly) throw Error("Instance is read-only");
        if (!value || typeof value !== "object")
          throw Error("Invalid harness settings");
        if (
          value.restartLimit !== undefined &&
          (!Number.isInteger(value.restartLimit) || value.restartLimit < 1)
        )
          throw Error("Restart limit must be a whole number (1 or more).");
        harnessSettings = normalizeSettings({ ...harnessSettings, ...value });
        saveConfig();
        return list();
      }
      case "reload": {
        if (readOnly) throw Error("Instance is read-only");
        if (typeof value === "string") {
          prompt = value;
        } else if (value && typeof value === "object") {
          if (typeof value.prompt === "string") prompt = value.prompt;
          if (Array.isArray(value.tools)) {
            enabledTools = value.tools.filter((t) => t in BUILTIN_LAB_TOOLS);
          }
        } else {
          throw Error("Invalid extension reload payload");
        }
        saveConfig();
        install(prompt, enabledTools);
        return list();
      }
      case "send":
      case "steer":
      case "continue": {
        const conv = requireConversation();
        const s = await conv.submit(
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
        s.wait(ctx)
          .then(async (result) => {
            if (!closing) {
              emit({ result, resultConversationId: id });
              await list();
            }
          })
          .catch((e) => !closing && emit({ error: e.message }));
        return;
      }
      case "abort":
        return requireConversation().abort(ctx, { background: true });
      case "cancel":
        return h.abortTask(value, ctx);
      case "compact":
        return requireConversation().compact(value || undefined, ctx);
      case "reset":
        return requireConversation().reset(value || undefined, ctx);
      case "history": {
        const conv = requireConversation();
        const id = conv.id;
        const page = await conv.entries({}, 25, value || undefined, ctx);
        return emit({ history: page, conversationId: id });
      }
      case "inspect": {
        const conv = current;
        return emit({
          conversationId: conv?.id ?? null,
          inspection: {
            runtime: await h.inspect(ctx),
            usage: await h.usage(ctx),
            agent: conv ? await conv.agent(ctx) : null,
            context: conv ? await conv.context(ctx) : null,
            settings: harnessSettings,
            registry: registrySummary(),
            runtimeOptions: { storage: storageMode, readOnly },
            file: storageMode === "memory" ? ":memory:" : file,
          },
        });
      }
      default:
        throw Error("Unknown operation");
    }
  };
}
