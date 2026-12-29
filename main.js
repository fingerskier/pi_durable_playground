import { app, BrowserWindow, ipcMain } from "electron";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";

const validName = (name) =>
  typeof name === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(name);
const validHost = (host) =>
  typeof host === "string" &&
  (!host || /^[a-zA-Z0-9][a-zA-Z0-9@_.-]*$/.test(host));
const validStorage = (storage) => storage === "sqlite" || storage === "memory";
const normalizeProfile = (p) => ({
  name: p.name,
  host: p.host ?? "",
  storage: validStorage(p.storage) ? p.storage : "sqlite",
  readOnly: Boolean(p.readOnly),
});
const sameLaunch = (a, b) =>
  a.name === b.name &&
  a.host === b.host &&
  a.storage === b.storage &&
  a.readOnly === b.readOnly;
function loadProfiles(file) {
  if (!existsSync(file))
    return [normalizeProfile({ name: "sandbox", host: "" })];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((p) => p && validName(p.name) && validHost(p.host ?? ""))
    )
      return parsed.map(normalizeProfile);
  } catch {}
  return [normalizeProfile({ name: "sandbox", host: "" })];
}
function saveProfiles(file, profiles) {
  writeFileSync(file + ".tmp", JSON.stringify(profiles, null, 2));
  renameSync(file + ".tmp", file);
}

if (!app.requestSingleInstanceLock()) app.quit();
else
  launch().catch((e) => {
    console.error(e);
    app.exit(1);
  });
