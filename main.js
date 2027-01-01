import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  renameSync,
  watch as fsWatch,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  getBuiltinCatalog,
  loadProviders,
  saveProviders,
} from "./providers.js";
import {
  inspectProjectDir,
  saveAgentConfig,
  scaffoldProject,
} from "./scaffold.js";
import { discoverTailscaleStateAsync } from "./tailscale-serve.js";

const VALID_MODES = new Set(["stdio", "daemon", "observe"]);
const validName = (name) =>
  typeof name === "string" && name.trim().length > 0 && name.trim().length <= 64;
const validHost = (host) =>
  typeof host === "string" &&
  (!host || /^[a-zA-Z0-9][a-zA-Z0-9@_.-]*$/.test(host));
const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

function normalizeProfile(p) {
  const mode = VALID_MODES.has(p?.mode) ? p.mode : "stdio";
  return {
    name: String(p?.name || "instance").trim(),
    mode,
    host: String(p?.host || "").trim(),
    projectDir: String(p?.projectDir || "").trim(),
    command: String(p?.command || "node index.js --stdio").trim(),
    endpoint: String(p?.endpoint || "").trim(),
    dbPath: String(p?.dbPath || "").trim(),
  };
}

const sameLaunch = (a, b) =>
  a.name === b.name &&
  a.mode === b.mode &&
  a.host === b.host &&
  a.projectDir === b.projectDir &&
  a.command === b.command &&
  a.endpoint === b.endpoint &&
  a.dbPath === b.dbPath;

function loadProfiles(file) {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(parsed)) {
      return parsed
        .filter((p) => p && validName(p.name) && validHost(p.host ?? ""))
        .map(normalizeProfile);
    }
  } catch {}
  return [];
}

function saveProfiles(file, profiles) {
  writeFileSync(file + ".tmp", JSON.stringify(profiles, null, 2) + "\n");
  renameSync(file + ".tmp", file);
}

