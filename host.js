import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { open } from "./runtime.js";
const args = process.argv.slice(2);
let name = "default";
let storage = "sqlite";
let readOnly = false;
let positionalOnly = false;
for (const arg of args) {
  if (positionalOnly) {
    name = arg;
  } else if (arg === "--") {
    positionalOnly = true;
  } else if (arg === "--read-only") {
    readOnly = true;
  } else if (arg === "--storage=memory") {
    storage = "memory";
  } else if (arg === "--storage=sqlite") {
    storage = "sqlite";
  } else if (!arg.startsWith("-")) {
    name = arg;
  } else {
    console.error("Unknown option: " + arg);
    process.exit(1);
  }
}
if (!/^[a-zA-Z0-9_-]{1,48}$/.test(name)) {
  console.error("Invalid instance name");
  process.exit(1);
}
const dir = process.env.PI_PLAYGROUND_HOME || join(homedir(), ".pi-playground");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = join(dir, name + ".sqlite");
// Hold an exclusive SQLite transaction on a separate file to prevent dual writers.
let lock = null;
if (storage === "sqlite" && !readOnly) {
  lock = new DatabaseSync(file + ".lock");
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    console.error("Instance already running");
    process.exit(1);
  }
}
let broken = false;
let stopping = false;
process.stdout.on("error", () => {
  broken = true;
});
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
const send = (data) => {
  if (!broken && !process.stdout.writableEnded)
    process.stdout.write(JSON.stringify(data) + "\n");
};
let run;
try {
  run = await open(file, send, { storage, readOnly });
  if (!stopping) {
    send({ ready: true });
    for await (const line of lines) {
      if (stopping) break;
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.op === "close") break;
        await run(msg);
      } catch (e) {
        send({ error: e.message });
      }
    }
  }
} catch (e) {
  console.error(e.message || String(e));
  process.exitCode = 1;
} finally {
  lines.close();
  if (run) {
    try {
      await run({ op: "close" });
    } catch {}
  }
  if (lock) lock.close();
}
