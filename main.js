import { app, BrowserWindow, ipcMain } from "electron";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

if (!app.requestSingleInstanceLock()) app.quit();
else
  launch().catch((e) => {
    console.error(e);
    app.exit(1);
  });
async function launch() {
  await app.whenReady();
  const file = join(app.getPath("userData"), "instances.json");
  const profiles = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : [{ name: "sandbox", host: "" }];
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
  function start(index) {
    const { name, host } = profiles[index];
    if (live.has(index)) return;
    if (
      !/^[a-zA-Z0-9_-]{1,48}$/.test(name) ||
      (host && !/^[a-zA-Z0-9][a-zA-Z0-9@_.-]*$/.test(host))
    )
      throw Error("Use a simple instance name and SSH alias.");
    const child = host
      ? spawn("ssh", [
          "-T",
          "-oBatchMode=yes",
          "-oStrictHostKeyChecking=yes",
          "-oConnectTimeout=10",
          host,
          "cd ~/pi_durable_playground && exec node host.js " + name,
        ])
      : spawn(process.execPath, [join(import.meta.dirname, "host.js"), name], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
    live.set(index, child);
    publish(index, { status: "Starting" });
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
        publish(index, data.ready ? { status: "Online" } : data);
      } catch {
        publish(index, { error: "Unexpected host output" });
      }
    });
    child.once("close", (code) => {
      live.delete(index);
      publish(index, {
        status: "Stopped",
        error: code === 0 ? "" : error || "Host disconnected",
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
      const { name, host } = value;
      if (
        !/^[a-zA-Z0-9_-]{1,48}$/.test(name) ||
        (host && !/^[a-zA-Z0-9][a-zA-Z0-9@_.-]*$/.test(host))
      )
        throw Error("Invalid name or host");
      if (profiles.some((p) => p.name === name && p.host === host))
        throw Error("Already registered");
      profiles.push({ name, host });
      writeFileSync(file, JSON.stringify(profiles));
      return profiles;
    }
    if (op === "start") return start(index);
    const child = live.get(index);
    if (!child || child.stdin.writableEnded)
      throw Error("Start the instance first");
    if (op === "close") {
      publish(index, { status: "Stopping" });
      child.stdin.end();
      return;
    }
    child.stdin.write(JSON.stringify({ op, value }) + "\n");
  });
  win.on("closed", () => {
    for (const child of live.values()) child.stdin.end();
    app.quit();
  });
  await win.loadFile("index.html");
}
