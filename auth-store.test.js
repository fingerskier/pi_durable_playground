import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCredentialStore, OAuthClientStore } from "./auth-store.js";

test("FileCredentialStore persists OAuth credentials with 0600 mode and never exposes secrets in statusSummary", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "auth-store-test-"));
  const file = join(dir, "auth.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new FileCredentialStore(file);
  assert.equal(await store.read("anthropic"), undefined);
  assert.deepEqual(await store.list(), []);

  await store.modify("openai-codex", async () => ({
    type: "oauth",
    access: "secret-access-token",
    refresh: "secret-refresh-token",
    expires: 1900000000000,
  }));

  const mode = statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);

  const readBack = await store.read("openai-codex");
  assert.equal(readBack.type, "oauth");
  assert.equal(readBack.access, "secret-access-token");

  const list = await store.list();
  assert.deepEqual(list, [{ providerId: "openai-codex", type: "oauth" }]);

  const summary = await store.statusSummary();
  assert.equal(summary["openai-codex"].loggedIn, true);
  assert.equal(summary["openai-codex"].expiresAt, 1900000000000);
  assert.equal("access" in summary["openai-codex"], false);
  assert.equal("refresh" in summary["openai-codex"], false);

  await store.delete("openai-codex");
  assert.equal(await store.read("openai-codex"), undefined);

  // Refuses symlinked auth files.
  const other = join(dir, "other.json");
  writeFileSync(other, "{}");
  const sym = join(dir, "sym-auth.json");
  symlinkSync(other, sym);
  const symStore = new FileCredentialStore(sym);
  await assert.rejects(symStore.read("anthropic"), /symlinked/);

  // OAuthClientStore stores clientId/clientSecret 0600 and never leaks clientSecret in statusSummary.
  const clientsFile = join(dir, "oauth-clients.json");
  const clients = new OAuthClientStore(clientsFile);
  await assert.rejects(
    clients.save("google-ai-ultra", { clientId: "only-id", clientSecret: "" }),
    /Both Client ID and Client Secret/,
  );
  await clients.save("google-ai-ultra", {
    clientId: "1234567890.apps.googleusercontent.com",
    clientSecret: "GOCSPX-top-secret-value",
  });
  assert.equal(statSync(clientsFile).mode & 0o777, 0o600);
  const loadedClient = await clients.read("google-ai-ultra");
  assert.equal(loadedClient.clientId, "1234567890.apps.googleusercontent.com");
  assert.equal(loadedClient.clientSecret, "GOCSPX-top-secret-value");
  const cSummary = await clients.statusSummary();
  assert.equal(cSummary["google-ai-ultra"].configured, true);
  assert.equal("clientSecret" in cSummary["google-ai-ultra"], false);
});
