const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = cls || "";
  return e;
};
const button = (name, fn, active, cls) => {
  const b = el(
    "button",
    name,
    [cls, active ? "active" : ""].filter(Boolean).join(" "),
  );
  b.onclick = fn;
  return b;
};
const json = (v) => JSON.stringify(v, null, 2);

const MODE_LABELS = {
  stdio: "Managed",
  daemon: "Daemon",
  observe: "Observe",
};

const GUIDELINES = [
  {
    name: "registry · Extensions & Tools",
    mode: "live",
    desc: "Install or replace extensions in place via registry.install(defineExtension(...)). Publishes immediately and wakes blocked tasks without reopening the Harness.",
    prompt:
      "Inspect this Pi.Durable project's extensions and add a new replay-safe tool using defineTool() and defineExtension().",
  },
  {
    name: "defineTool · Replay Safety & api.memo",
    mode: "code",
    desc: "Tools may replay after a crash. Use replay: 'safe' with idempotent side effects, and store deadlines/external IDs in api.memo(key, value, ctx) before returning { kind: 'sleep', until }.",
    prompt:
      "Audit all tools in this Pi.Durable project for replay safety and ensure timers or non-deterministic values use api.memo().",
  },
  {
    name: "Subagent Delegation",
    mode: "code",
    desc: "Create task-owned child conversations inside api.commit() with ownership: { kind: 'task', taskId: api.taskId } and idempotent requestId so replays reuse the same child.",
    prompt:
      "Add or refine a subagent delegation tool in this Pi.Durable project using task-owned child conversations and idempotent requestId.",
  },
  {
    name: "HarnessOptions.settings()",
    mode: "live",
    desc: "Pass a settings: () => ({ toolExecution, steeringMode, followUpMode, afterFailedRun, restartLimit, compaction }) getter to Harness.open() so policies update live.",
    prompt:
      "Wire a dynamic HarnessOptions.settings() getter in this Pi.Durable project for toolExecution, queue modes, afterFailedRun, and compaction policy.",
  },
  {
    name: "Daemon Socket Bridge (serveSocket)",
    mode: "restart",
    desc: "Expose a Unix socket (./data/playground.sock) or TCP port via bridge.js serveSocket(harness, ...) so Pi Durable Studio can attach and detach without stopping the daemon.",
    prompt:
      "Ensure this Pi.Durable project exposes both --stdio and Unix socket daemon mode using bridge.js so Pi Durable Studio can attach and detach.",
  },
  {
    name: "Read-Only Storage Observer",
    mode: "restart",
    desc: "Open any Pi.Durable SQLite database with Harness.open(storage, { readOnly: true }) to inspect conversations, entries, and task graphs with zero writes or lock contention.",
    prompt:
      "Explain how this Pi.Durable project stores SQLite state and verify it works cleanly with a concurrent readOnly observer.",
  },
  {
    name: "Checkpoint & Task Migration",
    mode: "code",
    desc: "In-flight sleeping/waiting tasks in SQLite reference tool/task names and checkpoint shapes. Keep checkpoint schemas backward-compatible or add migration logic before renaming tasks.",
    prompt:
      "Review our Pi.Durable tools and tasks for checkpoint schema compatibility so in-flight durable tasks survive restarts safely.",
  },
];

let profiles = await pi.send(0, "profiles"),
  index = profiles.length ? 0 : -1,
  states = [],
  viewMode = "graph",
  selectedConv = "",
  selectedAgent = "",
  selectedRegistry = "",
  selectedProfile = "",
  inspectedDir = "",
  projectMeta = null;

const state = (i = index) => (i >= 0 ? (states[i] ??= {}) : {});

function error(message) {
  $("error").textContent = message || "";
  $("error").hidden = !message;
}

async function runFor(target, op, value) {
  error("");
  try {
    return await pi.send(target, op, value);
  } catch (e) {
    error(e.message);
  }
}

const run = (op, value) => runFor(index, op, value);

function selectInstance(i) {
  index = i;
  selectedConv = "";
  selectedAgent = "";
  selectedRegistry = "";
  selectedProfile = "";
  inspectedDir = "";
  projectMeta = null;
  $("input").value = "";
  $("editFeedback").hidden = true;
  error(state().error);
  render();
}

