import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { open } from "./runtime.js";

async function instance(t, setup, options) {
  const dir = mkdtempSync(join(tmpdir(), "playground-"));
  const db = join(dir, "test.sqlite");
  if (setup) setup(db);
  const state = {};
  let command;
  async function start(overrideOptions = options) {
    command = await open(
      db,
      (data) => Object.assign(state, data),
      overrideOptions,
    );
  }
  await start();
  t.after(async () => {
    await command({ op: "close" });
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    db,
    state,
    run: (op, value) => command({ op, value }),
    async restart(overrideOptions = options) {
      await command({ op: "close" });
      await start(overrideOptions);
    },
  };
}
async function until(fn) {
  for (let n = 0; n < 200; n++) {
    if (fn()) return;
    await sleep(50);
  }
  assert.fail("Timed out waiting for " + fn);
}
test("conversation isolation, configure, fork, reload and reopen", async (t) => {
  const { run, state, restart } = await instance(t);
  const id = state.id;
  await run("reload", "Test instructions");
  await run("configure", { model: state.models[0], tools: false, maxTurns: 3 });
  await run("send", "hello");
  await until(() => state.result);
  assert.equal(state.result.status, "done");
  await run("inspect");
  assert.equal(state.inspection.agent.maxTurns, 3);
  await run("fork", state.result.answer);
  assert.notEqual(state.id, id);
  await run("new");
  assert.equal(state.view.entries.length, 0);
  await run("select", id);
  await restart();
  assert.equal(state.prompt, "Test instructions");
  assert.equal(state.conversations.length, 3);
  assert.match(JSON.stringify(state.view.entries), /Offline echo · hello/);
  await run("reset", "handoff note");
  await run("history");
  assert.match(JSON.stringify(state.history.items), /Offline echo · hello/);
});
test("delegation creates an owned child that returns an answer", async (t) => {
  const { run, state } = await instance(t);
  await run("send", "/delegate test");
  await until(() => state.conversations.length === 2);
  assert.equal(state.conversations[1].owner.conversationId, state.id);
  assert.match(JSON.stringify(state.view.entries), /Offline echo · test/);
});
test("timer survives closing the runtime and resumes", async (t) => {
  const { run, state, restart } = await instance(t);
  await run("send", "/wait");
  await until(() => JSON.stringify(state.graph).includes("sleeping"));
  await restart();
  await until(() =>
    JSON.stringify(state.view.entries).includes("Timer finished"),
  );
});
test("abort stops a parked tool", async (t) => {
  const { run, state } = await instance(t);
  await run("send", "/wait");
  await until(() => JSON.stringify(state.graph).includes("sleeping"));
  await run("abort");
  await until(() => !Object.keys(state.graph.tasks).length);
});
test("background completion does not overwrite active conversation id", async (t) => {
  const { run, state } = await instance(t);
  const firstId = state.id;
  await run("send", "/delegate bg");
  await run("new");
  const secondId = state.id;
  assert.notEqual(secondId, firstId);
  await until(() => state.result?.conversationId === firstId);
  assert.equal(state.resultConversationId, firstId);
  assert.equal(state.id, secondId);
});
test("steer queues while busy and cancel stops a specific task", async (t) => {
  const { run, state } = await instance(t);
  await run("send", "/wait");
  await until(() => JSON.stringify(state.graph).includes("sleeping"));
  await run("steer", "change course");
  await until(() =>
    (state.view.docs["pi.inbox"]?.items || []).some(
      (item) => item.mode === "steer" && item.content === "change course",
    ),
  );
  const taskId = Number(Object.keys(state.graph.tasks)[0]);
  await run("cancel", taskId);
  await until(() => !Object.keys(state.graph.tasks).length);
});
test("continue when idle reports unanswered", async (t) => {
  const { run, state } = await instance(t);
  await run("continue");
  await until(() => state.result?.type === "continue");
  assert.equal(state.result.status, "unanswered");
  assert.equal(state.result.reason, "nothing_to_answer");
});
test("configure validates model, maxTurns and API key", async (t) => {
  const { run, state } = await instance(t);
  await assert.rejects(
    run("configure", { model: null, maxTurns: 3, tools: true }),
    /Choose a model/,
  );
  await assert.rejects(
    run("configure", { model: state.models[0], maxTurns: 0, tools: true }),
    /whole number/,
  );
  await assert.rejects(
    run("configure", { model: state.models[0], maxTurns: 2.5, tools: true }),
    /whole number/,
  );
  const prevKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    await assert.rejects(
      run("configure", {
        model: { provider: "openai", modelId: "gpt-4o-mini" },
        maxTurns: 3,
        tools: true,
      }),
      /OPENAI_API_KEY/,
    );
  } finally {
    if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
  }
});
test("inspect and history tag conversationId and recover from corrupt prompt json", async (t) => {
  const { run, state } = await instance(t, (db) => {
    writeFileSync(db + ".json", "{not valid json");
  });
  assert.equal(state.prompt, "You are a concise, helpful assistant.");
  await run("send", "hello");
  await until(() => state.result);
  await run("inspect");
  assert.equal(state.conversationId, state.id);
  assert.equal(state.inspection.agent.model.provider, "faux");
  await run("history");
  assert.equal(state.conversationId, state.id);
  assert.ok(state.history.items.length >= 2);
});
test("live harness settings, tool toggles and extended agent configure persist", async (t) => {
  const { run, state, restart } = await instance(t);
  await run("settings", {
    toolExecution: "sequential",
    steeringMode: "all",
    followUpMode: "all",
    afterFailedRun: "continue",
    restartLimit: 3,
    compaction: { enabled: false },
  });
  assert.equal(state.settings.toolExecution, "sequential");
  assert.equal(state.settings.restartLimit, 3);
  assert.equal(state.settings.compaction.enabled, false);
  await assert.rejects(
    run("settings", { restartLimit: 0 }),
    /Restart limit/,
  );

  await run("reload", { prompt: "Custom lab prompt", tools: ["delay"] });
  assert.deepEqual(
    state.registry.extensions[0].tools.map((x) => x.name),
    ["delay"],
  );
  assert.equal(
    state.registry.availableTools.find((x) => x.name === "delegate").enabled,
    false,
  );

  await run("configure", {
    model: state.models[0],
    maxTurns: 4,
    tools: true,
    thinkingLevel: "low",
    instructions: "Be terse.",
    cwd: "/tmp/sandbox",
  });
  await assert.rejects(
    run("configure", {
      model: state.models[0],
      maxTurns: 4,
      tools: true,
      thinkingLevel: "bogus",
    }),
    /thinking level/,
  );
  await run("inspect");
  assert.equal(state.inspection.agent.thinkingLevel, "low");
  assert.equal(state.inspection.agent.instructions, "Be terse.");
  assert.equal(state.inspection.agent.cwd, "/tmp/sandbox");

  await restart();
  assert.equal(state.prompt, "Custom lab prompt");
  assert.equal(state.settings.toolExecution, "sequential");
  assert.equal(state.settings.afterFailedRun, "continue");
  assert.deepEqual(
    state.registry.extensions[0].tools.map((x) => x.name),
    ["delay"],
  );
});
test("memory storage stays ephemeral and read-only mode observes existing sqlite", async (t) => {
  const mem = await instance(t, null, { storage: "memory" });
  assert.equal(mem.state.runtimeOptions.storage, "memory");
  await mem.run("send", "ephemeral");
  await until(() => mem.state.result?.status === "done");
  assert.equal(existsSync(mem.db), false);
  assert.equal(existsSync(mem.db + ".json"), false);

  const rw = await instance(t);
  await rw.run("send", "persisted");
  await until(() => rw.state.result?.status === "done");
  await rw.restart({ storage: "sqlite", readOnly: true });
  assert.equal(rw.state.runtimeOptions.readOnly, true);
  assert.equal(rw.state.conversations.length, 1);
  assert.match(JSON.stringify(rw.state.view.entries), /persisted/);
  await assert.rejects(rw.run("new"));
  await assert.rejects(rw.run("settings", { restartLimit: 2 }), /read-only/);
  await assert.rejects(rw.run("reload", { prompt: "nope" }), /read-only/);
});
