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

export async function open(file, emit) {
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
    config = file + ".json",
    defaultPrompt = "You are a concise, helpful assistant.";
  let prompt = defaultPrompt;
  if (existsSync(config)) {
    try {
      const parsed = JSON.parse(readFileSync(config, "utf8"));
      if (typeof parsed?.prompt === "string") prompt = parsed.prompt;
    } catch {
      prompt = defaultPrompt;
    }
  }
  function install(value) {
    registry.install(
      defineExtension({
        name: "lab",
        sections: [section("preamble", () => value, { tag: false })],
        tools: [delegate, delay],
      }),
    );
  }
  install(prompt);
  const h = await Harness.open(
    await openNodeSqliteStorage(file),
    { models, registry },
    ctx,
  );
  let closing = false;
  let current = await h.root(ctx, { agent: { model: offline, maxTurns: 6 } }),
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
  async function list() {
    const conversations = await h.commit(async (tx) => {
      let cursor,
        rows = [];
      do {
        const page = await tx.scanConversations({}, 100, cursor);
        rows.push(...page.items);
        cursor = page.next;
      } while (cursor);
      return rows;
    }, ctx);
    emit({
      conversations,
      prompt,
      models: [
        offline,
        ...ai.getModels().map((m) => ({ provider: "openai", modelId: m.id })),
      ],
      key: !!process.env.OPENAI_API_KEY,
    });
  }
  await select(current);
  await list();
  h.resume();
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
        await select(await current.fork(value, ownerless, ctx));
        return list();
      case "configure":
        if (!value?.model?.provider || !value?.model?.modelId)
          throw Error("Choose a model first.");
        if (!Number.isInteger(value.maxTurns) || value.maxTurns < 1)
          throw Error("Maximum tool rounds must be a whole number (1 or more).");
        if (value.model.provider === "openai" && !process.env.OPENAI_API_KEY)
          throw Error("Set OPENAI_API_KEY on the host first.");
        await current.configure(
          {
            model: value.model,
            maxTurns: value.maxTurns,
            tools: value.tools ? null : [],
          },
          ctx,
        );
        return;
      case "reload":
        writeFileSync(config + ".tmp", JSON.stringify({ prompt: value }));
        renameSync(config + ".tmp", config);
        install(value);
        prompt = value;
        return list();
      case "send":
      case "steer":
      case "continue": {
        const s = await current.submit(
          op === "continue"
            ? { type: "continue" }
            : {
                type: "input",
                content: value,
                whenBusy: op === "steer" ? "steer" : "followUp",
              },
          ctx,
        );
        const id = current.id;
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
        return current.abort(ctx, { background: true });
      case "cancel":
        return h.abortTask(value, ctx);
      case "compact":
        return current.compact(value || undefined, ctx);
      case "reset":
        return current.reset(value || undefined, ctx);
      case "history": {
        const id = current.id;
        const page = await current.entries({}, 25, value || undefined, ctx);
        return emit({ history: page, conversationId: id });
      }
      case "inspect": {
        const id = current.id;
        return emit({
          conversationId: id,
          inspection: {
            runtime: await h.inspect(ctx),
            usage: await h.usage(ctx),
            agent: await current.agent(ctx),
            context: await current.context(ctx),
            file,
          },
        });
      }
      default:
        throw Error("Unknown operation");
    }
  };
}