function setViewMode(mode) {
  viewMode = mode;
  $("modeGraph").classList.toggle("active", mode === "graph");
  $("modeConv").classList.toggle("active", mode === "conversation");
  $("graphView").hidden = mode !== "graph";
  $("convView").hidden = mode !== "conversation";
  if (mode === "graph") scheduleEdges();
}

function syncModeFields(prefix, mode) {
  $(prefix + "DirWrap").hidden = mode === "observe";
  $(prefix + "CmdWrap").hidden = mode !== "stdio";
  $(prefix + "EndpointWrap").hidden = mode !== "daemon";
  $(prefix + "DbWrap").hidden = mode !== "observe";
}

function actionVerb(mode, online) {
  if (mode === "daemon") return online ? "Detach" : "Attach";
  if (mode === "observe") return online ? "Close" : "Observe";
  return online ? "Stop" : "Start";
}

pi.listen((i, data) => {
  const s = (states[i] ??= {});
  if (data.status === "Starting") {
    states[i] = { ...data };
  } else {
    if (
      (data.history !== undefined || data.inspection !== undefined) &&
      data.conversationId !== undefined &&
      s.id !== undefined &&
      data.conversationId !== s.id
    )
      return;
    Object.assign(s, data);
  }
  const activeResult =
    data.result &&
    (!data.resultConversationId || data.resultConversationId === s.id);
  if (activeResult) {
    s.error =
      data.result.status === "unanswered"
        ? "Unanswered (" + (data.result.reason || "no action needed") + ")"
        : "";
  }
  if (i === index) {
    if (data.error !== undefined || activeResult) error(state().error);
    render();
  } else {
    sidebar();
    if (viewMode === "graph") renderGraph();
  }
});

function sidebar() {
  $("instances").replaceChildren(
    ...profiles.map((p, i) => {
      const st = states[i] || {};
      const active = st.runningConfig || p;
      const warn = st.pendingRestart
        ? "Restart"
        : st.codeChanged
          ? "Code changed"
          : "";
      const b = button(active.name, () => selectInstance(i), i === index);
      const flags = [
        MODE_LABELS[active.mode] || active.mode,
        active.host || "Local",
        st.status || "Offline",
        warn,
      ]
        .filter(Boolean)
        .join(" · ");
      b.append(el("small", flags));
      return b;
    }),
  );
  const s = state();
  $("threads").replaceChildren(
    ...(s.conversations || []).map((c) =>
      button(
        (c.owner ? "↳ Child " : "Conversation ") + "#" + c.id,
        () => {
          setViewMode("conversation");
          run("select", c.id);
        },
        c.id === s.id,
      ),
    ),
  );
}

function content(m) {
  const parts =
    typeof m.content === "string"
      ? [m.content]
      : (m.content || [])
          .map((x) => {
            if (x.type === "thinking" && x.thinking)
              return "[thinking] " + x.thinking;
            if (x.text) return x.text;
            if (x.name) return x.name + " " + JSON.stringify(x.arguments);
            return "";
          })
          .filter(Boolean);
  if (m.errorMessage) parts.push("Error: " + m.errorMessage);
  return parts.join("\n");
}

function renderCatalog() {
  $("sdkCatalog").replaceChildren(
    ...GUIDELINES.map((item) => {
      const box = el("div", "", "catalog-item");
      const head = el("div", "", "catalog-head");
      const code = el("code", item.name);
      const pill = el(
        "span",
        item.mode === "live"
          ? "Live"
          : item.mode === "code"
            ? "Code"
            : "Restart",
        "pill " + item.mode,
      );
      head.append(code, pill);
      box.append(head, el("small", item.desc));
      const actions = el("div", "", "catalog-actions");
      actions.append(
        button("Open in Pi CLI", () => {
          if (index < 0)
            return error("Select or add an instance first to open Pi CLI.");
          run("open-terminal", { prompt: item.prompt });
        }),
      );
      box.append(actions);
      return box;
    }),
  );
}

let edgeFrame = 0;
function scheduleEdges() {
  cancelAnimationFrame(edgeFrame);
  edgeFrame = requestAnimationFrame(drawGraphEdges);
}

