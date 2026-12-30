import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PROVIDERS,
  getBuiltinCatalog,
  loadProviders,
  normalizeProvider,
  saveProviders,
} from "./providers.js";
import { normalizeAgentConfig } from "./scaffold.js";

test("getBuiltinCatalog exposes Pi AI built-in & OAuth providers and model catalogs", () => {
  const catalog = getBuiltinCatalog();
  assert.ok(catalog.builtinIds.includes("faux"));
  assert.ok(catalog.builtinIds.includes("openai"));
  assert.ok(catalog.builtinIds.includes("openai-codex"));
  assert.ok(catalog.builtinIds.includes("anthropic"));
  assert.ok(catalog.builtinIds.includes("google"));
  assert.ok(catalog.builtinIds.includes("google-ai-ultra"));
  assert.ok(catalog.builtinIds.includes("openrouter"));
  assert.ok(catalog.modelsByProvider.openai.length > 0);
  assert.ok(catalog.modelsByProvider["openai-codex"].length > 0);
  assert.ok(catalog.modelsByProvider.anthropic.length > 0);
  assert.ok(catalog.modelsByProvider["google-ai-ultra"].length > 0);
  assert.ok(catalog.modelsByProvider.openrouter.length > 0);
  assert.equal(catalog.modelsByProvider.faux[0].id, "faux-1");

  for (const id of ["anthropic", "openai-codex", "google-ai-ultra", "openrouter"]) {
    const def = DEFAULT_PROVIDERS.find((p) => p.id === id);
    assert.ok(def, `Missing default OAuth provider ${id}`);
    assert.equal(normalizeProvider(def).oauthSupported, true);
  }
});

test("providers CRUD persistence, validation, and symlink protection", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "providers-test-"));
  const file = join(dir, "providers.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing file loads defaults.
  const initial = loadProviders(file);
  assert.equal(initial.length, DEFAULT_PROVIDERS.length);

  // Add custom provider + update built-in provider models.
  const custom = normalizeProvider({
    id: "ollama",
    label: "Local Ollama",
    envVar: "",
    baseUrl: "http://127.0.0.1:11434/v1",
    models: "qwen2.5-coder:32b\nllama3.3:70b, qwen2.5-coder:32b",
  });
  assert.equal(custom.builtin, false);
  assert.deepEqual(custom.models, ["qwen2.5-coder:32b", "llama3.3:70b"]);

  const saved = saveProviders(file, [...initial, custom]);
  assert.equal(saved.length, initial.length + 1);
  const reloaded = loadProviders(file);
  assert.ok(reloaded.some((p) => p.id === "ollama" && p.baseUrl === "http://127.0.0.1:11434/v1"));

  // Rejects invalid, reserved, and duplicate IDs.
  assert.throws(() => normalizeProvider({ id: "Bad ID!" }), /Provider ID/);
  assert.throws(() => normalizeProvider({ id: "constructor" }), /Provider ID/);
  assert.throws(() => saveProviders(file, [custom, custom]), /Duplicate provider ID/);

  // Refuses symlinked providers.json.
  const other = join(dir, "other.json");
  writeFileSync(other, "[]");
  const sym = join(dir, "sym-providers.json");
  symlinkSync(other, sym);
  assert.throws(() => saveProviders(sym, initial), /symlinked/);

  // agent.config.json accepts arbitrary valid provider IDs and preserves defaultsByProvider.
  const cfg = normalizeAgentConfig({
    models: {
      providers: ["faux", "anthropic", "ollama"],
      default: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      defaultsByProvider: { openai: "gpt-5.4" },
    },
  });
  assert.deepEqual(cfg.models.providers, ["faux", "anthropic", "ollama"]);
  assert.equal(cfg.models.default.provider, "anthropic");
  assert.equal(cfg.models.defaultsByProvider.openai, "gpt-5.4");
  assert.equal(cfg.models.defaultsByProvider.anthropic, "claude-sonnet-4-5");
});