function parseTcpEndpoint(endpoint) {
  const m = /^([a-zA-Z0-9.-]+):(\d{1,5})$/.exec(endpoint);
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

function findTerminal() {
  const candidates = [
    process.env.TERMINAL,
    "xdg-terminal-exec",
    "foot",
    "ghostty",
    "alacritty",
    "kitty",
    "wezterm",
    "gnome-terminal",
    "xterm",
  ].filter(Boolean);
  for (const bin of candidates) {
    const r = spawnSync("which", [bin], { stdio: "ignore" });
    if (r.status === 0) return bin;
  }
  return null;
}

function spawnTerminalCommand({ cwd, host, localCmd, remoteCmd }) {
  const term = findTerminal();
  if (!term)
    throw Error(
      "No system terminal found (set $TERMINAL or install xdg-terminal-exec / foot / alacritty).",
    );
  let cmdArgs;
  if (host) {
    const remoteDir = cwd ? `cd ${shellQuote(cwd)} && ` : "";
    cmdArgs = ["ssh", "-t", "--", host, remoteDir + remoteCmd];
  } else {
    if (!cwd || !existsSync(cwd))
      throw Error("Project directory does not exist: " + (cwd || "(empty)"));
    cmdArgs = localCmd;
  }

  let args;
  const base = term.split("/").pop();
  if (base === "xdg-terminal-exec" || base === "foot" || base === "kitty") {
    args = cmdArgs;
  } else if (base === "wezterm") {
    args = ["start", "--", ...cmdArgs];
  } else if (base === "gnome-terminal") {
    args = ["--", ...cmdArgs];
  } else {
    args = ["-e", ...cmdArgs];
  }

  const child = spawn(term, args, {
    cwd: host ? undefined : cwd,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

function spawnPiTerminal({ cwd, host, prompt }) {
  return spawnTerminalCommand({
    cwd,
    host,
    localCmd: prompt ? ["pi", "--append-system-prompt", prompt] : ["pi"],
    remoteCmd: prompt
      ? `exec pi --append-system-prompt ${shellQuote(prompt)}`
      : "exec pi",
  });
}

function watchProject(dir, onChange) {
  if (!dir || !existsSync(dir)) return null;
  try {
    return fsWatch(dir, { recursive: true }, (_, filename) => {
      if (!filename) return;
      const norm = String(filename).replace(/\\/g, "/");
      if (
        norm.startsWith("node_modules/") ||
        norm.startsWith(".git/") ||
        norm.startsWith("data/") ||
        norm.includes("/node_modules/") ||
        /\.(sqlite|sqlite-wal|sqlite-shm|db|sock|lock|tmp)$/.test(norm)
      )
        return;
      if (/\.(js|mjs|cjs|ts|tsx|json)$/.test(norm)) onChange(norm);
    });
  } catch {
    return null;
  }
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
  const providersFile = join(app.getPath("userData"), "providers.json");
  const profiles = loadProfiles(file);
  let providers = loadProviders(providersFile);
  const live = new Map();
  const win = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1020,
    minHeight: 660,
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

  function stopProcess(child) {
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

  async function disconnectEntry(entry) {
    entry.watcher?.close();
    if (entry.kind === "socket") {
      try {
        if (!entry.socket.destroyed && entry.socket.writable) {
          entry.socket.write(JSON.stringify({ op: "detach" }) + "\n");
        }
      } catch {}
      await new Promise((resolve) => {
        if (entry.socket.destroyed) return resolve();
        const t = setTimeout(() => {
          entry.socket.destroy();
          resolve();
        }, 1000);
        entry.socket.once("close", () => {
          clearTimeout(t);
          resolve();
        });
        entry.socket.end();
      });
    } else if (entry.child) {
      await stopProcess(entry.child);
    }
  }

  function connect(index) {
    const profile = getProfile(index);
    const config = { ...profile };
    if (live.has(profile)) return;
    if (!validName(config.name) || !validHost(config.host))
      throw Error("Invalid instance name or SSH host.");

    const emit = (data) => {
      const currentIndex = profiles.indexOf(profile);
      if (currentIndex !== -1) publish(currentIndex, data);
    };

    const entry = {
      kind: "process",
      child: null,
      socket: null,
      config,
      watcher: null,
      status: "Starting",
      codeChanged: false,
    };

    const watcher =
      !config.host && config.projectDir
        ? watchProject(config.projectDir, () => {
            entry.codeChanged = true;
            emit({ codeChanged: true, projectChangedAt: Date.now() });
          })
        : null;
    entry.watcher = watcher;

    if (config.mode === "daemon" && !config.host) {
      if (!config.endpoint) {
        watcher?.close();
        throw Error("Set a Unix socket path or host:port endpoint first.");
      }
      const tcp = parseTcpEndpoint(config.endpoint);
      const socket = tcp
        ? createConnection({ host: tcp.host, port: tcp.port })
        : createConnection({ path: config.endpoint });
      entry.kind = "socket";
      entry.socket = socket;
      live.set(profile, entry);
      emit({
        status: "Starting",
        pendingRestart: false,
        codeChanged: false,
        runningConfig: config,
      });
      let error = "";
      const readyTimer = setTimeout(() => {
        if (entry.status === "Starting") {
          error = "Timed out waiting for daemon handshake";
          socket.destroy();
        }
      }, 15000);
      socket.on("error", (e) => {
        error = e.message;
      });
      const rl = createInterface({ input: socket });
      rl.on("error", () => {});
      rl.on("line", (line) => {
        if (!line.trim()) return;
        try {
          const data = JSON.parse(line);
          if (data.ready) {
            clearTimeout(readyTimer);
            entry.status = "Online";
            emit({ status: "Online" });
          } else {
            emit(data);
          }
        } catch {
          emit({ error: "Unexpected daemon output" });
        }
      });
      socket.once("close", (hadError) => {
        clearTimeout(readyTimer);
        rl.close();
        watcher?.close();
        if (live.get(profile) === entry) live.delete(profile);
        emit({
          status: "Stopped",
          pendingRestart: false,
          codeChanged: false,
          runningConfig: null,
          error: hadError ? error || "Daemon connection failed" : error || "",
        });
      });
      return;
    }

    let child;
    try {
      if (config.mode === "observe") {
        if (config.host)
          throw Error(
            "Zero-code SQLite observation is local-only (use Daemon or Managed stdio over SSH).",
          );
        if (!config.dbPath || !existsSync(config.dbPath))
          throw Error(
            "SQLite database not found: " + (config.dbPath || "(empty)"),
          );
        child = spawn(
          process.execPath,
          [join(import.meta.dirname, "observe.js"), "--", config.dbPath],
          { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
        );
      } else if (config.mode === "daemon" && config.host) {
        if (!config.endpoint)
          throw Error("Set a remote Unix socket path or host:port endpoint.");
        const tcp = parseTcpEndpoint(config.endpoint);
        const sshArgs = [
          "-T",
          "-oBatchMode=yes",
          "-oStrictHostKeyChecking=yes",
          "-oConnectTimeout=10",
        ];
        if (tcp) {
          sshArgs.push("-W", `${tcp.host}:${tcp.port}`, "--", config.host);
        } else {
          sshArgs.push(
            "--",
            config.host,
            `exec socat STDIO UNIX-CONNECT:${shellQuote(config.endpoint)}`,
          );
        }
        child = spawn("ssh", sshArgs);
      } else {
        // mode === "stdio" (managed external project)
        if (!config.projectDir) throw Error("Set a project directory first.");
        if (!config.command) throw Error("Set a launch command first.");
        if (config.host) {
          child = spawn("ssh", [
            "-T",
            "-oBatchMode=yes",
            "-oStrictHostKeyChecking=yes",
            "-oConnectTimeout=10",
            "--",
            config.host,
            `cd ${shellQuote(config.projectDir)} && exec ${config.command}`,
          ]);
        } else {
          if (!existsSync(config.projectDir))
            throw Error("Project directory not found: " + config.projectDir);
          child = spawn("/bin/sh", ["-lc", config.command], {
            cwd: config.projectDir,
          });
        }
      }
    } catch (e) {
      watcher?.close();
      throw e;
    }

    entry.child = child;
    live.set(profile, entry);
    emit({
      status: "Starting",
      pendingRestart: false,
      codeChanged: false,
      runningConfig: config,
    });
    let error = "";
    const readyTimer = setTimeout(() => {
      if (entry.status === "Starting") {
        error = "Timed out waiting for instance handshake";
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
      }
    }, 15000);
    child.stderr.on("data", (chunk) => {
      error = (error + chunk).slice(-2000);
    });
    child.stdin.on("error", (e) => {
      error = e.message;
    });
    child.on("error", (e) => {
      error = e.message;
    });
    const rl = createInterface({ input: child.stdout });
    rl.on("error", () => {});
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const data = JSON.parse(line);
        if (data.ready) {
          clearTimeout(readyTimer);
          entry.status = "Online";
          emit({ status: "Online" });
        } else {
          emit(data);
        }
      } catch {
        emit({ error: "Unexpected instance output" });
      }
    });
    child.once("close", (code) => {
      clearTimeout(readyTimer);
      rl.close();
      watcher?.close();
      if (live.get(profile) === entry) live.delete(profile);
      emit({
        status: "Stopped",
        pendingRestart: false,
        codeChanged: false,
        runningConfig: null,
        error: code === 0 ? "" : error.trim() || "Instance disconnected",
      });
    });
  }

  ipcMain.handle("control", async (event, index, op, value) => {
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame
    )
      throw Error("Invalid sender");

    if (op === "providers-state") {
      return { providers, catalog: getBuiltinCatalog() };
    }

    if (op === "save-providers") {
      const saved = saveProviders(providersFile, value);
      providers = saved;
      return { providers, catalog: getBuiltinCatalog() };
    }

    if (op === "login-on-host") {
      const profile = getProfile(index);
      const providerId = String(value?.providerId || "").trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(providerId)) {
        throw Error("Invalid provider ID");
      }
      const cwd =
        profile.projectDir ||
        (profile.dbPath ? dirname(profile.dbPath) : "");
      let hasLoginScript = false;
      if (!profile.host && cwd) {
        try {
          const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
          hasLoginScript = Boolean(pkg?.scripts?.login);
        } catch {}
      }
      const localLoginCmd = hasLoginScript
        ? `npm run login -- ${shellQuote(providerId)}`
        : `${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dirname, "login-host.js"))} ${shellQuote(providerId)}`;
      const localEnvPrefix = hasLoginScript ? "" : "ELECTRON_RUN_AS_NODE=1 ";
      const remoteLoginCmd = `if node -e 'const p=require("./package.json"); process.exit(p.scripts&&p.scripts.login?0:1)' 2>/dev/null; then npm run login -- ${shellQuote(providerId)}; elif [ -x ./node_modules/.bin/pi-ai ]; then ./node_modules/.bin/pi-ai login ${shellQuote(providerId)}; else echo "No login script or pi-ai CLI found in this project."; fi`;
      spawnTerminalCommand({
        cwd,
        host: profile.host,
        localCmd: [
          "/bin/sh",
          "-lc",
          `${localEnvPrefix}${localLoginCmd}; echo ""; echo "Done. Press Enter to close."; read _`,
        ],
        remoteCmd: `${remoteLoginCmd}; echo ""; echo "Done. Press Enter to close."; read _`,
      });
      return { ok: true };
    }

    if (op === "profiles") {
      // Re-hydrate live connection states if the renderer reloaded.
      queueMicrotask(() => {
        profiles.forEach((p, i) => {
          const running = live.get(p);
          if (!running) return;
          publish(i, {
            status: running.status,
            runningConfig: running.config,
            pendingRestart: !sameLaunch(running.config, p),
            codeChanged: running.codeChanged,
          });
          const syncCmd = JSON.stringify({ op: "sync" }) + "\n";
          try {
            if (running.kind === "socket" && running.socket?.writable) {
              running.socket.write(syncCmd);
            } else if (running.child?.stdin && !running.child.stdin.writableEnded) {
              running.child.stdin.write(syncCmd);
            }
          } catch {}
        });
      });
      return profiles;
    }

    if (op === "pick-path") {
      const kind = value?.kind || "dir";
      const res = await dialog.showOpenDialog(win, {
        title:
          kind === "dir"
            ? "Choose Pi.Durable project directory"
            : kind === "sqlite"
              ? "Choose SQLite database file"
              : "Choose Unix socket file",
        properties:
          kind === "dir"
            ? ["openDirectory", "createDirectory"]
            : ["openFile"],
        filters:
          kind === "sqlite"
            ? [{ name: "SQLite", extensions: ["sqlite", "db"] }]
            : undefined,
      });
      return res.canceled ? null : res.filePaths[0] || null;
    }

    if (op === "inspect-project") {
      const dir = String(value?.dir || "").trim();
      return inspectProjectDir(dir);
    }

    if (op === "tailscale-state") {
      return discoverTailscaleStateAsync();
    }

    if (op === "save-agent-config") {
      const profile = getProfile(index);
      if (profile.host)
        throw Error(
          "Direct agent.config.json editing is local-only; use Edit in Pi CLI for remote SSH projects.",
        );
      if (!profile.projectDir)
        throw Error("Set a local project directory first.");
      const saved = saveAgentConfig(profile.projectDir, value);
      const running = live.get(profile);
      if (running) {
        running.codeChanged = true;
        publish(index, { codeChanged: true, projectChangedAt: Date.now() });
      }
      return { config: saved, project: inspectProjectDir(profile.projectDir) };
    }

    if (op === "scaffold") {
      const dir = String(value?.projectDir || "").trim();
      const name = String(value?.name || "").trim();
      if (!dir) throw Error("Choose a target directory for the new project.");
      if (!validName(name)) throw Error("Enter a valid project name.");
      const created = scaffoldProject(dir, { name });
      const entry = normalizeProfile({
        name: created.name,
        mode: "stdio",
        host: "",
        projectDir: created.projectDir,
        command: created.command,
        endpoint: created.endpoint,
        dbPath: created.dbPath,
      });
      saveProfiles(file, [...profiles, entry]);
      profiles.push(entry);
      return { profiles, created };
    }

    if (op === "open-terminal") {
      const profile = getProfile(index);
      const cwd =
        profile.projectDir ||
        (profile.dbPath ? dirname(profile.dbPath) : "");
      spawnPiTerminal({
        cwd,
        host: profile.host,
        prompt: typeof value?.prompt === "string" ? value.prompt : "",
      });
      return { ok: true };
    }

    if (op === "add") {
      const entry = normalizeProfile(value);
      if (!validName(entry.name) || !validHost(entry.host))
        throw Error("Invalid instance name or SSH host.");
      saveProfiles(file, [...profiles, entry]);
      profiles.push(entry);
      return profiles;
    }

    if (op === "edit") {
      const profile = getProfile(index);
      const updated = normalizeProfile(value);
      if (!validName(updated.name) || !validHost(updated.host))
        throw Error("Invalid instance name or SSH host.");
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
      const profile = getProfile(index);
      if (live.has(profile))
        throw Error("Disconnect or stop the instance before removing it.");
      const next = profiles.filter((_, i) => i !== index);
      saveProfiles(file, next);
      profiles.splice(index, 1);
      return profiles;
    }

    if (op === "start") return connect(index);

    if (op === "restart") {
      const profile = getProfile(index);
      const running = live.get(profile);
      if (running) {
        publish(index, { status: "Stopping" });
        await disconnectEntry(running);
        if (live.get(profile) === running) live.delete(profile);
      }
      const nextIndex = profiles.indexOf(profile);
      if (nextIndex !== -1) connect(nextIndex);
      return;
    }

    const profile = getProfile(index);
    const running = live.get(profile);
    if (!running) throw Error("Connect or start the instance first.");
    if (op === "close") {
      publish(index, { status: "Stopping" });
      await disconnectEntry(running);
      return;
    }
    const line = JSON.stringify({ op, value }) + "\n";
    if (running.kind === "socket") {
      if (running.socket.destroyed || !running.socket.writable)
        throw Error("Daemon socket is not writable.");
      running.socket.write(line);
    } else {
      if (!running.child || running.child.stdin.writableEnded)
        throw Error("Instance process is not running.");
      running.child.stdin.write(line);
    }
  });

  let shuttingDown = false;
  app.on("before-quit", (e) => {
    if (shuttingDown || !live.size) return;
    e.preventDefault();
    shuttingDown = true;
    const closing = [...live.values()].map((entry) => disconnectEntry(entry));
    Promise.all(closing).finally(() => {
      app.quit();
    });
  });

  win.on("closed", () => {
    app.quit();
  });

  await win.loadFile("index.html");
}