function drawGraphEdges() {
  const svg = $("graphEdges");
  const stage = $("graphStage");
  if (!svg || !stage || $("graphView").hidden) return;
  svg.replaceChildren();
  const src = stage.querySelector(".node-card.selected");
  const targets = stage.querySelectorAll(".conv-node");
  if (!src || !targets.length) return;
  const stageRect = stage.getBoundingClientRect();
  const srcRect = src.getBoundingClientRect();
  const x1 = srcRect.right - stageRect.left + stage.scrollLeft;
  const y1 =
    srcRect.top + srcRect.height / 2 - stageRect.top + stage.scrollTop;
  const ns = "http://www.w3.org/2000/svg";
  for (const node of targets) {
    const tRect = node.getBoundingClientRect();
    const x2 = tRect.left - stageRect.left + stage.scrollLeft;
    const y2 = tRect.top + tRect.height / 2 - stageRect.top + stage.scrollTop;
    const dx = Math.max(28, (x2 - x1) * 0.45);
    const path = document.createElementNS(ns, "path");
    path.setAttribute(
      "d",
      `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
    );
    path.setAttribute("fill", "none");
    path.setAttribute(
      "stroke",
      node.classList.contains("active-conv") ? "#72cca5" : "#3a4959",
    );
    path.setAttribute(
      "stroke-width",
      node.classList.contains("active-conv") ? "2" : "1.5",
    );
    if (node.classList.contains("child-conv"))
      path.setAttribute("stroke-dasharray", "4 4");
    svg.append(path);
  }
}

function renderGraph() {
  const onlineCount = profiles.filter(
    (_, i) => states[i]?.status === "Online",
  ).length;
  $("graphSummary").textContent =
    `${profiles.length} external instance${profiles.length === 1 ? "" : "s"} · ${onlineCount} connected`;

  const instCol = $("graphInstances");
  const detailCol = $("graphDetails");

  if (!profiles.length) {
    instCol.replaceChildren(el("div", "External Instances", "graph-col-title"));
    const card = el("div", "", "node-card");
    card.append(
      el("strong", "Connect your first Pi.Durable project"),
      el(
        "small",
        "Add an existing external Node.js Pi.Durable project (Managed stdio, Daemon socket, or zero-code SQLite observer), or scaffold a brand-new standalone project on disk.",
      ),
    );
    const actions = el("div", "", "node-actions");
    actions.append(
      button("⚡ Scaffold project", openScaffoldDialog, false, "accent"),
      button("＋ Add external instance", openAddDialog),
    );
    card.append(actions);
    instCol.append(card);

    detailCol.replaceChildren(
      el("div", "How it works", "graph-col-title"),
      (() => {
        const info = el("div", "", "node-card");
        info.append(
          el("strong", "Studio + Pi CLI workflow"),
          el(
            "small",
            "Each node is an independent Node.js project. Use Studio to observe conversations, tasks, and registry capabilities—and launch Pi CLI in any project directory to edit tools, hooks, or extensions.",
          ),
        );
        return info;
      })(),
    );
    scheduleEdges();
    return;
  }

  instCol.replaceChildren(el("div", "External Instances", "graph-col-title"));
  profiles.forEach((p, i) => {
    const st = states[i] || {};
    const active = st.runningConfig || p;
    const online = st.status === "Online";
    const busy = ["Starting", "Stopping"].includes(st.status);
    const card = el("div", "", "node-card" + (i === index ? " selected" : ""));
    card.onclick = () => selectInstance(i);
    card.ondblclick = () => {
      selectInstance(i);
      setViewMode("conversation");
    };

    const head = el("div", "", "node-head");
    head.append(
      el("strong", active.name),
      el(
        "span",
        st.status || "Offline",
        "pill" + (online ? " online" : ""),
      ),
    );

    const meta = el("div", "", "node-meta");
    meta.append(
      el("span", MODE_LABELS[active.mode] || active.mode, "pill"),
      el("span", active.host ? "SSH: " + active.host : "Local", "pill"),
    );
    if (st.runtimeOptions?.readOnly || active.mode === "observe") {
      meta.append(el("span", "Read-only", "pill"));
    }
    if (st.pendingRestart) {
      meta.append(el("span", "Restart to apply", "pill warn"));
    }
    if (st.codeChanged) {
      meta.append(el("span", "Code changed", "pill warn"));
    }

    const loc =
      active.mode === "daemon"
        ? active.endpoint
        : active.mode === "observe"
          ? active.dbPath
          : active.projectDir;
    const convCount = st.conversations?.length || 0;
    const taskCount = Object.keys(st.graph?.tasks || {}).length;
    const stats = el("div", "", "node-stats");
    stats.append(
      el(
        "span",
        online
          ? `${convCount} conv${convCount === 1 ? "" : "s"} · ${taskCount} active task${taskCount === 1 ? "" : "s"}`
          : loc || "Not configured",
      ),
    );

    const actions = el("div", "", "node-actions");
    const powerBtn = button(
      actionVerb(active.mode, online),
      (e) => {
        e.stopPropagation();
        selectInstance(i);
        runFor(i, online ? "close" : "start");
      },
      false,
      online ? "" : "accent",
    );
    powerBtn.disabled = busy;
    actions.append(powerBtn);

    if ((st.pendingRestart || st.codeChanged) && online) {
      actions.append(
        button(
          active.mode === "daemon" ? "Reconnect" : "Restart",
          (e) => {
            e.stopPropagation();
            selectInstance(i);
            runFor(i, "restart");
          },
          false,
          "warn-btn",
        ),
      );
    }
    if (active.projectDir || active.dbPath) {
      actions.append(
        button("Pi CLI", (e) => {
          e.stopPropagation();
          selectInstance(i);
          runFor(i, "open-terminal", {});
        }),
      );
    }
    if (online) {
      actions.append(
        button("Open", (e) => {
          e.stopPropagation();
          selectInstance(i);
          setViewMode("conversation");
        }),
      );
    }

    card.append(head, meta, stats, actions);
    instCol.append(card);
  });

  const curProfile = profiles[index];
  const s = state();
  const active = s.runningConfig || curProfile;
  const online = s.status === "Online";
  detailCol.replaceChildren(
    el("div", `${active.name} · Conversations`, "graph-col-title"),
  );
  if (!online) {
    const empty = el("div", "", "node-card");
    empty.append(
      el("strong", "Instance not connected"),
      el(
        "small",
        active.mode === "daemon"
          ? "Start your daemon process and click Attach, or open the project in Pi CLI."
          : active.mode === "observe"
            ? "Click Observe to open this SQLite database read-only."
            : "Click Start to launch this project's stdio bridge, or open it in Pi CLI.",
      ),
    );
    detailCol.append(empty);
  } else if (!(s.conversations || []).length) {
    const empty = el("div", "", "node-card");
    empty.append(
      el("strong", "No conversations"),
      el(
        "small",
        s.runtimeOptions?.readOnly
          ? "This read-only session has no stored conversations yet."
          : "Create a conversation from the left sidebar.",
      ),
    );
    detailCol.append(empty);
  } else {
    for (const c of s.conversations) {
      const node = el(
        "div",
        "",
        [
          "conv-node",
          c.id === s.id ? "active-conv" : "",
          c.owner ? "child-conv" : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      node.onclick = () => {
        setViewMode("conversation");
        run("select", c.id);
      };
      const head = el("div", "", "node-head");
      head.append(
        el("strong", (c.owner ? "↳ Child " : "Conversation ") + "#" + c.id),
        c.id === s.id ? el("span", "Selected", "pill online") : el("span", ""),
      );
      const sub = el(
        "small",
        c.owner
          ? `Owned by conversation #${c.owner.conversationId ?? "?"}`
          : "Ownerless conversation · click to open",
      );
      node.append(head, sub);
      detailCol.append(node);
    }
  }
  scheduleEdges();
}

