import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { open } from "./runtime.js";

async function instance(t) {
  const dir = mkdtempSync(join(tmpdir(), "playground-"));
  const state = {};
  let command;
  async function start() {
    command = await open(join(dir, "test.sqlite"), (data) =>
      Object.assign(state, data),
    );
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
