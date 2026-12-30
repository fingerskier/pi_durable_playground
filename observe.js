import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { serveStdio } from "./bridge.js";

const REQUIRED_TABLES = [
  "durable_schema",
  "durable_metadata",
  "conversations",
  "entries",
];

function verifyDurableSqlite(dbPath) {
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const names = new Set(
      probe
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    );
    const missing = REQUIRED_TABLES.filter((t) => !names.has(t));
    if (missing.length) {
      throw Error(
        `Not a Pi.Durable SQLite database (missing tables: ${missing.join(", ")})`,
      );
    }
    const row = probe
      .prepare("SELECT MAX(version) AS version FROM durable_schema")
      .get();
    if (
      typeof CURRENT_SQLITE_SCHEMA_VERSION === "number" &&
      Number(row?.version || 0) < CURRENT_SQLITE_SCHEMA_VERSION
    ) {
      throw Error(
        `Database schema v${row?.version ?? 0} is older than observer v${CURRENT_SQLITE_SCHEMA_VERSION}; refusing to migrate in observe mode.`,
      );
    }
  } finally {
    probe.close();
  }
}

const args = process.argv.slice(2);
const sep = args.indexOf("--");
const dbPath = sep !== -1 ? args[sep + 1] : args[0];

if (!dbPath) {
  console.error("Usage: node observe.js -- <path-to-sqlite>");
  process.exit(1);
}
if (!existsSync(dbPath)) {
  console.error("SQLite database not found: " + dbPath);
  process.exit(1);
}

try {
  verifyDurableSqlite(dbPath);
  const storage = await openNodeSqliteStorage(dbPath);
  const harness = await Harness.open(
    storage,
    {
      models: createModels(),
      registry: createRegistry(),
      readOnly: true,
    },
    ctx,
  );
  await serveStdio(harness, {
    readOnly: true,
    info: { mode: "observe", dbPath },
  });
} catch (e) {
  console.error(e.message || String(e));
  process.exit(1);
}
