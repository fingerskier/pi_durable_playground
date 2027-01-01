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

let profiles = [],
  globalProviders = [],
  providerCatalog = {
    builtinIds: ["faux"],
    oauthCapableIds: [],
    envHints: {},
    modelsByProvider: {},
  },
  editingProviderId = null,
  index = -1,
  initialized = false,
  states = [],
  viewMode = "graph",
  selectedModNode = "harness",
  selectedModKey = "",
  configSaveQueue = Promise.resolve(),
  selectedConv = "",
  selectedAgent = "",
  selectedRegistry = "",
  selectedProfile = "",
  inspectedDir = "",
  projectMeta = null,
  tailscaleState = { running: false, dnsName: null, routes: [] };

function modelsForProvider(providerId) {
  const custom =
    globalProviders.find((p) => p.id === providerId)?.models || [];
  const map = providerCatalog?.modelsByProvider;
  const builtin =
    map && Object.hasOwn(map, providerId) && Array.isArray(map[providerId])
      ? map[providerId]
      : [];
  const seen = new Set();
  const out = [];
  for (const id of custom) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: "custom", isCustom: true });
  }
  for (const m of builtin) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ id: m.id, name: m.name || m.id, isCustom: false });
  }
  return out;
}

function wireModelAutocomplete(input, getProviderId) {
  const wrap = input.parentElement;
  const menu = el("div", "", "autocomplete-menu");
  menu.hidden = true;
  wrap.append(menu);
  let items = [];
  let activeIdx = -1;

  function close() {
    menu.hidden = true;
    activeIdx = -1;
  }

  function applySelection(idx) {
    if (idx < 0 || idx >= items.length) return;
    input.value = items[idx].id;
    input.dispatchEvent(new Event("input"));
    close();
  }

  function update() {
    const query = input.value.trim().toLowerCase();
    const tokens = query ? query.split(/\s+/) : [];
    const all = modelsForProvider(getProviderId());
    items = all
      .filter((m) => {
        if (!tokens.length) return true;
        const hay = (m.id + " " + m.name).toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, 40);
    if (!items.length) return close();
    activeIdx = -1;
    menu.replaceChildren(
      ...items.map((m, idx) => {
        const row = el("div", "", "autocomplete-item");
        row.append(
          el("span", m.id),
          el("small", m.isCustom ? "custom" : m.name !== m.id ? m.name : ""),
        );
        row.onmousedown = (e) => {
          e.preventDefault();
          applySelection(idx);
        };
        return row;
      }),
    );
    menu.hidden = false;
  }

  function highlight(next) {
    if (!items.length) return;
    activeIdx = (next + items.length) % items.length;
    [...menu.children].forEach((c, idx) => {
      c.classList.toggle("active", idx === activeIdx);
      if (idx === activeIdx) c.scrollIntoView({ block: "nearest" });
    });
  }

  input.addEventListener("focus", update);
  input.addEventListener("input", update);
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (e) => {
    if (menu.hidden) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      highlight(activeIdx < 0 ? 0 : activeIdx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      highlight(activeIdx < 0 ? items.length - 1 : activeIdx - 1);
    } else if ((e.key === "Enter" || e.key === "Tab") && activeIdx >= 0) {
      e.preventDefault();
      applySelection(activeIdx);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  });
  return { refresh: () => !menu.hidden && update() };
}

function renderProvidersDialog() {
  const list = $("providersList");
  list.replaceChildren(
    ...globalProviders.map((p) => {
      const b = el(
        "button",
        "",
        "provider-row" + (editingProviderId === p.id ? " active" : ""),
      );
      b.type = "button";
      b.onclick = () => loadProviderForm(p);
      const count = modelsForProvider(p.id).length;
      b.append(
        el("strong", p.label),
        el(
          "small",
          [
            p.id,
            p.oauthSupported
              ? "OAuth"
              : p.envVar || (p.builtin ? "built-in" : "custom"),
            `${count} models`,
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      return b;
    }),
  );
}

function updateHostOAuthRow(providerId, oauthSupported) {
  const box = $("provHostOAuthRow");
  const profile = index >= 0 ? profiles[index] : null;
  const canLogin = Boolean(
    providerId &&
      oauthSupported &&
      profile &&
      (profile.projectDir || profile.dbPath),
  );
  box.hidden = !canLogin;
  if (!canLogin) return;
  const hostInfo = state().providerAuth?.[providerId];
  const signedIn = Boolean(hostInfo?.authenticated);
  const where = profile.host ? `${profile.name} (${profile.host})` : profile.name;
  $("provHostOAuthTitle").textContent = `OAuth on ${where}`;
  $("provHostOAuthPill").textContent = signedIn
    ? `${hostInfo.source} ✓`
    : state().status === "Online"
      ? "Not signed in"
      : "Host offline";
  $("provHostOAuthPill").className = "pill" + (signedIn ? " online" : "");
  $("provHostLoginBtn").textContent = signedIn
    ? `Re-login on ${profile.name}`
    : `Sign in on ${profile.name}`;
}

function loadProviderForm(p) {
  $("provError").hidden = true;
  $("provFeedback").hidden = true;
  if (!p) {
    editingProviderId = null;
    $("providerFormTitle").textContent = "Add provider";
    $("provBuiltinPick").value = "";
    $("provId").value = "";
    $("provId").readOnly = false;
    $("provLabel").value = "";
    $("provAuthMode").value = "api_key";
    $("provEnv").value = "";
    $("provBaseUrl").value = "";
    $("provModels").value = "";
    $("deleteProviderBtn").hidden = true;
    updateHostOAuthRow("", false);
  } else {
    editingProviderId = p.id;
    $("providerFormTitle").textContent = `Edit provider · ${p.id}`;
    $("provBuiltinPick").value = providerCatalog.builtinIds.includes(p.id)
      ? p.id
      : "";
    $("provId").value = p.id;
    $("provId").readOnly = true;
    $("provLabel").value = p.label;
    $("provAuthMode").value = p.authMode || "api_key";
    $("provEnv").value = p.envVar || "";
    $("provBaseUrl").value = p.baseUrl || "";
    $("provModels").value = (p.models || []).join("\n");
    $("deleteProviderBtn").hidden = p.id === "faux";
    updateHostOAuthRow(
      p.id,
      Boolean(
        p.oauthSupported ||
          providerCatalog?.oauthCapableIds?.includes(p.id),
      ),
    );
  }
  renderProvidersDialog();
}

function openProvidersDialog() {
  const profile = index >= 0 ? profiles[index] : null;
  $("providersDialogTitle").textContent = profile
    ? `Providers · ${profile.name}${profile.host ? " (" + profile.host + ")" : ""}`
    : "Provider Catalog";
  const pick = $("provBuiltinPick");
  pick.replaceChildren(
    new Option("— Custom or choose Pi AI built-in —", ""),
    ...(providerCatalog?.builtinIds || []).map((id) => {
      const count = (providerCatalog.modelsByProvider?.[id] || []).length;
      return new Option(`${id} (${count} models)`, id);
    }),
  );
  loadProviderForm(globalProviders[0] || null);
  $("providersDialog").showModal();
}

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
  selectedModNode = "harness";
  selectedModKey = "";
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
  $("modeModules").classList.toggle("active", mode === "modules");
  $("modeConv").classList.toggle("active", mode === "conversation");
  $("graphView").hidden = mode !== "graph";
  $("moduleView").hidden = mode !== "modules";
  $("convView").hidden = mode !== "conversation";
  if (mode === "graph") {
    renderGraph();
  } else if (mode === "modules") {
    renderModuleGraph();
  }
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
  if (i < 0) return;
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
  if (!initialized) return;
  if (i === index) {
    if (data.error !== undefined || activeResult) error(state().error);
    if (data.projectChangedAt) {
      inspectedDir = "";
    }
    render();
  } else {
    sidebar();
    if (viewMode === "graph") renderGraph();
  }
});

function sidebar() {
  const instBox = $("instances");
  if (!profiles.length) {
    instBox.replaceChildren(
      el("small", "No agents yet — scaffold or connect one below.", "pop-head"),
    );
  } else {
    instBox.replaceChildren(
      ...profiles.map((p, i) => {
        const st = states[i] || {};
        const active = st.runningConfig || p;
        const online = st.status === "Online";
        const warn = st.pendingRestart
          ? "Restart"
          : st.codeChanged
            ? "Code changed"
            : "";
        const dotCls =
          st.pendingRestart || st.codeChanged
            ? "warn"
            : online
              ? "online"
              : "idle";
        const b = document.createElement("button");
        b.type = "button";
        b.className = i === index ? "active" : "";
        b.onclick = () => {
          closeAgentPicker();
          selectInstance(i);
        };
        const left = el("span", "");
        left.append(
          el("strong", active.name),
          el(
            "small",
            [
              MODE_LABELS[active.mode] || active.mode,
              active.host || "Local",
              st.status || "Offline",
              warn,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        );
        b.append(left, el("span", "", "dot " + dotCls));
        return b;
      }),
    );
  }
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
    const midX = Math.round((x1 + x2) / 2);
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`);
    const cls = [
      "pcb-trace",
      node.classList.contains("active-conv") ? "" : "dim",
      node.classList.contains("child-conv") ? "broken" : "",
    ]
      .filter(Boolean)
      .join(" ");
    path.setAttribute("class", cls);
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
    const cardEp = resolveInstanceEndpoints(
      p,
      st,
      i === index ? projectMeta : null,
      tailscaleState,
    );
    if (cardEp.httpPort) {
      meta.append(
        el(
          "span",
          cardEp.liveHttp
            ? `● HTTP :${cardEp.httpPort}`
            : `○ HTTP :${cardEp.httpPort} (off)`,
          "pill" +
            (cardEp.liveHttp ? " live" : online ? " warn" : ""),
        ),
      );
    } else if (cardEp.socket || cardEp.tcp) {
      meta.append(
        el(
          "span",
          (cardEp.liveSocket ? "● " : "○ ") + (cardEp.tcp ? "TCP" : "SOCK"),
          "pill" + (cardEp.liveSocket ? " live" : ""),
        ),
      );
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
        button("Modules", (e) => {
          e.stopPropagation();
          selectInstance(i);
          setViewMode("modules");
        }),
      );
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

let modEdgeFrame = 0;
function scheduleModuleEdges() {
  cancelAnimationFrame(modEdgeFrame);
  modEdgeFrame = requestAnimationFrame(drawModuleEdges);
}

function drawModuleEdges() {
  const svg = $("moduleEdges");
  const stage = $("moduleStage");
  if (!svg || !stage || $("moduleView").hidden) return;
  svg.replaceChildren();
  const hub = stage.querySelector('[data-mod-id="harness"]');
  if (!hub) return;
  const stageRect = stage.getBoundingClientRect();
  const hubRect = hub.getBoundingClientRect();
  const hubLeftX = hubRect.left - stageRect.left + stage.scrollLeft;
  const hubRightX = hubRect.right - stageRect.left + stage.scrollLeft;
  const hubMidY =
    hubRect.top + hubRect.height / 2 - stageRect.top + stage.scrollTop;
  const ns = "http://www.w3.org/2000/svg";

  const drawTrace = (x1, y1, x2, y2, cls) => {
    const midX = Math.round((x1 + x2) / 2);
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`);
    path.setAttribute("class", "pcb-trace" + (cls ? " " + cls : ""));
    svg.append(path);
  };

  const usableSpan = Math.max(0, hubRect.height - 28);
  const attachOffset = (idx, total) => {
    if (total <= 1) return 0;
    const step = Math.min(18, usableSpan / (total - 1));
    return (idx - (total - 1) / 2) * step;
  };

  const infraNodes = [...$("modInfra").querySelectorAll(".node-card[data-mod-id]")];
  infraNodes.forEach((node, idx) => {
    const r = node.getBoundingClientRect();
    const x1 = r.right - stageRect.left + stage.scrollLeft;
    const y1 = r.top + r.height / 2 - stageRect.top + stage.scrollTop;
    const offset = attachOffset(idx, infraNodes.length);
    const selected = node.classList.contains("selected");
    const cls =
      node.dataset.modId === "models"
        ? "amber"
        : selected
          ? ""
          : "dim";
    drawTrace(x1, y1, hubLeftX, hubMidY + offset, cls);
  });

  const extNodes = [...$("modExts").querySelectorAll(".node-card[data-mod-id]")];
  extNodes.forEach((node, idx) => {
    const r = node.getBoundingClientRect();
    const x2 = r.left - stageRect.left + stage.scrollLeft;
    const y2 = r.top + r.height / 2 - stageRect.top + stage.scrollTop;
    const offset = attachOffset(idx, extNodes.length);
    const broken = node.classList.contains("disabled-mod");
    const selected = node.classList.contains("selected");
    const cls = broken ? "broken" : selected ? "" : "dim";
    drawTrace(hubRightX, hubMidY + offset, x2, y2, cls);
  });
}

function saveConfigPatch(patchFn, feedbackMsg) {
  const target = index;
  if (target < 0) return Promise.resolve();
  configSaveQueue = configSaveQueue.then(async () => {
    const base = structuredClone(
      projectMeta?.agentConfig || {
        storage: { kind: "sqlite", path: "./data/state.sqlite" },
        transport: {
          mode: "socket",
          socketPath: "./data/playground.sock",
          host: "127.0.0.1",
          port: 4123,
        },
        models: {
          default: { provider: "faux", modelId: "faux-1" },
          providers: ["faux", "openai"],
        },
        settings: {
          toolExecution: "parallel",
          steeringMode: "one-at-a-time",
          followUpMode: "one-at-a-time",
          afterFailedRun: "keep",
          restartLimit: 5,
          compaction: { enabled: true },
        },
        prompt: "You are a concise, helpful Pi.Durable agent.",
        extensions: { disabled: [] },
      },
    );
    patchFn(base);
    const res = await runFor(target, "save-agent-config", base);
    if (res?.project && profiles[index]?.projectDir === res.project.dir) {
      projectMeta = res.project;
      inspectedDir = res.project.dir;
      selectedModKey = "";
      renderModuleGraph();
      renderEndpoints();
      renderHudTransports();
      if (feedbackMsg) {
        const note = $("modSaveNote");
        if (note) {
          note.textContent = feedbackMsg;
          note.hidden = false;
        }
      }
    }
  });
  return configSaveQueue;
}

function renderModuleGraph(force = false) {
  const profile = profiles[index];
  const modKey = [
    index,
    selectedModNode,
    profile?.host || "",
    profile?.projectDir || "",
    projectMeta?.dir || "",
    projectMeta?.hasAgentConfig || false,
    projectMeta?.usesAgentConfig || false,
    projectMeta?.agentConfigError || "",
    json(globalProviders),
    json(state().providerAuth),
    json(projectMeta?.agentConfig),
    json(projectMeta?.modules),
  ].join(":");
  if (!force && selectedModKey === modKey) {
    scheduleModuleEdges();
    return;
  }
  selectedModKey = modKey;

  const infraCol = $("modInfra");
  const hubCol = $("modHub");
  const extsCol = $("modExts");
  const inspector = $("moduleInspector");

  if (!profile) {
    $("moduleSummary").textContent = "Select an instance to view its module graph";
    infraCol.replaceChildren();
    hubCol.replaceChildren();
    extsCol.replaceChildren();
    inspector.replaceChildren(
      el("small", "Add or scaffold an external Pi.Durable project first."),
    );
    return;
  }

  if (profile.host) {
    $("moduleSummary").textContent = `${profile.name} · Remote SSH (${profile.host})`;
    infraCol.replaceChildren();
    hubCol.replaceChildren(
      (() => {
        const c = el("div", "", "node-card");
        c.append(
          el("strong", "Remote SSH project"),
          el(
            "small",
            "Local filesystem module scanning is disabled for remote hosts. Use Pi CLI over SSH to inspect and edit modules.",
          ),
        );
        const actions = el("div", "", "node-actions");
        actions.append(
          button("Open in Pi CLI (SSH)", () => run("open-terminal", {}), false, "accent"),
        );
        c.append(actions);
        return c;
      })(),
    );
    extsCol.replaceChildren();
    inspector.replaceChildren(
      el("small", `${profile.host}:${profile.projectDir || profile.endpoint}`),
    );
    scheduleModuleEdges();
    return;
  }

  if (!profile.projectDir) {
    $("moduleSummary").textContent = `${profile.name} · No project directory configured`;
    infraCol.replaceChildren();
    hubCol.replaceChildren(
      (() => {
        const c = el("div", "", "node-card");
        c.append(
          el("strong", "No local project directory"),
          el(
            "small",
            "Set a Project Directory in the Instance tab to inspect modules and agent.config.json.",
          ),
        );
        return c;
      })(),
    );
    extsCol.replaceChildren();
    inspector.replaceChildren(el("small", "Configure a local project directory first."));
    scheduleModuleEdges();
    return;
  }

  if (!projectMeta || projectMeta.dir !== profile.projectDir) {
    $("moduleSummary").textContent = `${profile.name} · Scanning ${profile.projectDir}…`;
    infraCol.replaceChildren();
    hubCol.replaceChildren();
    extsCol.replaceChildren();
    inspector.replaceChildren(el("small", "Scanning project directory…"));
    return;
  }

  const cfg = projectMeta.agentConfig;
  const modules = projectMeta.modules || [];
  $("moduleSummary").textContent =
    `${profile.name} · ${projectMeta.dir} · ${modules.length} extension module${modules.length === 1 ? "" : "s"}${projectMeta.hasAgentConfig ? " · agent.config.json" : " · no agent.config.json"}`;

  const makeCard = (id, title, pillText, pillCls, lines, extraCls = "") => {
    const card = el(
      "div",
      "",
      ["node-card", selectedModNode === id ? "selected" : "", extraCls]
        .filter(Boolean)
        .join(" "),
    );
    card.dataset.modId = id;
    card.onclick = () => {
      selectedModNode = id;
      renderModuleGraph();
    };
    const head = el("div", "", "node-head");
    head.append(el("strong", title), el("span", pillText, "pill " + pillCls));
    card.append(head);
    for (const line of lines) card.append(el("small", line));
    return card;
  };

  infraCol.replaceChildren(
    el("div", "Infrastructure · Restart", "graph-col-title"),
    makeCard(
      "storage",
      "Storage",
      cfg?.storage?.kind === "memory" ? "Memory" : "SQLite",
      "restart",
      [cfg?.storage?.path || "./data/state.sqlite"],
    ),
    makeCard(
      "transport",
      "Transport",
      [
        (cfg?.transport?.mode || "socket").toUpperCase(),
        cfg?.transport?.httpPort ? `HTTP :${cfg.transport.httpPort}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      "restart",
      [
        cfg?.transport?.mode === "tcp"
          ? `${cfg.transport.host}:${cfg.transport.port}`
          : cfg?.transport?.mode === "stdio"
            ? "Managed stdin/stdout"
            : cfg?.transport?.socketPath || "./data/playground.sock",
        cfg?.transport?.httpPort
          ? `Mobile HTTP/SSE: http://${cfg.transport.httpHost || "127.0.0.1"}:${cfg.transport.httpPort}`
          : "Mobile HTTP/SSE: disabled (set httpPort to expose)",
      ],
    ),
    makeCard(
      "models",
      "Models & Providers",
      (cfg?.models?.providers || ["faux"]).join(", "),
      "live",
      [
        "Default: " +
          (cfg?.models?.default
            ? `${cfg.models.default.provider}/${cfg.models.default.modelId}`
            : "faux/faux-1"),
      ],
    ),
  );

  const hubCard = makeCard(
    "harness",
    "Pi.Durable Harness",
    cfg ? "Configured" : "Custom",
    "live",
    [
      `Tools: ${cfg?.settings?.toolExecution || "parallel"} · After fail: ${cfg?.settings?.afterFailedRun || "keep"}`,
      `Restart limit: ${cfg?.settings?.restartLimit ?? 5} · Compaction: ${cfg?.settings?.compaction?.enabled === false ? "off" : "on"}`,
    ],
  );
  const entryFile = projectMeta.entrypoint || "index.js";
  const hubActions = el("div", "", "node-actions");
  hubActions.append(
    button(`Edit ${entryFile} in Pi CLI`, (e) => {
      e.stopPropagation();
      run("open-terminal", {
        prompt: `Inspect ${entryFile} in this Pi.Durable project and help me customize its Harness wiring.`,
      });
    }),
  );
  hubCard.append(hubActions);
  hubCol.replaceChildren(
    el("div", "Core Hub", "graph-col-title"),
    hubCard,
  );

  extsCol.replaceChildren(el("div", "Extensions · extensions/", "graph-col-title"));
  for (const mod of modules) {
    const id = "ext:" + mod.file;
    const pillLabel = !mod.autoLoaded
      ? "Source only"
      : mod.enabled
        ? "Enabled"
        : "Disabled";
    const pillClass = !mod.autoLoaded
      ? "code"
      : mod.enabled
        ? "live"
        : "restart";
    const card = makeCard(
      id,
      mod.file,
      pillLabel,
      pillClass,
      [
        mod.extensionName ? `ext: ${mod.extensionName}` : "Extension module",
        mod.tools.length ? `tools: ${mod.tools.join(", ")}` : "no tools detected",
      ],
      mod.enabled ? "" : "disabled-mod",
    );
    const actions = el("div", "", "node-actions");
    if (projectMeta.hasAgentConfig && projectMeta.agentConfig && mod.autoLoaded) {
      const wrap = el("div", "", "breaker-wrap" + (mod.enabled ? "" : " off"));
      const lbl = el("span", mod.enabled ? "CLOSED (ON)" : "OPEN (OFF)");
      const brk = document.createElement("button");
      brk.type = "button";
      brk.className = "breaker" + (mod.enabled ? "" : " off");
      brk.title = mod.enabled
        ? `Disable ${mod.file} (open circuit)`
        : `Enable ${mod.file} (close circuit)`;
      brk.onclick = (e) => {
        e.stopPropagation();
        saveConfigPatch((c) => {
          const set = new Set(c.extensions?.disabled || []);
          if (mod.enabled) set.add(mod.file);
          else set.delete(mod.file);
          c.extensions = { disabled: [...set] };
        }, `${mod.file} ${mod.enabled ? "disabled" : "enabled"} in agent.config.json.`);
      };
      wrap.append(lbl, brk);
      actions.append(wrap);
    }
    actions.append(
      button("Edit in Pi CLI", (e) => {
        e.stopPropagation();
        run("open-terminal", {
          prompt: `Open and edit ${mod.relPath} in this Pi.Durable project. Keep all tools replay-safe.`,
        });
      }),
    );
    card.append(actions);
    extsCol.append(card);
  }
  const addExtCard = el("div", "", "node-card dashed");
  addExtCard.onclick = () =>
    run("open-terminal", {
      prompt:
        "Create a new Pi.Durable extension module in extensions/ using defineExtension() and defineTool(), exporting it as default so index.js auto-loads it.",
    });
  addExtCard.append(
    el("strong", "＋ New extension module"),
    el("small", "Launch Pi CLI to author a new file in extensions/"),
  );
  extsCol.append(addExtCard);

  renderModuleInspector(cfg, modules);
  scheduleModuleEdges();
}

function renderModuleInspector(cfg, modules) {
  const inspector = $("moduleInspector");
  inspector.replaceChildren();

  if (projectMeta.agentConfigError) {
    const head = el("div", "", "mod-prop-head");
    head.append(
      el("strong", "Invalid agent.config.json"),
      button(
        "Fix in Pi CLI",
        () =>
          run("open-terminal", {
            prompt: `Fix the JSON syntax error in agent.config.json (${projectMeta.agentConfigError}).`,
          }),
        false,
        "accent",
      ),
    );
    inspector.append(
      head,
      el("small", projectMeta.agentConfigError, "err-text"),
      el(
        "small",
        "Visual editing is paused to prevent overwriting your existing file.",
      ),
    );
    return;
  }

  if (!projectMeta.hasAgentConfig) {
    const head = el("div", "", "mod-prop-head");
    const btns = el("div", "", "row");
    btns.append(
      button("Initialize agent.config.json", () =>
        saveConfigPatch(() => {}, "Created agent.config.json."),
      ),
      button(
        "Wire in Pi CLI",
        () =>
          run("open-terminal", {
            prompt:
              "Update index.js in this Pi.Durable project to read agent.config.json and auto-load enabled modules from extensions/*.js.",
          }),
        false,
        "accent",
      ),
    );
    head.append(el("strong", "No agent.config.json in this project"), btns);
    inspector.append(
      head,
      el(
        "small",
        "Initialize agent.config.json to store declarative settings. If this is an existing custom project, use Wire in Pi CLI so index.js reads agent.config.json at startup.",
      ),
    );
    return;
  }

  if (!projectMeta.usesAgentConfig) {
    const entryFile = projectMeta.entrypoint || "index.js";
    const banner = el("div", "", "section-banner restart-banner with-action");
    banner.append(
      el(
        "span",
        `Note: ${entryFile} does not appear to read agent.config.json yet.`,
      ),
      button(
        `Wire ${entryFile} in Pi CLI`,
        () =>
          run("open-terminal", {
            prompt: `Update ${entryFile} in this Pi.Durable project to read agent.config.json (storage, transport, models, settings, prompt, and extensions.disabled) and auto-load enabled extension modules.`,
          }),
        false,
        "warn-btn",
      ),
    );
    inspector.append(banner);
  }

  const note = el("small", "", "ok-text");
  note.id = "modSaveNote";
  note.hidden = true;

  if (selectedModNode === "storage") {
    const head = el("div", "", "mod-prop-head");
    head.append(
      el("strong", "Storage · agent.config.json (restart required)"),
      button(
        "Save storage",
        () =>
          saveConfigPatch((c) => {
            c.storage = {
              kind: $("modStorageKind").value,
              path: $("modStoragePath").value.trim() || "./data/state.sqlite",
            };
          }, "Saved storage settings to agent.config.json."),
        false,
        "accent",
      ),
    );
    const grid = el("div", "", "mod-prop-grid");
    const kindLbl = el("label", "Backend");
    const kindSel = el("select", "");
    kindSel.id = "modStorageKind";
    kindSel.append(
      new Option("SQLite (durable)", "sqlite", false, cfg.storage.kind === "sqlite"),
      new Option("Memory (ephemeral)", "memory", false, cfg.storage.kind === "memory"),
    );
    kindLbl.append(kindSel);

    const pathLbl = el("label", "SQLite path (relative to project)");
    const pathInp = el("input", "");
    pathInp.id = "modStoragePath";
    pathInp.value = cfg.storage.path;
    pathLbl.append(pathInp);

    grid.append(kindLbl, pathLbl);
    inspector.append(head, grid, note);
    return;
  }

  if (selectedModNode === "transport") {
    const head = el("div", "", "mod-prop-head");
    head.append(
      el("strong", "Transport · agent.config.json (restart required)"),
      button(
        "Save transport",
        () => {
          const rawHttpPort = $("modTransHttpPort").value.trim();
          let parsedHttpPort;
          if (rawHttpPort) {
            parsedHttpPort = Number(rawHttpPort);
            if (
              !Number.isInteger(parsedHttpPort) ||
              parsedHttpPort < 1 ||
              parsedHttpPort > 65535
            ) {
              note.className = "err-text";
              note.textContent =
                "Mobile HTTP/SSE port must be a whole number between 1 and 65535 (or leave blank to disable).";
              note.hidden = false;
              return;
            }
          }
          const rawHttpHost = $("modTransHttpHost").value.trim();
          if (
            rawHttpHost &&
            !["127.0.0.1", "::1", "localhost"].includes(rawHttpHost)
          ) {
            note.className = "err-text";
            note.textContent =
              "Mobile HTTP host must be loopback (127.0.0.1, ::1, or localhost); expose remotely via Tailscale Serve.";
            note.hidden = false;
            return;
          }
          note.className = "ok-text";
          saveConfigPatch((c) => {
            c.transport = {
              mode: $("modTransMode").value,
              socketPath:
                $("modTransSocket").value.trim() || "./data/playground.sock",
              host: $("modTransHost").value.trim() || "127.0.0.1",
              port: Number($("modTransPort").value) || 4123,
              ...(parsedHttpPort !== undefined
                ? { httpPort: parsedHttpPort }
                : {}),
              ...(rawHttpHost ? { httpHost: rawHttpHost } : {}),
            };
          }, "Saved transport settings to agent.config.json.");
        },
        false,
        "accent",
      ),
    );
    const grid = el("div", "", "mod-prop-grid");

    const modeLbl = el("label", "Default daemon mode");
    const modeSel = el("select", "");
    modeSel.id = "modTransMode";
    modeSel.append(
      new Option("Unix socket", "socket", false, cfg.transport.mode === "socket"),
      new Option("TCP (127.0.0.1 / Tailscale)", "tcp", false, cfg.transport.mode === "tcp"),
      new Option("Managed stdio", "stdio", false, cfg.transport.mode === "stdio"),
    );
    modeLbl.append(modeSel);

    const sockLbl = el("label", "Socket path");
    const sockInp = el("input", "");
    sockInp.id = "modTransSocket";
    sockInp.value = cfg.transport.socketPath;
    sockLbl.append(sockInp);

    const hostLbl = el("label", "TCP host");
    const hostInp = el("input", "");
    hostInp.id = "modTransHost";
    hostInp.value = cfg.transport.host;
    hostLbl.append(hostInp);

    const portLbl = el("label", "TCP port");
    const portInp = el("input", "");
    portInp.type = "number";
    portInp.min = "1";
    portInp.max = "65535";
    portInp.id = "modTransPort";
    portInp.value = String(cfg.transport.port);
    portLbl.append(portInp);

    const httpPortLbl = el("label", "Mobile HTTP/SSE port (optional)");
    const httpPortInp = el("input", "");
    httpPortInp.type = "number";
    httpPortInp.min = "1";
    httpPortInp.max = "65535";
    httpPortInp.placeholder = "e.g. 4180";
    httpPortInp.id = "modTransHttpPort";
    httpPortInp.value = cfg.transport.httpPort
      ? String(cfg.transport.httpPort)
      : "";
    httpPortLbl.append(httpPortInp);

    const httpHostLbl = el("label", "Mobile HTTP host");
    const httpHostInp = el("input", "");
    httpHostInp.placeholder = "127.0.0.1";
    httpHostInp.id = "modTransHttpHost";
    httpHostInp.value = cfg.transport.httpHost || "";
    httpHostLbl.append(httpHostInp);

    grid.append(modeLbl, sockLbl, hostLbl, portLbl, httpPortLbl, httpHostLbl);
    inspector.append(head, grid, note);
    return;
  }

  if (selectedModNode === "models") {
    const known = [...globalProviders];
    for (const id of cfg.models.providers || []) {
      if (!known.some((p) => p.id === id)) {
        known.push({ id, label: id, envVar: "", builtin: false, models: [] });
      }
    }
    if (
      cfg.models.default?.provider &&
      !known.some((p) => p.id === cfg.models.default.provider)
    ) {
      known.push({
        id: cfg.models.default.provider,
        label: cfg.models.default.provider,
        envVar: "",
        builtin: false,
        models: [],
      });
    }

    const draftDefaultsByProvider = {
      ...(cfg.models.defaultsByProvider || {}),
    };
    if (cfg.models.default?.provider && cfg.models.default?.modelId) {
      draftDefaultsByProvider[cfg.models.default.provider] =
        cfg.models.default.modelId;
    }

    const head = el("div", "", "mod-prop-head");
    const headBtns = el("div", "", "row");
    headBtns.append(
      button("⚙ Manage providers…", openProvidersDialog),
      button(
        "Save models",
        () => {
          const checked = [
            ...inspector.querySelectorAll("input[data-provider-id]:checked"),
          ].map((cb) => cb.dataset.providerId);
          const defProv = $("modDefProvider").value;
          const defModel = $("modDefModelId").value.trim() || "faux-1";
          const authFile =
            $("modAuthFile")?.value.trim() || "./data/auth.json";
          if (defProv && !checked.includes(defProv)) checked.push(defProv);
          if (!checked.length) checked.push("faux");
          const finalProv = defProv || checked[0];
          const byProv = {
            ...draftDefaultsByProvider,
            [finalProv]: defModel,
          };
          saveConfigPatch(
            (c) => {
              c.models = {
                providers: checked,
                default: { provider: finalProv, modelId: defModel },
                defaultsByProvider: byProv,
                authFile,
              };
            },
            `Saved default ${finalProv}/${defModel} and ${Object.keys(byProv).length} per-provider model default(s) to agent.config.json.`,
          );
        },
        false,
        "accent",
      ),
    );
    head.append(el("strong", "Models & Providers · agent.config.json"), headBtns);

    const checks = el("div", "", "provider-checks");
    for (const p of known) {
      const chip = el("div", "", "provider-chip");
      const lbl = el("label", "", "inline-check");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.providerId = p.id;
      cb.checked = cfg.models.providers.includes(p.id);
      const hostInfo = state().providerAuth?.[p.id];
      const tag = hostInfo?.authenticated
        ? `${hostInfo.source} ✓`
        : p.oauthSupported
          ? "OAuth"
          : p.builtin
            ? p.envVar || ""
            : "custom";
      const txt = tag ? `${p.label} (${tag})` : p.label;
      lbl.append(cb, document.createTextNode(txt));
      chip.append(lbl);
      if (
        p.oauthSupported ||
        providerCatalog?.oauthCapableIds?.includes(p.id)
      ) {
        chip.append(
          button(hostInfo?.authenticated ? "Re-login" : "Sign in", () =>
            run("login-on-host", { providerId: p.id }),
          ),
        );
      }
      checks.append(chip);
    }

    const customNote = known.some(
      (p) => !p.builtin && cfg.models.providers.includes(p.id),
    )
      ? el(
          "small",
          "Note: custom providers require wiring their client/baseUrl in your project's entrypoint (use Edit in Pi CLI).",
        )
      : null;

    const grid = el("div", "", "mod-prop-grid");
    const defPLbl = el("label", "Default provider");
    const defPSel = el("select", "");
    defPSel.id = "modDefProvider";
    for (const p of known) {
      defPSel.append(
        new Option(
          `${p.label} (${p.id})`,
          p.id,
          false,
          cfg.models.default.provider === p.id,
        ),
      );
    }
    defPLbl.append(defPSel);

    const defMLbl = el("label", "Default model ID (type to autocomplete)");
    const acWrap = el("div", "", "autocomplete-wrap");
    const defMInp = el("input", "");
    defMInp.id = "modDefModelId";
    defMInp.autocomplete = "off";
    defMInp.placeholder = "Start typing a model ID…";
    defMInp.value = cfg.models.default.modelId;
    acWrap.append(defMInp);
    defMLbl.append(acWrap);

    const ac = wireModelAutocomplete(defMInp, () => defPSel.value);
    let currentDefProv = defPSel.value;
    const stashCurrentModel = () => {
      const val = defMInp.value.trim();
      if (currentDefProv && val) draftDefaultsByProvider[currentDefProv] = val;
    };
    defMInp.addEventListener("input", stashCurrentModel);
    defMInp.addEventListener("blur", stashCurrentModel);
    defPSel.onchange = () => {
      stashCurrentModel();
      const pid = defPSel.value;
      currentDefProv = pid;
      const savedForProv =
        draftDefaultsByProvider[pid] ||
        (cfg.models.default?.provider === pid ? cfg.models.default.modelId : "");
      if (savedForProv) {
        defMInp.value = savedForProv;
      } else {
        const list = modelsForProvider(pid);
        if (list.length && !list.some((m) => m.id === defMInp.value.trim())) {
          defMInp.value = list[0].id;
        }
      }
      stashCurrentModel();
      ac.refresh();
    };

    const authLbl = el("label", "Host OAuth credentials file (models.authFile)");
    const authRow = el("div", "", "path-row");
    const authInp = el("input", "");
    authInp.id = "modAuthFile";
    authInp.value = cfg.models.authFile || "./data/auth.json";
    authInp.placeholder = "./data/auth.json or ~/.pi/agent/auth.json";
    authRow.append(
      authInp,
      button("Use Pi CLI auth", () => {
        authInp.value = "~/.pi/agent/auth.json";
      }),
      button("Sign in on host", () => {
        const provId = $("modDefProvider")?.value;
        if (provId) run("login-on-host", { providerId: provId });
      }),
    );
    authLbl.append(authRow);

    grid.append(defPLbl, defMLbl);
    if (customNote)
      inspector.append(head, note, checks, grid, authLbl, customNote);
    else inspector.append(head, note, checks, grid, authLbl);
    return;
  }

  if (selectedModNode.startsWith("ext:")) {
    const file = selectedModNode.slice(4);
    const mod = modules.find((m) => m.file === file);
    if (!mod) {
      selectedModNode = "harness";
      return renderModuleInspector(cfg, modules);
    }
    const head = el("div", "", "mod-prop-head");
    const btns = el("div", "", "row");
    if (mod.autoLoaded) {
      btns.append(
        button(mod.enabled ? "Disable module" : "Enable module", () =>
          saveConfigPatch((c) => {
            const set = new Set(c.extensions?.disabled || []);
            if (mod.enabled) set.add(mod.file);
            else set.delete(mod.file);
            c.extensions = { disabled: [...set] };
          }, `${mod.file} ${mod.enabled ? "disabled" : "enabled"}.`),
        ),
      );
    }
    btns.append(
      button(
        "Edit code in Pi CLI",
        () =>
          run("open-terminal", {
            prompt: `Edit ${mod.relPath} in this Pi.Durable project. Keep tools replay-safe and compatible with existing checkpoints.`,
          }),
        false,
        "accent",
      ),
    );
    head.append(
      el(
        "strong",
        `${mod.relPath} · ${!mod.autoLoaded ? "Source only" : mod.enabled ? "Enabled" : "Disabled"}`,
      ),
      btns,
    );
    const chips = el("div", "", "chip-list");
    if (mod.extensionName) chips.append(el("span", "ext:" + mod.extensionName, "pill live"));
    for (const t of mod.tools) chips.append(el("span", "tool:" + t, "pill"));
    for (const sec of mod.sections) chips.append(el("span", "section:" + sec, "pill"));
    for (const tk of mod.tasks) chips.append(el("span", "task:" + tk, "pill"));
    if (mod.hasHooks) chips.append(el("span", "hooks", "pill code"));
    inspector.append(
      head,
      chips,
      el(
        "small",
        mod.autoLoaded
          ? "Auto-loaded by index.js from ./extensions/. Toggle enabled state in agent.config.json or defer code edits to Pi CLI."
          : "Source module (not auto-loaded by default Node ESM loader unless compiled or loaded via tsx/Node strip-types).",
      ),
      note,
    );
    return;
  }

  // Default: Harness hub properties (prompt + HarnessSettings)
  const head = el("div", "", "mod-prop-head");
  head.append(
    el("strong", "Harness Settings & Preamble · agent.config.json"),
    button(
      "Save harness config",
      () =>
        saveConfigPatch((c) => {
          c.prompt = $("modPrompt").value;
          c.settings = {
            toolExecution: $("modToolExec").value,
            steeringMode: $("modSteer").value,
            followUpMode: $("modFollow").value,
            afterFailedRun: $("modAfterFail").value,
            restartLimit: Number($("modRestartLimit").value) || 5,
            compaction: { enabled: $("modCompact").checked },
          };
        }, "Saved harness settings & preamble to agent.config.json."),
      false,
      "accent",
    ),
  );
  const grid = el("div", "", "mod-prop-grid");

  const mkSel = (id, label, opts, val) => {
    const l = el("label", label);
    const s = el("select", "");
    s.id = id;
    for (const [t, v] of opts) s.append(new Option(t, v, false, v === val));
    l.append(s);
    return l;
  };
  grid.append(
    mkSel("modToolExec", "Tool execution", [["Parallel", "parallel"], ["Sequential", "sequential"]], cfg.settings.toolExecution),
    mkSel("modSteer", "Steering queue", [["One at a time", "one-at-a-time"], ["All", "all"]], cfg.settings.steeringMode),
    mkSel("modFollow", "Follow-up queue", [["One at a time", "one-at-a-time"], ["All", "all"]], cfg.settings.followUpMode),
    mkSel("modAfterFail", "After failed run", [["Keep", "keep"], ["Continue", "continue"], ["Withdraw", "withdraw"]], cfg.settings.afterFailedRun),
  );
  const limLbl = el("label", "Restart limit");
  const limInp = el("input", "");
  limInp.type = "number";
  limInp.min = "1";
  limInp.id = "modRestartLimit";
  limInp.value = String(cfg.settings.restartLimit);
  limLbl.append(limInp);

  const compLbl = el("label", "", "inline-check");
  const compCb = document.createElement("input");
  compCb.type = "checkbox";
  compCb.id = "modCompact";
  compCb.checked = cfg.settings.compaction?.enabled !== false;
  compLbl.append(compCb, document.createTextNode("Auto-compaction enabled"));
  grid.append(limLbl, compLbl);

  const pLbl = el("label", "System preamble (all conversations)");
  const pArea = el("textarea", "");
  pArea.id = "modPrompt";
  pArea.style.minHeight = "56px";
  pArea.value = cfg.prompt || "";
  pLbl.append(pArea);

  inspector.append(head, grid, pLbl, note);
}

function copyWithFeedback(text, btn) {
  if (!text) return;
  navigator.clipboard?.writeText(text).then(
    () => {
      if (!btn) return;
      const prev = btn.textContent;
      btn.textContent = "Copied ✓";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    },
    () => error("Clipboard write failed."),
  );
}

function parseValidPort(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function formatHostForUrl(host) {
  const h = String(host || "127.0.0.1").trim() || "127.0.0.1";
  return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
}

function resolveInstanceEndpoints(profile, st, meta, ts) {
  const active = st?.runningConfig || profile || {};
  const isOnline = st?.status === "Online";
  const liveEp = isOnline ? st?.runtimeOptions?.endpoints || {} : {};
  const cfgTrans = meta?.agentConfig?.transport || null;

  let socket = liveEp.socket || "";
  let tcp = liveEp.tcp || "";
  const liveSocket = Boolean(liveEp.socket || liveEp.tcp);

  if (!socket && !tcp) {
    if (active.mode === "daemon" && active.endpoint) {
      if (active.endpoint.includes(":") && !active.endpoint.startsWith("/")) {
        tcp = active.endpoint;
      } else {
        socket = active.endpoint;
      }
    } else if (cfgTrans?.mode === "socket" && cfgTrans.socketPath) {
      socket = cfgTrans.socketPath;
    } else if (cfgTrans?.mode === "tcp") {
      tcp = `${formatHostForUrl(cfgTrans.host)}:${parseValidPort(cfgTrans.port) || 4123}`;
    }
  }

  const liveHttpPort = parseValidPort(liveEp.httpPort);
  const cfgHttpPort = parseValidPort(cfgTrans?.httpPort);
  const httpPort = liveHttpPort || cfgHttpPort;
  const liveHttp =
    typeof liveEp.http === "string" && liveHttpPort ? liveEp.http : "";
  const httpHostRaw = (cfgTrans?.httpHost || "127.0.0.1").trim() || "127.0.0.1";
  const http =
    liveHttp ||
    (httpPort ? `http://${formatHostForUrl(httpHostRaw)}:${httpPort}` : "");

  const primaryKind =
    active.mode === "observe"
      ? "OBSERVE"
      : active.mode === "daemon"
        ? tcp
          ? "TCP"
          : "SOCKET"
        : "STDIO";

  const isLocal = !active.host;
  const routes = ts?.running && Array.isArray(ts.routes) ? ts.routes : [];
  const matchedRoute =
    isLocal && httpPort
      ? routes.find((r) => r.localPort === httpPort) || null
      : null;
  const tailscaleUrl = matchedRoute?.httpsUrl || "";
  const mobileRoute =
    routes.find((r) => r.localPort === 7743 && r.httpsPort === 7743) || null;
  const mobileDeepLink =
    mobileRoute?.httpsUrl && tailscaleUrl
      ? `${mobileRoute.httpsUrl}/?add=${encodeURIComponent(tailscaleUrl)}&name=${encodeURIComponent(active.name || "Pi Agent")}`
      : "";

  return {
    primaryKind,
    primaryOnline: isOnline,
    socket,
    tcp,
    liveSocket,
    http,
    liveHttp: Boolean(liveHttp),
    httpPort,
    authRequired: Boolean(liveEp.authRequired),
    tailscaleUrl,
    mobilePwaUrl: mobileRoute?.httpsUrl || "",
    mobileDeepLink,
    isLocal,
  };
}

function renderHudTransports() {
  const box = $("hudTransports");
  if (!box) return;
  const profile = profiles[index];
  if (!profile) {
    box.replaceChildren();
    return;
  }
  const ep = resolveInstanceEndpoints(
    profile,
    state(),
    projectMeta,
    tailscaleState,
  );
  const pills = [
    el(
      "span",
      `${ep.primaryOnline ? "●" : "○"} ${ep.primaryKind}`,
      "pill" + (ep.primaryOnline ? " live" : ""),
    ),
  ];
  if (ep.httpPort) {
    pills.push(
      el(
        "span",
        ep.liveHttp
          ? `● HTTP :${ep.httpPort}`
          : `○ HTTP :${ep.httpPort} (off)`,
        "pill" + (ep.liveHttp ? " live" : ep.primaryOnline ? " warn" : ""),
      ),
    );
  }
  box.replaceChildren(...pills);
}

function renderEndpoints() {
  const box = $("endpointsPanel");
  const note = $("tailscaleNote");
  const profile = profiles[index];
  if (!box) return;
  if (!profile) {
    note.textContent = "Select an instance to inspect its endpoints";
    box.replaceChildren();
    return;
  }
  const ep = resolveInstanceEndpoints(
    profile,
    state(),
    projectMeta,
    tailscaleState,
  );
  note.textContent = tailscaleState.running
    ? `Tailscale: ${tailscaleState.dnsName}`
    : "Tailscale not detected locally";

  const rows = [];
  const addRow = (title, badge, badgeCls, value, highlight = false) => {
    const row = el("div", "", "endpoint-row" + (highlight ? " highlight" : ""));
    const head = el("div", "", "endpoint-head");
    head.append(el("strong", title));
    if (badge) head.append(el("span", badge, "pill " + badgeCls));
    const valRow = el("div", "", "endpoint-val");
    valRow.append(el("code", value));
    const btn = el("button", "Copy", "copy-btn");
    btn.type = "button";
    btn.onclick = () => copyWithFeedback(value, btn);
    valRow.append(btn);
    row.append(head, valRow);
    rows.push(row);
  };

  if (ep.mobileDeepLink) {
    addRow(
      "Mobile One-Tap Add Link",
      "DEEP LINK",
      "live",
      ep.mobileDeepLink,
      true,
    );
  }
  if (ep.tailscaleUrl) {
    addRow(
      "Mobile Agent URL (Tailscale)",
      ep.authRequired ? "AUTH" : "HTTPS",
      "live",
      ep.tailscaleUrl,
      !ep.mobileDeepLink,
    );
  }
  if (ep.http) {
    addRow(
      "HTTP / SSE Bridge",
      ep.liveHttp ? "LIVE" : ep.primaryOnline ? "NOT LISTENING" : "CONFIG · OFF",
      ep.liveHttp ? "live" : ep.primaryOnline ? "warn" : "",
      ep.http,
    );
  } else if (ep.isLocal && projectMeta?.hasAgentConfig) {
    const row = el("div", "", "endpoint-row");
    const head = el("div", "", "endpoint-head");
    head.append(
      el("strong", "Mobile HTTP / SSE"),
      el("span", "OFF", "pill"),
    );
    const valRow = el("div", "", "endpoint-val");
    valRow.append(el("small", "No httpPort configured in agent.config.json."));
    const cfgBtn = el("button", "Configure →", "copy-btn");
    cfgBtn.type = "button";
    cfgBtn.onclick = () => {
      selectedModNode = "transport";
      selectedModKey = "";
      setViewMode("modules");
    };
    valRow.append(cfgBtn);
    row.append(head, valRow);
    rows.push(row);
  }
  if (ep.isLocal && ep.httpPort && !ep.tailscaleUrl) {
    addRow(
      "Expose to Tailnet (CLI)",
      "TAILSCALE",
      "restart",
      `npm run tailscale:serve -- --port ${ep.httpPort}`,
    );
  }
  if (ep.socket) {
    addRow(
      "Daemon Unix Socket",
      ep.liveSocket ? "LIVE" : "CONFIG",
      ep.liveSocket ? "live" : "",
      ep.socket,
    );
  }
  if (ep.tcp) {
    addRow(
      "Daemon TCP Socket",
      ep.liveSocket ? "LIVE" : "CONFIG",
      ep.liveSocket ? "live" : "",
      ep.tcp,
    );
  }

  if (!rows.length) {
    box.replaceChildren(
      el(
        "small",
        "No socket or HTTP/SSE endpoint configured yet. Set a Mobile HTTP/SSE port in Modules → Transport to expose this agent to the mobile app.",
      ),
    );
    return;
  }
  box.replaceChildren(...rows);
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
      renderEndpoints();
      renderHudTransports();
      if (viewMode === "graph") renderGraph();
      if (viewMode === "modules") renderModuleGraph();
    }
  } catch {}
}

function render() {
  sidebar();
  const profile = profiles[index];
  if (!profile) {
    $("title").textContent = "No instance selected";
    $("status").textContent = "Add an external project or scaffold a new one";
    $("agentDot").className = "dot idle";
    $("dockTasksPill").textContent = "● 0 Tasks";
    $("dockTasksPill").classList.remove("has-tasks");
    $("restartBadge").hidden = true;
    $("codeBadge").hidden = true;
    $("restartBtn").hidden = true;
    $("syncBtn").hidden = true;
    $("remove").hidden = true;
    $("power").hidden = true;
    $("piCliBtn").hidden = true;
    $("pendingNotice").hidden = true;
    for (const id of ["threads", "new", "composer", "Live", "Instance", "Tasks", "Inspect"])
      $(id).inert = true;
    renderProjectMeta();
    renderEndpoints();
    renderHudTransports();
    if (viewMode === "graph") renderGraph();
    if (viewMode === "modules") renderModuleGraph();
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
  $("agentDot").className =
    "dot " + (needsAttention ? "warn" : online ? "online" : "idle");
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
  $("syncBtn").hidden = !online || busyPower;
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
  renderEndpoints();
  renderHudTransports();
  refreshProjectMeta(profile);

  const convKey = [index, s.id, online].join(":");
  const convChanged = selectedConv !== convKey;
  if (convChanged) {
    selectedConv = convKey;
    s.inspection = null;
    s.history = null;
  }

  const regKey = [index, json(s.registry), json(s.providerAuth), online].join(
    ":",
  );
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
    const authEntries = Object.entries(s.providerAuth || {});
    $("hostAuthList").replaceChildren(
      ...(authEntries.length
        ? authEntries.map(([pid, info]) => {
            const box = el("div", "", "tool-item");
            const head = el("div", "", "mod-prop-head");
            head.append(
              el("strong", pid),
              el(
                "span",
                info.authenticated ? `${info.source} ✓` : "not signed in",
                "pill" + (info.authenticated ? " online" : ""),
              ),
            );
            box.append(head);
            if (
              providerCatalog?.oauthCapableIds?.includes(pid) &&
              (profile.projectDir || profile.dbPath)
            ) {
              const row = el("div", "", "catalog-actions");
              row.append(
                button(
                  info.authenticated ? "Re-login on host" : "Sign in on host",
                  () => run("login-on-host", { providerId: pid }),
                ),
              );
              box.append(row);
            }
            return box;
          })
        : [el("small", "Connect to inspect provider auth on this host.")]),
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
  if (viewMode === "modules") renderModuleGraph();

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
  $("dockTasksPill").textContent =
    `● ${tasks.length} Task${tasks.length === 1 ? "" : "s"}`;
  $("dockTasksPill").classList.toggle("has-tasks", tasks.length > 0);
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
$("modeModules").onclick = () => setViewMode("modules");
$("modeConv").onclick = () => setViewMode("conversation");
$("moduleRefresh").onclick = () => {
  inspectedDir = "";
  projectMeta = null;
  render();
};
$("moduleNewExt").onclick = () => {
  if (index < 0) return error("Select an instance first.");
  run("open-terminal", {
    prompt:
      "Create a new Pi.Durable extension module in extensions/ using defineExtension() and defineTool(), exporting it as default so index.js auto-loads it.",
  });
};
$("power").onclick = () => run(state().status === "Online" ? "close" : "start");
$("syncBtn").onclick = async () => {
  error("");
  if (index >= 0) {
    if (state().status === "Online") {
      run("list");
    }
    inspectedDir = "";
    refreshProjectMeta(profiles[index]);
  }
  try {
    tailscaleState = await pi.send(0, "tailscale-state");
    renderEndpoints();
    renderHudTransports();
    if (viewMode === "graph") renderGraph();
  } catch {}
};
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

$("add").onclick = () => {
  closeAgentPicker();
  openAddDialog();
};
$("graphAdd").onclick = openAddDialog;
$("cancelAdd").onclick = () => $("addDialog").close();
$("scaffoldBtn").onclick = () => {
  closeAgentPicker();
  openScaffoldDialog();
};
$("graphScaffold").onclick = openScaffoldDialog;
$("cancelScaf").onclick = () => $("scaffoldDialog").close();

$("providersBtn").onclick = openProvidersDialog;
$("closeProviders").onclick = () => $("providersDialog").close();
$("newProviderBtn").onclick = () => loadProviderForm(null);
$("provBuiltinPick").onchange = () => {
  const id = $("provBuiltinPick").value;
  if (!id) return;
  const existing = globalProviders.find((p) => p.id === id);
  if (existing) return loadProviderForm(existing);
  editingProviderId = null;
  const canOAuth = Boolean(providerCatalog?.oauthCapableIds?.includes(id));
  $("providerFormTitle").textContent = "Add built-in provider";
  $("provId").value = id;
  $("provId").readOnly = false;
  $("provLabel").value = id.charAt(0).toUpperCase() + id.slice(1);
  $("provAuthMode").value =
    id === "faux"
      ? "none"
      : id === "openai-codex" || id === "google-ai-ultra"
        ? "oauth"
        : canOAuth
          ? "both"
          : "api_key";
  $("provEnv").value = providerCatalog?.envHints?.[id] || "";
  $("provBaseUrl").value = "";
  $("provModels").value = "";
  $("deleteProviderBtn").hidden = true;
  updateHostOAuthRow(id, canOAuth);
};

$("provHostLoginBtn").onclick = () => {
  const providerId = $("provId").value.trim().toLowerCase();
  if (!providerId || index < 0) return;
  run("login-on-host", { providerId });
};

function refreshModelsInspectorPreservingDraft() {
  if (viewMode !== "modules" || selectedModNode !== "models") return;
  const draftModel = $("modDefModelId")?.value;
  const draftProv = $("modDefProvider")?.value;
  const draftChecked = new Set(
    [
      ...$("moduleInspector").querySelectorAll(
        "input[data-provider-id]:checked",
      ),
    ].map((cb) => cb.dataset.providerId),
  );
  renderModuleGraph(true);
  if (draftProv && $("modDefProvider")) {
    const hasOpt = [...$("modDefProvider").options].some(
      (o) => o.value === draftProv,
    );
    if (hasOpt) $("modDefProvider").value = draftProv;
  }
  if (draftModel !== undefined && $("modDefModelId")) {
    $("modDefModelId").value = draftModel;
  }
  for (const cb of $("moduleInspector").querySelectorAll(
    "input[data-provider-id]",
  )) {
    if (draftChecked.has(cb.dataset.providerId)) cb.checked = true;
  }
}

$("providerForm").onsubmit = async (e) => {
  e.preventDefault();
  $("provError").hidden = true;
  $("provFeedback").hidden = true;
  const entry = {
    id: $("provId").value.trim().toLowerCase(),
    label: $("provLabel").value.trim(),
    authMode: $("provAuthMode").value,
    envVar: $("provEnv").value.trim(),
    baseUrl: $("provBaseUrl").value.trim(),
    models: $("provModels").value,
  };
  const next = editingProviderId
    ? globalProviders.map((p) => (p.id === editingProviderId ? entry : p))
    : [...globalProviders, entry];
  try {
    const res = await pi.send(0, "save-providers", next);
    globalProviders = res.providers;
    providerCatalog = res.catalog;
    const saved = globalProviders.find((p) => p.id === entry.id);
    loadProviderForm(saved || null);
    $("provFeedback").textContent = `Saved provider "${entry.label}" (${entry.id}).`;
    $("provFeedback").hidden = false;
    refreshModelsInspectorPreservingDraft();
  } catch (err) {
    $("provError").textContent = err.message;
    $("provError").hidden = false;
  }
};

$("deleteProviderBtn").onclick = async () => {
  if (!editingProviderId || editingProviderId === "faux") return;
  const deletedId = editingProviderId;
  $("provError").hidden = true;
  $("provFeedback").hidden = true;
  const next = globalProviders.filter((p) => p.id !== deletedId);
  try {
    const res = await pi.send(0, "save-providers", next);
    globalProviders = res.providers;
    providerCatalog = res.catalog;
    loadProviderForm(globalProviders[0] || null);
    $("provFeedback").textContent = `Deleted provider "${deletedId}".`;
    $("provFeedback").hidden = false;
    refreshModelsInspectorPreservingDraft();
  } catch (err) {
    $("provError").textContent = err.message;
    $("provError").hidden = false;
  }
};

$("addMode").onchange = () => syncModeFields("add", $("addMode").value);
$("editMode").onchange = () => syncModeFields("edit", $("editMode").value);

async function autoFillFromDir(prefix, dir, forceAll = false) {
  const cleanDir = String(dir || "").trim();
  if (!cleanDir) return null;
  if ($(prefix + "Host")?.value.trim()) return null;
  let info;
  try {
    info = await pi.send(0, "inspect-project", { dir: cleanDir });
  } catch {
    return null;
  }
  if (!info?.exists) return info;
  if (prefix === "add" && !$("addName").value.trim() && info.packageName) {
    $("addName").value = info.packageName;
  }
  if (
    info.suggestedCommand &&
    (forceAll ||
      !$(prefix + "Command").value.trim() ||
      $(prefix + "Command").value.trim() === "node index.js --stdio")
  ) {
    $(prefix + "Command").value = info.suggestedCommand;
  }
  if (
    info.suggestedEndpoint &&
    (forceAll || !$(prefix + "Endpoint").value.trim())
  ) {
    $(prefix + "Endpoint").value = info.suggestedEndpoint;
  }
  if (
    info.suggestedDbPath &&
    (forceAll || !$(prefix + "DbPath").value.trim())
  ) {
    $(prefix + "DbPath").value = info.suggestedDbPath;
  }
  return info;
}

async function bindPicker(btnId, inputId, kind, onPicked) {
  $(btnId).onclick = async () => {
    const picked = await pi.send(0, "pick-path", { kind });
    if (picked) {
      $(inputId).value = picked;
      if (onPicked) await onPicked(picked);
    }
  };
}
bindPicker("pickAddDir", "addProjectDir", "dir", (dir) =>
  autoFillFromDir("add", dir, false),
);
bindPicker("pickAddEndpoint", "addEndpoint", "socket");
bindPicker("pickAddDb", "addDbPath", "sqlite");
bindPicker("pickEditDir", "editProjectDir", "dir", (dir) =>
  autoFillFromDir("edit", dir, true),
);
bindPicker("pickEditEndpoint", "editEndpoint", "socket");
bindPicker("pickEditDb", "editDbPath", "sqlite");
bindPicker("pickScafDir", "scafDir", "dir");

$("addProjectDir").addEventListener("change", () =>
  autoFillFromDir("add", $("addProjectDir").value, false),
);

$("redetectProfileBtn").onclick = async () => {
  $("editFeedback").hidden = true;
  if ($("editHost").value.trim()) {
    $("editFeedback").textContent =
      "Auto-detect only inspects local project directories.";
    $("editFeedback").className = "err-text";
    $("editFeedback").hidden = false;
    return;
  }
  const dir = $("editProjectDir").value.trim();
  const info = await autoFillFromDir("edit", dir, true);
  if (!info?.exists) {
    $("editFeedback").textContent = "Project directory not found: " + (dir || "(empty)");
    $("editFeedback").className = "err-text";
    $("editFeedback").hidden = false;
    return;
  }
  $("editFeedback").textContent =
    `Detected "${info.suggestedCommand}" — click Save connection settings to apply.`;
  $("editFeedback").className = "ok-text";
  $("editFeedback").hidden = false;
};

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

/* --- Hybrid PCB Command Deck Controls --- */
function toggleAgentPicker(force) {
  const pop = $("agentPopover");
  const next = force !== undefined ? force : pop.hidden;
  pop.hidden = !next;
  $("agentBadge").setAttribute("aria-expanded", String(next));
}
function closeAgentPicker() {
  toggleAgentPicker(false);
}
$("agentBadge").onclick = (e) => {
  e.stopPropagation();
  toggleAgentPicker();
};
document.addEventListener("click", (e) => {
  if (!e.target.closest(".agent-picker-wrap")) closeAgentPicker();
});

function setAdvancedMode(on) {
  document.body.classList.toggle("advanced", on);
  $("btnSimple").classList.toggle("active", !on);
  $("btnAdv").classList.toggle("active", on);
  try {
    localStorage.setItem("pi-studio-advanced", on ? "1" : "0");
  } catch {}
}
$("btnSimple").onclick = () => setAdvancedMode(false);
$("btnAdv").onclick = () => setAdvancedMode(true);
try {
  setAdvancedMode(localStorage.getItem("pi-studio-advanced") === "1");
} catch {
  setAdvancedMode(false);
}

function setInspectorOpen(open) {
  $("right").hidden = !open;
  $("inspectorToggle").textContent = open ? "Inspector ▸" : "◂ Inspector";
  try {
    localStorage.setItem("pi-studio-inspector", open ? "1" : "0");
  } catch {}
  if (viewMode === "graph") scheduleEdges();
  if (viewMode === "modules") scheduleModuleEdges();
}
$("inspectorToggle").onclick = () => setInspectorOpen($("right").hidden);
try {
  const savedIns = localStorage.getItem("pi-studio-inspector");
  setInspectorOpen(savedIns !== "0");
} catch {
  setInspectorOpen(true);
}

function showDockTab(tabName) {
  for (const btn of $("dockTabs").children) {
    const active = btn.dataset.dock === tabName;
    btn.classList.toggle("active", active);
    $(btn.dataset.dock).hidden = !active;
  }
}
function openDock(tabName) {
  $("bottomDock").hidden = false;
  showDockTab(tabName);
  if (viewMode === "graph") scheduleEdges();
  if (viewMode === "modules") scheduleModuleEdges();
}
function closeDock() {
  $("bottomDock").hidden = true;
  if (viewMode === "graph") scheduleEdges();
  if (viewMode === "modules") scheduleModuleEdges();
}
for (const btn of $("dockTabs").children) {
  btn.onclick = () => showDockTab(btn.dataset.dock);
}
$("closeDock").onclick = closeDock;
$("dockTasksPill").onclick = () => openDock("Tasks");
$("dockInspectPill").onclick = () => openDock("Inspect");
$("dockGuidePill").onclick = () => openDock("Guide");

/* Holographic Command Drawer (⌘K / Ctrl+K) */
let cmdItems = [];
let cmdActiveIdx = 0;
let cmdPrevFocus = null;

function buildCommands() {
  const cmds = [];
  profiles.forEach((p, i) => {
    const st = states[i] || {};
    cmds.push({
      label: `Switch agent: ${p.name}`,
      tag: st.status || "Offline",
      run: () => selectInstance(i),
    });
  });
  cmds.push(
    { label: "New Agent (Scaffold Pi.Durable project)", tag: "NEW", run: openScaffoldDialog },
    { label: "Connect Existing Instance…", tag: "ADD", run: openAddDialog },
    { label: "View Fleet Topology", tag: "VIEW", run: () => setViewMode("graph") },
    { label: "View Module Circuit Board", tag: "VIEW", run: () => setViewMode("modules") },
    { label: "View Conversation / Chat", tag: "VIEW", run: () => setViewMode("conversation") },
    { label: "Open Tasks Dock", tag: "DOCK", run: () => openDock("Tasks") },
    { label: "Open Raw Inspect Dock", tag: "DOCK", run: () => openDock("Inspect") },
    { label: "Open SDK Guide Dock", tag: "DOCK", run: () => openDock("Guide") },
    {
      label: document.body.classList.contains("advanced")
        ? "Switch to Simple Mode"
        : "Switch to Advanced Mode",
      tag: "MODE",
      run: () => setAdvancedMode(!document.body.classList.contains("advanced")),
    },
    {
      label: $("right").hidden ? "Show Inspector Panel" : "Hide Inspector Panel",
      tag: "UI",
      run: () => setInspectorOpen($("right").hidden),
    },
    { label: "Configure Global Providers & OAuth", tag: "AUTH", run: openProvidersDialog },
  );
  if (index >= 0) {
    const p = profiles[index];
    const s = state();
    const active = s.runningConfig || p;
    const online = s.status === "Online";
    const busyPower = ["Starting", "Stopping"].includes(s.status);
    const readOnly = Boolean(s.runtimeOptions?.readOnly || active.mode === "observe");
    if (!busyPower) {
      cmds.push({
        label: `${actionVerb(active.mode, online)} ${active.name}`,
        tag: "POWER",
        run: () => run(online ? "close" : "start"),
      });
    }
    if (online && !busyPower) {
      cmds.push(
        {
          label: `Refresh Connection & Tailscale (${active.name})`,
          tag: "SYNC",
          run: () => $("syncBtn").click(),
        },
        {
          label: `${active.mode === "daemon" ? "Reconnect" : "Restart"} ${active.name}`,
          tag: "POWER",
          run: () => run("restart"),
        },
      );
    }
    if (online && !readOnly) {
      cmds.push({
        label: "New Conversation",
        tag: "CHAT",
        run: () => {
          setViewMode("conversation");
          run("new");
        },
      });
      if (s.id) {
        cmds.push({
          label: "Compact Conversation Context",
          tag: "CHAT",
          run: () => run("compact", $("note").value),
        });
      }
    }
    if (p.projectDir || p.dbPath) {
      cmds.push({
        label: `Open ${active.name} in Pi CLI terminal`,
        tag: "CLI",
        run: () => run("open-terminal", {}),
      });
    }
    const ep = resolveInstanceEndpoints(p, s, projectMeta, tailscaleState);
    if (ep.mobileDeepLink) {
      cmds.push({
        label: `Copy Mobile One-Tap Add Link (${active.name})`,
        tag: "COPY",
        run: () => copyWithFeedback(ep.mobileDeepLink),
      });
    }
    if (ep.tailscaleUrl || ep.http) {
      cmds.push({
        label: `Copy Mobile Agent URL (${ep.tailscaleUrl || ep.http})`,
        tag: "COPY",
        run: () => copyWithFeedback(ep.tailscaleUrl || ep.http),
      });
    }
    if (ep.socket || ep.tcp) {
      cmds.push({
        label: `Copy Socket Endpoint (${ep.socket || ep.tcp})`,
        tag: "COPY",
        run: () => copyWithFeedback(ep.socket || ep.tcp),
      });
    }
  }
  return cmds;
}

function renderCommands() {
  const q = $("cmdInput").value.trim().toLowerCase();
  const tokens = q ? q.split(/\s+/) : [];
  cmdItems = buildCommands().filter((c) => {
    if (!tokens.length) return true;
    const hay = (c.label + " " + c.tag).toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  cmdActiveIdx = Math.min(cmdActiveIdx, Math.max(0, cmdItems.length - 1));
  const list = $("cmdList");
  if (!cmdItems.length) {
    list.replaceChildren(el("small", "No matching commands.", "pop-head"));
    return;
  }
  let activeBtn = null;
  list.replaceChildren(
    ...cmdItems.map((c, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "palette-item" + (i === cmdActiveIdx ? " active" : "");
      if (i === cmdActiveIdx) activeBtn = b;
      b.append(el("span", c.label), el("small", c.tag));
      b.onclick = () => {
        closeCmdPalette();
        c.run();
      };
      return b;
    }),
  );
  if (activeBtn) activeBtn.scrollIntoView({ block: "nearest" });
}

function openCmdPalette() {
  const dlg = $("cmdPalette");
  if (dlg.open) return;
  closeAgentPicker();
  cmdPrevFocus = document.activeElement;
  dlg.showModal();
  $("cmdInput").value = "";
  cmdActiveIdx = 0;
  renderCommands();
  $("cmdInput").focus();
}
function closeCmdPalette() {
  const dlg = $("cmdPalette");
  if (dlg.open) dlg.close();
}

$("cmdPalette").addEventListener("close", () => {
  if (cmdPrevFocus && typeof cmdPrevFocus.focus === "function") {
    cmdPrevFocus.focus();
  }
  cmdPrevFocus = null;
});
$("cmdTrigger").onclick = openCmdPalette;
$("statusCmdBtn").onclick = openCmdPalette;
$("cmdPalette").onclick = (e) => {
  if (e.target === $("cmdPalette")) closeCmdPalette();
};
$("cmdInput").oninput = () => {
  cmdActiveIdx = 0;
  renderCommands();
};
$("cmdInput").onkeydown = (e) => {
  if (e.isComposing || !cmdItems.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    cmdActiveIdx = (cmdActiveIdx + 1) % cmdItems.length;
    renderCommands();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    cmdActiveIdx = (cmdActiveIdx - 1 + cmdItems.length) % cmdItems.length;
    renderCommands();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const chosen = cmdItems[cmdActiveIdx];
    if (chosen) {
      closeCmdPalette();
      chosen.run();
    }
  }
};

window.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    const openOther = [...document.querySelectorAll("dialog[open]")].some(
      (d) => d.id !== "cmdPalette",
    );
    if (openOther) return;
    e.preventDefault();
    if (!$("cmdPalette").open) openCmdPalette();
    else closeCmdPalette();
  } else if (e.key === "Escape") {
    if (!$("agentPopover").hidden) closeAgentPicker();
  }
});

window.addEventListener("resize", () => {
  if (viewMode === "graph") scheduleEdges();
  if (viewMode === "modules") scheduleModuleEdges();
});
$("graphStage").addEventListener("scroll", scheduleEdges);
$("moduleStage").addEventListener("scroll", scheduleModuleEdges);

renderCatalog();
$("tabs").firstElementChild.click();
setViewMode("graph");

$("refreshTailscaleBtn").onclick = async () => {
  try {
    tailscaleState = await pi.send(0, "tailscale-state");
    renderEndpoints();
    renderHudTransports();
    if (viewMode === "graph") renderGraph();
  } catch {}
};

const [provRes, initialProfiles, initialTs] = await Promise.all([
  pi.send(0, "providers-state"),
  pi.send(0, "profiles"),
  pi.send(0, "tailscale-state").catch(() => ({
    running: false,
    dnsName: null,
    routes: [],
  })),
]);
globalProviders = provRes.providers;
providerCatalog = provRes.catalog;
profiles = initialProfiles;
tailscaleState = initialTs || { running: false, dnsName: null, routes: [] };
index = profiles.length ? 0 : -1;
initialized = true;
render();
