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

const SDK_CATALOG = [
  {
    name: "registry",
    mode: "live",
    desc: "Extensions, prompt sections, tools, and custom tasks. Install/uninstall publishes immediately and wakes the scheduler.",
  },
  {
    name: "settings()",
    mode: "live",
    desc: "HarnessSettings getter read at each use: toolExecution, steeringMode, followUpMode, afterFailedRun, restartLimit, compaction, retry, progress, retention.",
  },
  {
    name: "models()",
    mode: "live",
    desc: "Provider & model registry getter called on each request (e.g., Offline faux, OpenAI).",
  },
  {
    name: "pi.agent",
    mode: "live",
    desc: "Per-conversation AgentState via configure(): model, thinkingLevel, extensions, tools, modelTools, instructions, cwd, maxTurns, compaction.",
  },
  {
    name: "env()",
    mode: "live",
    desc: "Per-conversation ExecutionEnv factory (filesystem/sandbox) resolved dynamically per use.",
  },
  {
    name: "storage",
    mode: "restart",
    desc: "Durable SQLite file (<name>.sqlite) or ephemeral MemoryStorage. Fixed at Harness.open().",
  },
  {
    name: "transport",
    mode: "restart",
    desc: "Local Electron Node host or remote SSH companion process (user@host).",
  },
  {
    name: "readOnly",
    mode: "restart",
    desc: "Opens storage as a live read-only observer without recovering or running tasks. Reopen to write.",
  },
  {
    name: "now / setTimer / onWake",
    mode: "restart",
    desc: "Clock and scheduler wakeup hooks (e.g., host timers or Durable Object alarms). Fixed at Harness.open().",
  },
  {
    name: "identity / telemetry / conversationCreated",
    mode: "restart",
    desc: "Provider attribution headers, content-free telemetry adapter, and conversation creation commit hook.",
  },
];

let profiles = await pi.send(0, "profiles"),
  index = 0,
  states = [],
  viewMode = "graph",
  selectedConv = "",
  selectedAgent = "",
  selectedSettings = "",
  selectedRegistry = "",
  selectedProfile = "";

