import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { open } from "./runtime.js";
const name = process.argv[2] || "default";
if (!/^[a-zA-Z0-9_-]{1,48}$/.test(name)) throw Error("Invalid instance name");
const dir = process.env.PI_PLAYGROUND_HOME || join(homedir(), ".pi-playground");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = join(dir, name + ".sqlite");
// Hold an exclusive SQLite transaction on a separate file to prevent dual writers.
const lock = new DatabaseSync(file + ".lock");
try {
  lock.exec("BEGIN EXCLUSIVE");
} catch {
  throw Error("Instance already running");
}
const lines = createInterface({ input: process.stdin });
const send = (data) => process.stdout.write(JSON.stringify(data) + "\n");
const run = await open(file, send);
send({ ready: true });
for await (const line of lines) {
  try {
    const msg = JSON.parse(line);
    if (msg.op === "close") break;
    await run(msg);
  } catch (e) {
    send({ error: e.message });
  }
}
await run({ op: "close" });
lock.close();