function renderProjectMeta() {
  const box = $("projectMeta");
  const profile = profiles[index];
  if (!profile) {
    box.replaceChildren();
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (profile.host) {
    box.replaceChildren(
      el("strong", "Remote SSH project"),
      el("small", `${profile.host} · ${profile.projectDir || profile.endpoint}`),
    );
    return;
  }
  if (!profile.projectDir) {
    box.replaceChildren(
      el("strong", "No project directory set"),
      el("small", "Set a project directory to inspect package.json and launch Pi CLI."),
    );
    return;
  }
  if (!projectMeta || projectMeta.dir !== profile.projectDir) {
    box.replaceChildren(el("small", "Inspecting project directory…"));
    return;
  }
  if (!projectMeta.exists) {
    box.replaceChildren(
      el("strong", "Directory not found"),
      el("small", profile.projectDir),
    );
    return;
  }
  const lines = [
    projectMeta.packageName
      ? `Package: ${projectMeta.packageName}`
      : "No package.json found",
    projectMeta.piDurableVersion
      ? `@earendil-works/pi-durable: ${projectMeta.piDurableVersion}`
      : "@earendil-works/pi-durable not listed in package.json",
    projectMeta.hasNodeModules
      ? "node_modules: installed"
      : "node_modules: missing (run npm install)",
  ];
  if (projectMeta.sqliteFiles?.length) {
    lines.push("SQLite: " + projectMeta.sqliteFiles.join(", "));
  }
  if (projectMeta.socketFiles?.length) {
    lines.push("Sockets: " + projectMeta.socketFiles.join(", "));
  }
  box.replaceChildren(
    el("strong", profile.projectDir),
    ...lines.map((l) => el("small", l)),
  );
}

async function refreshProjectMeta(profile) {
  if (!profile || profile.host || !profile.projectDir) return;
  if (inspectedDir === profile.projectDir) return;
  inspectedDir = profile.projectDir;
  const dir = profile.projectDir;
  try {
    const info = await pi.send(0, "inspect-project", { dir });
    if (profiles[index]?.projectDir === dir) {
      projectMeta = info;
      renderProjectMeta();
    }
  } catch {}
}

function render() {
  sidebar();
  const profile = profiles[index];
  if (!profile) {
    $("title").textContent = "No instance selected";
    $("status").textContent = "Add an external project or scaffold a new one";
    $("restartBadge").hidden = true;
    $("codeBadge").hidden = true;
    $("restartBtn").hidden = true;
    $("remove").hidden = true;
    $("power").hidden = true;
    $("piCliBtn").hidden = true;
    $("pendingNotice").hidden = true;
    for (const id of ["threads", "new", "composer", "Live", "Instance", "Tasks", "Inspect"])
      $(id).inert = true;
    renderProjectMeta();
    if (viewMode === "graph") renderGraph();
    return;
  }

  const s = state(),
    active = s.runningConfig || profile,
    online = s.status === "Online",
    busyPower = ["Starting", "Stopping"].includes(s.status),
    readOnly = Boolean(s.runtimeOptions?.readOnly || active.mode === "observe"),
    needsAttention = Boolean(s.pendingRestart || s.codeChanged),
    docs = s.view?.docs || {},
    live = docs["pi.live"] || {},
    agent = docs["pi.agent"] || {};

  $("title").textContent = active.name + (s.id ? " / #" + s.id : "");
  $("restartBadge").hidden = !s.pendingRestart;
  $("codeBadge").hidden = !s.codeChanged;
  $("restartBtn").hidden = !needsAttention || !online || busyPower;
  $("restartBtn").textContent =
    active.mode === "daemon" ? "Reconnect" : "Restart";
  $("pendingNotice").hidden = !needsAttention;
  $("pendingText").textContent = s.codeChanged
    ? active.mode === "daemon"
      ? "Project files changed on disk. Restart your external daemon process, then Reconnect."
      : "Project files changed on disk. Restart the instance to load updated code."
    : "Saved connection settings differ from the active connection. Restart or reconnect to apply.";
  $("restartNow").textContent =
    active.mode === "daemon" ? "Reconnect now" : "Restart now";

  $("status").textContent = online
    ? (readOnly ? "Read-only" : live.run ? "Running" : "Idle") +
      " · " +
      (MODE_LABELS[active.mode] || active.mode) +
      " · " +
      (agent.model?.modelId || "no conversation") +
      " · " +
      (docs["pi.inbox"]?.items.length || 0) +
      " queued"
    : (s.status || "Offline") +
      " · " +
      (MODE_LABELS[active.mode] || active.mode) +
      " · " +
      (active.host || "Local");

  $("power").hidden = false;
  $("power").textContent = actionVerb(active.mode, online);
  $("power").disabled = busyPower;
  $("remove").hidden = online || busyPower;
  $("piCliBtn").hidden = !(profile.projectDir || profile.dbPath);

  $("Instance").inert = false;
  for (const id of ["threads", "Tasks", "Inspect"]) $(id).inert = !online;
  $("Live").inert = !online || readOnly;
  $("new").inert = !online || readOnly;
  $("composer").inert = !online || readOnly || !s.id;

  const profileKey = [index, json(profile)].join(":");
  if (selectedProfile !== profileKey) {
    selectedProfile = profileKey;
    $("editName").value = profile.name;
    $("editMode").value = profile.mode;
    $("editHost").value = profile.host || "";
    $("editProjectDir").value = profile.projectDir || "";
    $("editCommand").value = profile.command || "node index.js --stdio";
    $("editEndpoint").value = profile.endpoint || "";
    $("editDbPath").value = profile.dbPath || "";
    syncModeFields("edit", profile.mode);
  }
  renderProjectMeta();
  refreshProjectMeta(profile);

  const convKey = [index, s.id, online].join(":");
  const convChanged = selectedConv !== convKey;
  if (convChanged) {
    selectedConv = convKey;
    s.inspection = null;
    s.history = null;
  }

  const regKey = [index, json(s.registry), online].join(":");
  if (selectedRegistry !== regKey) {
    selectedRegistry = regKey;
    const exts = s.registry?.extensions || [];
    $("registryList").replaceChildren(
      ...(exts.length
        ? exts.flatMap((ext) => [
            el("span", "ext:" + ext.name, "pill live"),
            ...ext.sections.map((sec) => el("span", "sec:" + sec, "pill")),
          ])
        : [el("small", "No extensions reported by this instance.")]),
    );
    const tools = s.registry?.tools || [];
    $("registryTools").replaceChildren(
      ...(tools.length
        ? tools.map((t) => {
            const box = el("div", "", "tool-item");
            box.append(
              el("strong", t.name),
              el("small", `${t.extension} · ${t.description || "no description"}`),
            );
            return box;
          })
        : [el("small", "No tools registered.")]),
    );
  }

  const agentKey = [
    index,
    s.id,
    json(agent),
    (s.models || []).length,
    online,
  ].join(":");
  if (selectedAgent !== agentKey) {
    selectedAgent = agentKey;
    const models = s.models || [];
    $("model").replaceChildren(
      ...(models.length
        ? models.map(
            (m) =>
              new Option(
                m.provider === "faux" ? "Offline · Echo" : `${m.provider}/${m.modelId}`,
                json(m),
                false,
                m.provider === agent.model?.provider &&
                  m.modelId === agent.model?.modelId,
              ),
          )
        : agent.model
          ? [new Option(`${agent.model.provider}/${agent.model.modelId}`, json(agent.model), true, true)]
          : []),
    );
    $("thinking").value = agent.thinkingLevel || "";
    $("limit").value = agent.maxTurns || 6;
    $("tools").checked = !agent.tools;
    $("agentInstructions").value = agent.instructions || "";
    $("agentCwd").value = agent.cwd || "";
  }

  if (viewMode === "graph") renderGraph();

  const log = $("log"),
    bottom = log.scrollHeight - log.scrollTop - log.clientHeight < 55;
  log.replaceChildren();
  if (s.view?.before) {
    log.append(
      el(
        "div",
        "Earlier entries are stored on disk — open Inspect → History to browse.",
        "notice",
      ),
    );
  }
  function message(m, id, kind) {
    if (kind === "pi.reset" && !m) {
      const a = el("article", "", "meta");
      if (id && !readOnly) a.append(button("Fork", () => run("fork", id)));
      a.append(
        el("small", "CONTEXT RESET" + (id ? "  #" + id : "")),
        document.createTextNode(
          "New active context started. Earlier history stays on disk.",
        ),
      );
      log.append(a);
      return;
    }
    if (!m || m.role === "system") return;
    let cls = m.role;
    let label = m.role.toUpperCase();
    if (kind === "pi.reset") {
      cls = "meta";
      label = "CONTEXT RESET · HANDOFF";
    } else if (kind === "pi.compaction") {
      cls = "meta";
      label = "COMPACTION SUMMARY";
    } else if (m.role === "toolResult") {
      cls = "toolResult" + (m.isError ? " err" : "");
      label =
        "TOOL RESULT · " +
        (m.toolName || "tool") +
        (m.isError ? " · ERROR" : "");
    }
    const a = el("article", "", cls);
    if (id && !readOnly) a.append(button("Fork", () => run("fork", id)));
    a.append(
      el("small", label + (id ? "  #" + id : "")),
      document.createTextNode(content(m)),
    );
    log.append(a);
  }
  for (const entry of s.view?.entries || [])
    message(entry.model?.[0], entry.id, entry.kind);
  message(live.generation?.message);
  if (!log.children.length) {
    const box = el("div", "", "empty");
    box.append(
      el(
        "h2",
        !online
          ? "Connect to this instance"
          : readOnly
            ? "Read-only observer"
            : "Ready for durable runs",
      ),
      el(
        "p",
        !online
          ? "Click Start / Attach / Observe in the header to connect to this external Pi.Durable instance."
          : readOnly
            ? "Observing SQLite storage read-only. Inspect conversations, entries, and task graphs without mutating state."
            : "Send a message to this conversation, or open the project in Pi CLI to customize its extensions and tools.",
      ),
    );
    log.append(box);
  }
  if (bottom || convChanged) log.scrollTop = log.scrollHeight;

  const tasks = Object.values(s.graph?.tasks || {});
  $("tasks").replaceChildren(
    ...tasks.map((t) =>
      button("Cancel #" + t.id + " · " + t.kind, () => run("cancel", t.id)),
    ),
  );
  $("graph").textContent = tasks.length ? json(s.graph) : "No active tasks";
  $("pages").hidden = $("source").value !== "History";
  $("older").disabled = !s.history?.next;
  $("raw").textContent = json(
    [
      s.view,
      docs["pi.usage"],
      docs["pi.inbox"],
      s.inspection ||
        "Take a snapshot to inspect the runtime, context and usage.",
      s.history?.items || "Choose Newest to browse persisted entries.",
    ][$("source").selectedIndex],
  );
}

$("modeGraph").onclick = () => setViewMode("graph");
$("modeConv").onclick = () => setViewMode("conversation");
$("power").onclick = () => run(state().status === "Online" ? "close" : "start");
$("restartBtn").onclick = () => run("restart");
$("restartNow").onclick = () => run("restart");
$("piCliBtn").onclick = () => run("open-terminal", {});
$("editInPiCli").onclick = () => run("open-terminal", {});

$("remove").onclick = async () => {
  const target = index;
  const { name } = profiles[target];
  if (
    !confirm(
      `Remove "${name}" from Studio? Your external project files on disk are not deleted.`,
    )
  )
    return;
  error("");
  let rows;
  try {
    rows = await pi.send(target, "remove");
  } catch (e) {
    return error(e.message);
  }
  if (rows) {
    profiles = rows;
    states.splice(target, 1);
    if (!profiles.length) index = -1;
    else if (index > target) index--;
    else index = Math.min(index, profiles.length - 1);
    selectInstance(index);
  }
};

function openAddDialog() {
  $("dialogError").hidden = true;
  $("dialogError").textContent = "";
  syncModeFields("add", $("addMode").value);
  $("addDialog").showModal();
}
function openScaffoldDialog() {
  $("scafError").hidden = true;
  $("scafError").textContent = "";
  $("scaffoldDialog").showModal();
}

$("add").onclick = openAddDialog;
$("graphAdd").onclick = openAddDialog;
$("cancelAdd").onclick = () => $("addDialog").close();
$("scaffoldBtn").onclick = openScaffoldDialog;
$("graphScaffold").onclick = openScaffoldDialog;
$("cancelScaf").onclick = () => $("scaffoldDialog").close();

$("addMode").onchange = () => syncModeFields("add", $("addMode").value);
$("editMode").onchange = () => syncModeFields("edit", $("editMode").value);

async function bindPicker(btnId, inputId, kind) {
  $(btnId).onclick = async () => {
    const picked = await pi.send(0, "pick-path", { kind });
    if (picked) $(inputId).value = picked;
  };
}
bindPicker("pickAddDir", "addProjectDir", "dir");
bindPicker("pickAddEndpoint", "addEndpoint", "socket");
bindPicker("pickAddDb", "addDbPath", "sqlite");
bindPicker("pickEditDir", "editProjectDir", "dir");
bindPicker("pickEditEndpoint", "editEndpoint", "socket");
bindPicker("pickEditDb", "editDbPath", "sqlite");
bindPicker("pickScafDir", "scafDir", "dir");

$("addForm").onsubmit = async (e) => {
  e.preventDefault();
  $("dialogError").hidden = true;
  try {
    const rows = await pi.send(0, "add", {
      name: $("addName").value.trim(),
      mode: $("addMode").value,
      host: $("addHost").value.trim(),
      projectDir: $("addProjectDir").value.trim(),
      command: $("addCommand").value.trim(),
      endpoint: $("addEndpoint").value.trim(),
      dbPath: $("addDbPath").value.trim(),
    });
    $("addDialog").close();
    if (rows) {
      profiles = rows;
      e.target.reset();
      $("addCommand").value = "node index.js --stdio";
      selectInstance(rows.length - 1);
    }
  } catch (err) {
    $("dialogError").textContent = err.message;
    $("dialogError").hidden = false;
  }
};

$("scaffoldForm").onsubmit = async (e) => {
  e.preventDefault();
  $("scafError").hidden = true;
  try {
    const res = await pi.send(0, "scaffold", {
      name: $("scafName").value.trim(),
      projectDir: $("scafDir").value.trim(),
    });
    $("scaffoldDialog").close();
    if (res?.profiles) {
      profiles = res.profiles;
      e.target.reset();
      selectInstance(res.profiles.length - 1);
      $("editFeedback").textContent =
        "Project created! Run npm install (or click Open in Pi CLI) before starting.";
      $("editFeedback").className = "ok-text";
      $("editFeedback").hidden = false;
    }
  } catch (err) {
    $("scafError").textContent = err.message;
    $("scafError").hidden = false;
  }
};

$("saveProfile").onclick = async () => {
  const target = index;
  if (target < 0) return;
  $("editFeedback").hidden = true;
  const rows = await runFor(target, "edit", {
    name: $("editName").value.trim(),
    mode: $("editMode").value,
    host: $("editHost").value.trim(),
    projectDir: $("editProjectDir").value.trim(),
    command: $("editCommand").value.trim(),
    endpoint: $("editEndpoint").value.trim(),
    dbPath: $("editDbPath").value.trim(),
  });
  if (rows) {
    profiles = rows;
    selectedProfile = "";
    inspectedDir = "";
    const running = states[target]?.status === "Online";
    $("editFeedback").textContent = running
      ? "Saved. Restart or reconnect to apply connection changes."
      : "Connection settings saved.";
    $("editFeedback").className = "ok-text";
    $("editFeedback").hidden = false;
    render();
  }
};

for (const op of ["new", "abort", "continue"])
  $(op).onclick = () => {
    if (op === "new") setViewMode("conversation");
    run(op);
  };
for (const op of ["send", "steer"])
  $(op).onclick = () => {
    const v = $("input").value.trim();
    if (v) {
      run(op, v);
      $("input").value = "";
    }
  };
$("input").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("send").click();
  }
};

