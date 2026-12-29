import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { open } from "./runtime.js";

async function instance(t, setup) {
  const dir = mkdtempSync(join(tmpdir(), "playground-"));
  const db = join(dir, "test.sqlite");
  if (setup) setup(db);
  const state = {};
  let command;
  async function start() {
    command = await open(db, (data) => Object.assign(state, data));
  }
  await start();
  t.after(async () => {
    await command({ op: "close" });
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    state,
    run: (op, value) => command({ op, value }),
    async restart() {
      await command({ op: "close" });
      await start();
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
