import {
  builtinProviders,
  getBuiltinModels,
} from "@earendil-works/pi-ai/providers/all";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const VALID_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const RESERVED_IDS = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "tostring",
  "valueof",
]);

const OAUTH_CAPABLE = new Set([
  "anthropic",
  "openai-codex",
  "google-ai-ultra",
  "openrouter",
  "github-copilot",
  "kimi-coding",
  "xai",
  "meta",
  "radius",
]);

const VALID_AUTH_MODES = new Set(["api_key", "oauth", "both", "none"]);

const BUILTIN_ENV_HINTS = {
  openai: "OPENAI_API_KEY",
  "openai-codex": "OAuth (ChatGPT / Codex)",
  anthropic: "ANTHROPIC_API_KEY",
  google: "GEMINI_API_KEY",
  "google-ai-ultra": "GOOGLE_AI_ULTRA_CLIENT_ID + GOOGLE_AI_ULTRA_CLIENT_SECRET",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  groq: "GROQ_API_KEY",
  mistral: "MISTRAL_API_KEY",
  together: "TOGETHER_API_KEY",
  fireworks: "FIREWORKS_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
};

export const DEFAULT_PROVIDERS = [
  {
    id: "faux",
    label: "Offline Echo (faux)",
    builtin: true,
    authMode: "none",
    envVar: "",
    baseUrl: "",
    models: ["faux-1"],
  },
  {
    id: "anthropic",
    label: "Anthropic (Claude Pro/Max)",
    builtin: true,
    authMode: "both",
    envVar: "ANTHROPIC_API_KEY",
    baseUrl: "",
    models: [],
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex (ChatGPT OAuth)",
    builtin: true,
    authMode: "oauth",
    envVar: "",
    baseUrl: "",
    models: [],
  },
  {
    id: "google-ai-ultra",
    label: "Google AI Ultra (Antigravity)",
    builtin: true,
    authMode: "oauth",
    envVar: "GOOGLE_AI_ULTRA_CLIENT_ID",
    baseUrl: "",
    models: [],
  },
  {
    id: "openrouter",
    label: "OpenRouter (OAuth / API Key)",
    builtin: true,
    authMode: "both",
    envVar: "OPENROUTER_API_KEY",
    baseUrl: "",
    models: [],
  },
  {
    id: "openai",
    label: "OpenAI (API Key)",
    builtin: true,
    authMode: "api_key",
    envVar: "OPENAI_API_KEY",
    baseUrl: "",
    models: [],
  },
  {
    id: "google",
    label: "Google Gemini (API Key)",
    builtin: true,
    authMode: "api_key",
    envVar: "GEMINI_API_KEY",
    baseUrl: "",
    models: [],
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    builtin: true,
    authMode: "both",
    envVar: "XAI_API_KEY",
    baseUrl: "",
    models: [],
  },
];

let cachedCatalog = null;

/**
 * Returns all built-in @earendil-works/pi-ai provider IDs and their static model catalogs.
 */
export function getBuiltinCatalog() {
  if (cachedCatalog) return cachedCatalog;
  const builtinIds = [...new Set([...builtinProviders().map((p) => p.id), "google-ai-ultra"])].sort();
  const modelsByProvider = {
    faux: [{ id: "faux-1", name: "Offline Echo" }],
  };
  for (const id of builtinIds) {
    try {
      modelsByProvider[id] = getBuiltinModels(id).map((m) => ({
        id: m.id,
        name: m.name || m.id,
      }));
    } catch {
      modelsByProvider[id] = [];
    }
  }
  cachedCatalog = {
    builtinIds: ["faux", ...builtinIds],
    oauthCapableIds: [...OAUTH_CAPABLE],
    envHints: BUILTIN_ENV_HINTS,
    modelsByProvider,
  };
  return cachedCatalog;
}

export function normalizeProvider(raw) {
  const id = String(raw?.id || "")
    .trim()
    .toLowerCase();
  if (!VALID_ID.test(id) || RESERVED_IDS.has(id)) {
    throw Error(
      "Provider ID must be 1–48 lowercase letters, digits, hyphens, or underscores.",
    );
  }
  const catalog = getBuiltinCatalog();
  const builtin = catalog.builtinIds.includes(id);
  const oauthSupported = OAUTH_CAPABLE.has(id);
  const defaultAuthMode =
    id === "faux"
      ? "none"
      : id === "openai-codex" || id === "google-ai-ultra"
        ? "oauth"
        : oauthSupported
          ? "both"
          : "api_key";
  const authMode = VALID_AUTH_MODES.has(raw?.authMode)
    ? raw.authMode
    : defaultAuthMode;
  const label = String(raw?.label || id).trim() || id;
  const defaultHint = Object.hasOwn(BUILTIN_ENV_HINTS, id)
    ? BUILTIN_ENV_HINTS[id]
    : "";
  const envVar = String(
    raw?.envVar !== undefined ? raw.envVar : defaultHint,
  ).trim();
  const baseUrl = String(raw?.baseUrl || "").trim();
  const rawModels = Array.isArray(raw?.models)
    ? raw.models
    : typeof raw?.models === "string"
      ? raw.models.split(/[\n,]/)
      : [];
  const models = [
    ...new Set(rawModels.map((m) => String(m || "").trim()).filter(Boolean)),
  ];
  return {
    id,
    label,
    builtin,
    oauthSupported,
    authMode,
    envVar,
    baseUrl,
    models,
  };
}

export function normalizeProviderList(list) {
  if (!Array.isArray(list) || !list.length) {
    return DEFAULT_PROVIDERS.map(normalizeProvider);
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const p = normalizeProvider(item);
    if (seen.has(p.id)) {
      throw Error("Duplicate provider ID: " + p.id);
    }
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

export function loadProviders(file) {
  if (!file || !existsSync(file)) {
    return DEFAULT_PROVIDERS.map(normalizeProvider);
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return normalizeProviderList(parsed);
  } catch {
    return DEFAULT_PROVIDERS.map(normalizeProvider);
  }
}

export function saveProviders(file, list) {
  const normalized = normalizeProviderList(list);
  try {
    if (lstatSync(file).isSymbolicLink()) {
      throw Error("Refusing to overwrite symlinked providers.json");
    }
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const tmpPath = join(
    dirname(file),
    `.providers.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    writeFileSync(fd, JSON.stringify(normalized, null, 2) + "\n", "utf8");
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, file);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw e;
  }
  return normalized;
}