$("apply").onclick = () => {
  const maxTurns = Number($("limit").value);
  if (!Number.isInteger(maxTurns) || maxTurns < 1)
    return error("Maximum tool rounds must be a whole number (1 or more).");
  run("configure", {
    model: $("model").value ? JSON.parse($("model").value) : undefined,
    maxTurns,
    tools: $("tools").checked,
    thinkingLevel: $("thinking").value,
    instructions: $("agentInstructions").value,
    cwd: $("agentCwd").value,
  });
};

$("compact").onclick = () => run("compact", $("note").value);
$("reset").onclick = () => {
  if (confirm("Reset the active context? History stays on disk."))
    run("reset", $("note").value);
};
$("inspect").onclick = () => {
  $("source").selectedIndex = 3;
  run("inspect");
};
$("latest").onclick = () => run("history");
$("older").onclick = () => {
  if (state().history?.next) run("history", state().history.next);
};
$("source").onchange = () => {
  render();
  if ($("source").value === "History") run("history");
};

for (const tab of $("tabs").children)
  tab.onclick = () => {
    for (const t of $("tabs").children) {
      t.classList.toggle("active", t === tab);
      $(t.dataset.tab).hidden = t !== tab;
    }
  };

window.addEventListener("resize", () => {
  if (viewMode === "graph") scheduleEdges();
});
$("graphStage").addEventListener("scroll", scheduleEdges);

renderCatalog();
$("tabs").firstElementChild.click();
setViewMode("graph");
render();