async function launch() {
  await app.whenReady();
  const file = join(app.getPath("userData"), "instances.json");
  const profiles = loadProfiles(file);
  const live = new Map();
  const win = new BrowserWindow({
    width: 1370,
    height: 880,
    minWidth: 1000,
    minHeight: 650,
    autoHideMenuBar: true,
    backgroundColor: "#101419",
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  function publish(index, data) {
    if (!win.isDestroyed()) win.webContents.send("update", index, data);
  }
  function getProfile(index) {
    if (!Number.isInteger(index) || index < 0 || index >= profiles.length)
      throw Error("Invalid instance");
    return profiles[index];
  }
  function start(index) {
    const profile = getProfile(index);
    const config = { ...profile };
    const { name, host, storage, readOnly } = config;
    if (live.has(profile)) return;
    if (!validName(name) || !validHost(host) || !validStorage(storage))
      throw Error("Use a simple instance name, SSH alias, and storage mode.");
    const hostArgs = ["--storage=" + storage];
    if (readOnly) hostArgs.push("--read-only");
    hostArgs.push("--", name);
    const child = host
      ? spawn("ssh", [
          "-T",
          "-oBatchMode=yes",
          "-oStrictHostKeyChecking=yes",
          "-oConnectTimeout=10",
          "--",
          host,
          "cd ~/pi_durable_playground && exec node host.js " +
            hostArgs.join(" "),
        ])
      : spawn(
          process.execPath,
          [join(import.meta.dirname, "host.js"), ...hostArgs],
          {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          },
        );
    const emit = (data) => {
      const currentIndex = profiles.indexOf(profile);
      if (currentIndex !== -1) publish(currentIndex, data);
    };
    live.set(profile, { child, config });
    emit({
      status: "Starting",
      pendingRestart: false,
      runningConfig: config,
    });
    let error = "";
    let reportedOptions = null;
    child.stderr.on("data", (chunk) => {
      error = (error + chunk).slice(-2000);
    });
    child.stdin.on("error", (e) => {
      error = e.message;
    });
    child.on("error", (e) => {
      error = e.message;
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const data = JSON.parse(line);
        if (data.runtimeOptions) reportedOptions = data.runtimeOptions;
        if (data.ready) {
          const needsVerify = config.storage !== "sqlite" || config.readOnly;
          if (
            needsVerify &&
            (!reportedOptions ||
              reportedOptions.storage !== config.storage ||
              Boolean(reportedOptions.readOnly) !== config.readOnly)
          ) {
            error =
              "Host did not honor requested storage/read-only options (update remote checkout).";
            child.kill("SIGTERM");
            return;
          }
          emit({ status: "Online" });
        } else {
          emit(data);
        }
      } catch {
        emit({ error: "Unexpected host output" });
      }
    });
    child.once("close", (code) => {
      if (live.get(profile)?.child === child) live.delete(profile);
      emit({
        status: "Stopped",
        pendingRestart: false,
        runningConfig: null,
        error: code === 0 ? "" : error.trim() || "Host disconnected",
      });
    });
  }
  function stopChild(child) {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null)
        return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };
      const termTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGTERM");
      }, 2000);
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGKILL");
        finish();
      }, 3500);
      child.once("close", finish);
      if (!child.stdin.writableEnded) child.stdin.end();
    });
  }
  ipcMain.handle("control", async (event, index, op, value) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    )
      throw Error("Invalid sender");
    if (op === "profiles") return profiles;
    if (op === "add") {
      const name = String(value?.name || "").trim();
      const host = String(value?.host || "").trim();
      const storage = value?.storage === "memory" ? "memory" : "sqlite";
      const readOnly = Boolean(value?.readOnly);
      if (!validName(name) || !validHost(host))
        throw Error("Invalid name or host");
      if (profiles.some((p) => p.name === name && p.host === host))
        throw Error("Already registered");
      const entry = { name, host, storage, readOnly };
      saveProfiles(file, [...profiles, entry]);
      profiles.push(entry);
      return profiles;
    }
    if (op === "edit") {
      const profile = getProfile(index);
      const name = String(value?.name || "").trim();
      const host = String(value?.host || "").trim();
      const storage = value?.storage === "memory" ? "memory" : "sqlite";
      const readOnly = Boolean(value?.readOnly);
      if (!validName(name) || !validHost(host))
        throw Error("Invalid name or host");
      if (
        profiles.some((p, i) => i !== index && p.name === name && p.host === host)
      )
        throw Error("Another instance already uses that name and host");
      const updated = { name, host, storage, readOnly };
      const next = profiles.map((p, i) => (i === index ? updated : p));
      saveProfiles(file, next);
      Object.assign(profile, updated);
      const running = live.get(profile);
      if (running) {
        publish(index, {
          pendingRestart: !sameLaunch(running.config, profile),
        });
      }
      return profiles;
    }
    if (op === "remove") {
      if (profiles.length <= 1) throw Error("Keep at least one instance");
      const profile = getProfile(index);
      if (live.has(profile))
        throw Error("Stop the instance before removing it");
      const next = profiles.filter((_, i) => i !== index);
      saveProfiles(file, next);
      profiles.splice(index, 1);
      return profiles;
    }
    if (op === "start") return start(index);
    if (op === "restart") {
      const profile = getProfile(index);
      const running = live.get(profile);
      if (running) {
        publish(index, { status: "Stopping" });
        await stopChild(running.child);
      }
      const nextIndex = profiles.indexOf(profile);
      if (nextIndex !== -1) start(nextIndex);
      return;
    }
    const profile = getProfile(index);
    const running = live.get(profile);
    const child = running?.child;
    if (!child || child.stdin.writableEnded)
      throw Error("Start the instance first");
    if (op === "close") {
      publish(index, { status: "Stopping" });
      child.stdin.end();
      return;
    }
    child.stdin.write(JSON.stringify({ op, value }) + "\n");
  });
  let shuttingDown = false;
  app.on("before-quit", (e) => {
    if (shuttingDown || !live.size) return;
    e.preventDefault();
    shuttingDown = true;
    const closing = [...live.values()].map(({ child }) => stopChild(child));
    Promise.all(closing).finally(() => {
      app.quit();
    });
  });
  win.on("closed", () => {
    app.quit();
  });
  await win.loadFile("index.html");
}
