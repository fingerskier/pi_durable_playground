import { createModels } from "@earendil-works/pi-ai";
import {
  builtinProviders,
  googleAiUltraProvider,
} from "@earendil-works/pi-ai/providers/all";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { FileCredentialStore } from "./auth-store.js";

const cwd = process.cwd();
const configPath = join(cwd, "agent.config.json");
let config = {};
if (existsSync(configPath)) {
  try {
    config = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {}
}

const rawAuth = config.models?.authFile || "./data/auth.json";
const authPath = rawAuth.startsWith("~/")
  ? join(homedir(), rawAuth.slice(2))
  : resolve(cwd, rawAuth);

const providerId = String(process.argv[2] || "").trim().toLowerCase();
if (!providerId) {
  console.error(
    "Usage: node login-host.js <providerId> (e.g. anthropic, openai-codex, openrouter)",
  );
  process.exit(1);
}

function tryOpenBrowser(url) {
  if (!/^https:\/\//i.test(url)) return;
  try {
    const cmd =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args =
      process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

const models = createModels({ credentials: new FileCredentialStore(authPath) });
for (const p of builtinProviders()) models.setProvider(p);
if (
  providerId === "google-ai-ultra" &&
  process.env.GOOGLE_AI_ULTRA_CLIENT_ID &&
  process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET
) {
  models.setProvider(
    googleAiUltraProvider({
      clientId: process.env.GOOGLE_AI_ULTRA_CLIENT_ID,
      clientSecret: process.env.GOOGLE_AI_ULTRA_CLIENT_SECRET,
    }),
  );
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  console.log(`Signing in to "${providerId}" -> ${authPath}`);
  await models.login(providerId, "oauth", {
    notify(ev) {
      if (ev.type === "auth_url") {
        console.log("\nOpen in browser:\n" + ev.url);
        if (ev.instructions) console.log(ev.instructions);
        tryOpenBrowser(ev.url);
      } else if (ev.type === "device_code") {
        const uri = ev.verificationUriComplete || ev.verificationUri;
        console.log("\nVerification URL:\n" + uri);
        console.log("Code:", ev.userCode);
        tryOpenBrowser(uri);
      } else if (ev.type === "progress" || ev.type === "info") {
        console.log(ev.message);
      }
    },
    async prompt(p) {
      if (p.type === "select" && Array.isArray(p.options) && p.options.length) {
        console.log("\n" + (p.message || "Select an option:"));
        p.options.forEach((opt, idx) => {
          const mark = opt.id === p.default ? " (default)" : "";
          console.log(`  ${idx + 1}. ${opt.label || opt.id} [${opt.id}]${mark}`);
        });
        const ans = (
          await rl.question(`Choose [1-${p.options.length}] (Enter for default): `)
        ).trim();
        if (!ans && p.default) return p.default;
        const num = Number(ans);
        if (Number.isInteger(num) && num >= 1 && num <= p.options.length) {
          return p.options[num - 1].id;
        }
        return ans;
      }
      return (await rl.question((p.message || "Enter value") + ": ")).trim();
    },
  });
  console.log("\nSaved OAuth credentials for", providerId, "to", authPath);
} catch (e) {
  console.error("\nOAuth sign-in failed:", e.message || String(e));
  process.exitCode = 1;
} finally {
  rl.close();
}
