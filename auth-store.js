import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 10_000;
const STALE_LOCK_MS = 30_000;

/**
 * File-backed CredentialStore for @earendil-works/pi-ai.
 * Uses the canonical auth.json shape: { [providerId]: Credential }.
 * Safe atomic 0600 writes with serialized read-modify-write per store.
 */
export class FileCredentialStore {
  #filePath;
  #chain = Promise.resolve();

  constructor(filePath) {
    if (!filePath || typeof filePath !== "string") {
      throw Error("FileCredentialStore requires a filePath");
    }
    this.#filePath = resolve(filePath);
  }

  get filePath() {
    return this.#filePath;
  }

  #readAll() {
    if (!existsSync(this.#filePath)) return Object.create(null);
    const st = lstatSync(this.#filePath);
    if (st.isSymbolicLink()) {
      throw Error("Refusing to read symlinked auth file: " + this.#filePath);
    }
    const raw = readFileSync(this.#filePath, "utf8").trim();
    if (!raw) return Object.create(null);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw Error("Auth file must contain a JSON object");
    }
    const out = Object.create(null);
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === "object") out[k] = v;
    }
    return out;
  }

  #writeAll(data) {
    const dir = dirname(this.#filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if (lstatSync(this.#filePath).isSymbolicLink()) {
        throw Error("Refusing to overwrite symlinked auth file");
      }
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    const tmpPath = join(
      dir,
      `.auth.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW || 0);
    let fd;
    try {
      fd = openSync(tmpPath, flags, 0o600);
      writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
      closeSync(fd);
      fd = undefined;
      renameSync(tmpPath, this.#filePath);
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
  }

  #enqueue(fn) {
    const run = this.#chain.then(fn, fn);
    this.#chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async read(providerId) {
    return this.#enqueue(async () => {
      const all = this.#readAll();
      return Object.hasOwn(all, providerId) ? all[providerId] : undefined;
    });
  }

  async list() {
    return this.#enqueue(async () => {
      const all = this.#readAll();
      return Object.entries(all).map(([providerId, cred]) => ({
        providerId,
        type: cred.type,
      }));
    });
  }

  async #withFileLock(fn) {
    const dir = dirname(this.#filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lockPath = this.#filePath + ".lock";
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW || 0);
    let lockIno = null;
    while (lockIno === null) {
      try {
        const fd = openSync(lockPath, flags, 0o600);
        writeFileSync(fd, String(process.pid) + "\n", "utf8");
        closeSync(fd);
        lockIno = lstatSync(lockPath).ino;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            let holderAlive = false;
            try {
              const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
              if (Number.isInteger(pid) && pid > 0) {
                process.kill(pid, 0);
                holderAlive = true;
              }
            } catch (pe) {
              if (pe.code === "EPERM") holderAlive = true;
            }
            if (!holderAlive) {
              unlinkSync(lockPath);
              continue;
            }
          }
        } catch {}
        if (Date.now() >= deadline) {
          throw Error("Timed out waiting for auth file lock: " + lockPath);
        }
        await sleep(LOCK_RETRY_MS);
      }
    }
    const assertStillOwned = () => {
      try {
        if (lstatSync(lockPath).ino !== lockIno) {
          throw Error("Lost auth file lock during operation");
        }
      } catch (e) {
        if (e.message === "Lost auth file lock during operation") throw e;
        throw Error("Lost auth file lock during operation");
      }
    };
    try {
      return await fn(assertStillOwned);
    } finally {
      try {
        if (lstatSync(lockPath).ino === lockIno) unlinkSync(lockPath);
      } catch {}
    }
  }

  async modify(providerId, fn) {
    return this.#enqueue(() =>
      this.#withFileLock(async (assertStillOwned) => {
        const all = this.#readAll();
        const current = Object.hasOwn(all, providerId)
          ? all[providerId]
          : undefined;
        const next = await fn(current);
        if (next !== undefined) {
          assertStillOwned();
          all[providerId] = next;
          this.#writeAll(all);
          return next;
        }
        return current;
      }),
    );
  }

  async delete(providerId) {
    return this.#enqueue(() =>
      this.#withFileLock(async (assertStillOwned) => {
        const all = this.#readAll();
        if (!Object.hasOwn(all, providerId)) return;
        assertStillOwned();
        delete all[providerId];
        this.#writeAll(all);
      }),
    );
  }

  /**
   * Non-secret status summary safe to send to a UI renderer.
   */
  async statusSummary() {
    return this.#enqueue(async () => {
      const all = this.#readAll();
      const summary = {};
      for (const [providerId, cred] of Object.entries(all)) {
        summary[providerId] = {
          providerId,
          type: cred.type,
          loggedIn: true,
          expiresAt:
            cred.type === "oauth" && typeof cred.expires === "number"
              ? cred.expires
              : null,
        };
      }
      return summary;
    });
  }
}

/**
 * 0600 file store for per-app OAuth client credentials (e.g. Google AI Ultra),
 * kept separate from auth.json so auth.json stays strictly pi-ai CredentialStore compatible.
 */
export class OAuthClientStore {
  #store;

  constructor(filePath) {
    this.#store = new FileCredentialStore(filePath);
  }

  async read(providerId) {
    const entry = await this.#store.read(providerId);
    if (entry?.clientId && entry?.clientSecret) {
      return {
        clientId: String(entry.clientId),
        clientSecret: String(entry.clientSecret),
      };
    }
    return undefined;
  }

  async save(providerId, { clientId, clientSecret }) {
    const id = String(clientId || "").trim();
    const secret = String(clientSecret || "").trim();
    if (!id || !secret) {
      throw Error("Both Client ID and Client Secret are required.");
    }
    await this.#store.modify(providerId, async () => ({
      type: "oauth_client",
      clientId: id,
      clientSecret: secret,
    }));
  }

  async statusSummary() {
    const list = await this.#store.list();
    const out = {};
    for (const { providerId } of list) {
      const entry = await this.#store.read(providerId);
      if (entry?.clientId && entry?.clientSecret) {
        out[providerId] = {
          configured: true,
          clientIdHint:
            entry.clientId.length > 14
              ? entry.clientId.slice(0, 8) + "…" + entry.clientId.slice(-6)
              : "configured",
        };
      }
    }
    return out;
  }
}