const state = (i = index) => (states[i] ??= {});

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
  selectedSettings = "";
  selectedRegistry = "";
  selectedProfile = "";
  $("input").value = "";
  $("prompt").value = state().prompt || "";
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
    if (data.prompt !== undefined && s.lastPrompt !== data.prompt) {
      s.lastPrompt = data.prompt;
      $("prompt").value = data.prompt;
    }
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
      const statusText = st.pendingRestart
        ? (st.status || "Online") + " · Restart"
        : st.status || "Stopped";
      const b = button(active.name, () => selectInstance(i), i === index);
      const flags = [
        active.host || "Local",
        active.storage === "memory" ? "Mem" : "SQLite",
        active.readOnly ? "RO" : "",
        statusText,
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
        (c.owner ? "↳ Child " : "Conversation ") + c.id,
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
    ...SDK_CATALOG.map((item) => {
      const box = el("div", "", "catalog-item");
      const head = el("div", "", "catalog-head");
      const code = el("code", item.name);
      const pill = el(
        "span",
        item.mode === "live" ? "Live" : "Restart",
        "pill " + item.mode,
      );
      head.append(code, pill);
      box.append(head, el("small", item.desc));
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
    `${profiles.length} instance${profiles.length === 1 ? "" : "s"} · ${onlineCount} online`;

  const instCol = $("graphInstances");
  instCol.replaceChildren(el("div", "Instances", "graph-col-title"));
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
        st.status || "Stopped",
        "pill" + (online ? " online" : ""),
      ),
    );

    const meta = el("div", "", "node-meta");
    meta.append(
      el("span", active.host ? "SSH: " + active.host : "Local", "pill"),
      el("span", active.storage === "memory" ? "Memory" : "SQLite", "pill"),
      el("span", active.readOnly ? "Read-only" : "Read-write", "pill"),
    );
    if (st.pendingRestart) {
      meta.append(el("span", "Restart to apply", "pill warn"));
    }

    const convCount = st.conversations?.length || 0;
    const taskCount = Object.keys(st.graph?.tasks || {}).length;
    const stats = el("div", "", "node-stats");
    stats.append(
      el(
        "span",
        online
          ? `${convCount} conv${convCount === 1 ? "" : "s"} · ${taskCount} active task${taskCount === 1 ? "" : "s"}`
          : "Not running",
      ),
    );

    const actions = el("div", "", "node-actions");
    const powerBtn = button(
      online ? "Stop" : "Start",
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
    if (st.pendingRestart && online) {
      actions.append(
        button(
          "Restart",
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

  const detailCol = $("graphDetails");
  const curProfile = profiles[index];
  const s = state();
  const online = s.status === "Online";
  detailCol.replaceChildren(
    el("div", `${curProfile.name} · Conversations`, "graph-col-title"),
  );
  if (!online) {
    const empty = el("div", "", "node-card");
    empty.append(
      el("strong", "Instance stopped"),
      el(
        "small",
        "Start this instance to inspect its live conversations and tasks, or edit its Launch Settings in the Restart tab.",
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

function render() {
  sidebar();
  const profile = profiles[index];
  const s = state(),
    active = s.runningConfig || profile,
    online = s.status === "Online",
    busyPower = ["Starting", "Stopping"].includes(s.status),
    readOnly = Boolean(s.runtimeOptions?.readOnly),
    docs = s.view?.docs || {},
    live = docs["pi.live"] || {},
    agent = docs["pi.agent"] || {};

  $("title").textContent = active.name + (s.id ? " / #" + s.id : "");
  $("restartBadge").hidden = !s.pendingRestart;
  $("restartBtn").hidden = !s.pendingRestart || busyPower;
  $("pendingNotice").hidden = !s.pendingRestart;
  $("status").textContent = online
    ? (readOnly ? "Read-only" : live.run ? "Running" : "Idle") +
      " · " +
      (agent.model?.modelId || "no conversation") +
      " · " +
      (docs["pi.inbox"]?.items.length || 0) +
      " queued"
    : (s.status || "Stopped") +
      " · " +
      (active.host || "Local") +
      " · " +
      (active.storage === "memory" ? "Memory" : "SQLite");
  $("power").textContent = online ? "Stop instance" : "Start instance";
  $("power").disabled = busyPower;
  $("remove").hidden = online || busyPower || profiles.length <= 1;

  // Live-only panes are inert when offline; Restart tab stays editable even when stopped!
  for (const id of ["threads", "Tasks", "Inspect"]) $(id).inert = !online;
  $("Live").inert = !online || readOnly;
  $("new").inert = !online || readOnly;
  $("composer").inert = !online || readOnly || !s.id;

  const profileKey = [index, json(profile)].join(":");
  if (selectedProfile !== profileKey) {
    selectedProfile = profileKey;
    $("editName").value = profile.name;
    $("editHost").value = profile.host || "";
    $("editStorage").value = profile.storage || "sqlite";
    $("editReadOnly").checked = Boolean(profile.readOnly);
  }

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
      ...exts.flatMap((ext) => [
        el("span", "ext:" + ext.name, "pill live"),
        ...ext.sections.map((sec) => el("span", "sec:" + sec, "pill")),
        ...ext.tools.map((t) => el("span", "tool:" + t.name, "pill")),
      ]),
    );
    const avail = s.registry?.availableTools || [];
    $("toolToggles").replaceChildren(
      ...avail.map((t) => {
        const lbl = el("label", "", "tool-toggle");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = Boolean(t.enabled);
        cb.dataset.tool = t.name;
        const info = el("div", "");
        info.append(el("strong", t.name), el("small", t.description || ""));
        lbl.append(cb, info);
        return lbl;
      }),
    );
  }

  const settingsKey = [index, json(s.settings), online].join(":");
  if (selectedSettings !== settingsKey && s.settings) {
    selectedSettings = settingsKey;
    $("setToolExec").value = s.settings.toolExecution || "parallel";
    $("setSteer").value = s.settings.steeringMode || "one-at-a-time";
    $("setFollowUp").value = s.settings.followUpMode || "one-at-a-time";
    $("setAfterFail").value = s.settings.afterFailedRun || "keep";
    $("setRestartLimit").value = s.settings.restartLimit || 5;
    $("setCompact").checked = s.settings.compaction?.enabled !== false;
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
    $("model").replaceChildren(
      ...(s.models || []).map(
        (m) =>
          new Option(
            m.provider === "faux" ? "Offline · Echo" : m.modelId,
            json(m),
            false,
            m.provider === agent.model?.provider &&
              m.modelId === agent.model?.modelId,
          ),
      ),
    );
    $("thinking").value = agent.thinkingLevel || "";
    $("limit").value = agent.maxTurns || 6;
    $("tools").checked = !agent.tools;
    $("agentInstructions").value = agent.instructions || "";
    $("agentCwd").value = agent.cwd || "";
    $("auth").textContent = s.key
      ? "OpenAI key available on host"
      : "OpenAI requires OPENAI_API_KEY on host";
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
          ? "Start your playground"
          : readOnly
            ? "Read-only observer"
            : "Try a durable run",
      ),
      el(
        "p",
        !online
          ? "Start this instance to open its session and resume unfinished work."
          : readOnly
            ? "This instance is mounted read-only. You can inspect stored conversations and history without mutating state."
            : "Send a message or try a tool. Offline Echo uses scripted replies and real Durable tasks.",
      ),
    );
    if (online && !readOnly && agent.model?.provider === "faux")
      for (const cmd of ["/wait", "/delegate Hello"])
        box.append(button(cmd, () => run("send", cmd)));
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
$("remove").onclick = async () => {
  const target = index;
  const { name } = profiles[target];
  if (
    !confirm(
      `Remove "${name}" from the instance list? Database files on disk are not deleted.`,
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
    if (index > target) index--;
    else index = Math.min(index, profiles.length - 1);
    selectInstance(index);
  }
};

function openAddDialog() {
  $("dialogError").hidden = true;
  $("dialogError").textContent = "";
  document.querySelector("dialog").showModal();
}
$("add").onclick = openAddDialog;
$("graphAdd").onclick = openAddDialog;
$("cancel").onclick = () => document.querySelector("dialog").close();

document.querySelector("form").onsubmit = async (e) => {
  e.preventDefault();
  $("dialogError").hidden = true;
  try {
    const rows = await pi.send(index, "add", {
      name: $("name").value.trim(),
      host: $("host").value.trim(),
      storage: $("addStorage").value,
      readOnly: $("addReadOnly").checked,
    });
    document.querySelector("dialog").close();
    if (rows) {
      profiles = rows;
      e.target.reset();
      selectInstance(rows.length - 1);
    }
  } catch (err) {
    $("dialogError").textContent = err.message;
    $("dialogError").hidden = false;
  }
};

$("saveProfile").onclick = async () => {
  const target = index;
  $("editFeedback").hidden = true;
  const rows = await runFor(target, "edit", {
    name: $("editName").value.trim(),
    host: $("editHost").value.trim(),
    storage: $("editStorage").value,
    readOnly: $("editReadOnly").checked,
  });
  if (rows) {
    profiles = rows;
    selectedProfile = "";
    const running = states[target]?.status === "Online";
    $("editFeedback").textContent = running
      ? "Saved. Restart the instance to apply launch changes."
      : "Launch settings saved.";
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
  if (!$("model").value) return error("Choose a model first.");
  const maxTurns = Number($("limit").value);
  if (!Number.isInteger(maxTurns) || maxTurns < 1)
    return error("Maximum tool rounds must be a whole number (1 or more).");
  run("configure", {
    model: JSON.parse($("model").value),
    maxTurns,
    tools: $("tools").checked,
    thinkingLevel: $("thinking").value,
    instructions: $("agentInstructions").value,
    cwd: $("agentCwd").value,
  });
};

$("reload").onclick = () => {
  const checkedTools = [
    ...$("toolToggles").querySelectorAll("input[type=checkbox]:checked"),
  ].map((cb) => cb.dataset.tool);
  run("reload", { prompt: $("prompt").value, tools: checkedTools });
};

$("applySettings").onclick = () => {
  const restartLimit = Number($("setRestartLimit").value);
  if (!Number.isInteger(restartLimit) || restartLimit < 1)
    return error("Restart limit must be a whole number (1 or more).");
  run("settings", {
    toolExecution: $("setToolExec").value,
    steeringMode: $("setSteer").value,
    followUpMode: $("setFollowUp").value,
    afterFailedRun: $("setAfterFail").value,
    restartLimit,
    compaction: { enabled: $("setCompact").checked },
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
