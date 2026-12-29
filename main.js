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
function loadProfiles(file) {
  if (!existsSync(file)) return [{ name: "sandbox", host: "" }];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((p) => p && validName(p.name) && validHost(p.host ?? ""))
    )
      return parsed.map((p) => ({ name: p.name, host: p.host ?? "" }));
  } catch {}
  return [{ name: "sandbox", host: "" }];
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
    const { name, host } = profile;
    if (live.has(profile)) return;
    if (!validName(name) || !validHost(host))
      throw Error("Use a simple instance name and SSH alias.");
    const child = host
      ? spawn("ssh", [
          "-T",
          "-oBatchMode=yes",
          "-oStrictHostKeyChecking=yes",
          "-oConnectTimeout=10",
          "--",
          host,
          "cd ~/pi_durable_playground && exec node host.js " + name,
        ])
      : spawn(process.execPath, [join(import.meta.dirname, "host.js"), name], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
    const emit = (data) => {
      const currentIndex = profiles.indexOf(profile);
      if (currentIndex !== -1) publish(currentIndex, data);
    };
    live.set(profile, child);
    emit({ status: "Starting" });
    let error = "";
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
        emit(data.ready ? { status: "Online" } : data);
      } catch {
        emit({ error: "Unexpected host output" });
      }
    });
    child.once("close", (code) => {
      live.delete(profile);
      emit({
        status: "Stopped",
        error: code === 0 ? "" : error.trim() || "Host disconnected",
      });
    });
  }
  ipcMain.handle("control", (event, index, op, value) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    )
      throw Error("Invalid sender");
    if (op === "profiles") return profiles;
    if (op === "add") {
      const name = String(value?.name || "").trim();
      const host = String(value?.host || "").trim();
      if (!validName(name) || !validHost(host))
        throw Error("Invalid name or host");
      if (profiles.some((p) => p.name === name && p.host === host))
        throw Error("Already registered");
      const entry = { name, host };
      saveProfiles(file, [...profiles, entry]);
      profiles.push(entry);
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
    const profile = getProfile(index);
    const child = live.get(profile);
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
    const closing = [...live.values()].map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null)
            return resolve();
          child.once("close", resolve);
          child.stdin.end();
        }),
    );
    Promise.race([
      Promise.all(closing),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]).finally(() => {
      for (const child of live.values()) {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGTERM");
      }
      app.quit();
    });
  });
  win.on("closed", () => {
    app.quit();
  });
  await win.loadFile("index.html");
}
