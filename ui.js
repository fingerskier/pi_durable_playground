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
  oauthStatus = {},
  oauthClientStatus = {},
  studioAuthFile = "",
  oauthBusyProvider = null,
  activeOAuthEvent = null,
  activeOAuthPrompt = null,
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
  projectMeta = null;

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
      const signedIn = Boolean(oauthStatus?.[p.id]?.loggedIn);
      b.append(
        el("strong", p.label),
        el(
          "small",
          [
            p.id,
            signedIn
              ? "OAuth ✓"
              : p.oauthSupported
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

function renderOAuthInteractive(providerId) {
  const ev =
    activeOAuthEvent && activeOAuthEvent.providerId === providerId
      ? activeOAuthEvent
      : null;
  if (!ev) {
    $("oauthLiveMsg").hidden = true;
  } else if (ev.type === "auth_url") {
    $("oauthLiveMsg").textContent =
      "Browser opened for sign-in: " +
      ev.url +
      (ev.instructions ? " · " + ev.instructions : "");
    $("oauthLiveMsg").hidden = false;
  } else if (ev.type === "device_code") {
    $("oauthLiveMsg").textContent = `Enter code ${ev.userCode} at ${ev.url}`;
    $("oauthLiveMsg").hidden = false;
  } else if (ev.message) {
    $("oauthLiveMsg").textContent = ev.message;
    $("oauthLiveMsg").hidden = false;
  }

  const pr =
    activeOAuthPrompt && activeOAuthPrompt.providerId === providerId
      ? activeOAuthPrompt
      : null;
  $("oauthPromptBox").hidden = !pr;
  if (!pr) return;
  $("oauthPromptMsg").textContent = pr.message || "";
  if (pr.type === "select" && Array.isArray(pr.options) && pr.options.length) {
    $("oauthTextRow").hidden = true;
    $("oauthSelectOptions").hidden = false;
    $("oauthSelectOptions").replaceChildren(
      ...pr.options.map((opt) =>
        button(
          opt.label || opt.id,
          () => {
            activeOAuthPrompt = null;
            $("oauthPromptBox").hidden = true;
            pi.send(0, "oauth-prompt-reply", { text: opt.id });
          },
          false,
          opt.id === pr.default ? "accent" : "",
        ),
      ),
    );
  } else {
    $("oauthSelectOptions").hidden = true;
    $("oauthTextRow").hidden = false;
    $("oauthPromptInput").value = "";
    $("oauthPromptInput").placeholder = pr.placeholder || pr.message || "";
    $("oauthPromptInput").focus();
  }
}

function updateOAuthBox(providerId, oauthSupported) {
  const box = $("oauthBox");
  const show = Boolean(providerId && oauthSupported);
  box.hidden = !show;
  if (!show) return;
  const info = oauthStatus?.[providerId];
  const signedIn = Boolean(info?.loggedIn);
  const busy = oauthBusyProvider === providerId;
  $("oauthStatusTitle").textContent = `OAuth · ${providerId}`;
  $("oauthStatusPill").textContent = busy
    ? "Signing in…"
    : signedIn
      ? "Signed in"
      : "Not signed in";
  $("oauthStatusPill").className =
    "pill" + (signedIn ? " online" : busy ? " warn" : "");
  $("oauthStoreNote").textContent = studioAuthFile
    ? `Credentials stored in ${studioAuthFile} (0600)`
    : "";
  $("oauthLoginBtn").disabled = Boolean(oauthBusyProvider);
  $("oauthLoginBtn").textContent = signedIn
    ? "Re-authenticate (OAuth)"
    : "Sign in with OAuth";
  $("oauthCancelBtn").hidden = !busy;
  $("oauthLogoutBtn").hidden = !signedIn || busy;
  const needsClient = providerId === "google-ai-ultra";
  $("oauthClientFields").hidden = !needsClient;
  if (needsClient) {
    const cInfo = oauthClientStatus?.[providerId];
    $("oauthClientHint").textContent = cInfo?.configured
      ? `Client keys saved (${cInfo.clientIdHint}, 0600)`
      : "Stored locally in oauth-clients.json (0600)";
  }
  renderOAuthInteractive(providerId);
}

function loadProviderForm(p) {
  $("provError").hidden = true;
  $("provFeedback").hidden = true;
  $("oauthLiveMsg").hidden = true;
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
    updateOAuthBox("", false);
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
    updateOAuthBox(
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
  if (i === -1) {
    if ("oauthEvent" in data) activeOAuthEvent = data.oauthEvent;
    if ("oauthPrompt" in data) activeOAuthPrompt = data.oauthPrompt;
    const currentId = $("provId")?.value?.trim().toLowerCase();
    if (currentId) renderOAuthInteractive(currentId);
    return;
  }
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

  const drawCurve = (x1, y1, x2, y2, active, dashed) => {
    const dx = Math.max(22, Math.abs(x2 - x1) * 0.45);
    const path = document.createElementNS(ns, "path");
    path.setAttribute(
      "d",
      `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
    );
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", active ? "#72cca5" : "#3a4959");
    path.setAttribute("stroke-width", active ? "2" : "1.5");
    if (dashed) path.setAttribute("stroke-dasharray", "4 4");
    svg.append(path);
  };

  for (const node of $("modInfra").querySelectorAll(".node-card[data-mod-id]")) {
    const r = node.getBoundingClientRect();
    const x1 = r.right - stageRect.left + stage.scrollLeft;
    const y1 = r.top + r.height / 2 - stageRect.top + stage.scrollTop;
    drawCurve(x1, y1, hubLeftX, hubMidY, node.classList.contains("selected"), false);
  }
  for (const node of $("modExts").querySelectorAll(".node-card[data-mod-id]")) {
    const r = node.getBoundingClientRect();
    const x2 = r.left - stageRect.left + stage.scrollLeft;
    const y2 = r.top + r.height / 2 - stageRect.top + stage.scrollTop;
    drawCurve(
      hubRightX,
      hubMidY,
      x2,
      y2,
      node.classList.contains("selected"),
      node.classList.contains("disabled-mod"),
    );
  }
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
    json(oauthStatus),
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
      (cfg?.transport?.mode || "socket").toUpperCase(),
      "restart",
      [
        cfg?.transport?.mode === "tcp"
          ? `${cfg.transport.host}:${cfg.transport.port}`
          : cfg?.transport?.mode === "stdio"
            ? "Managed stdin/stdout"
            : cfg?.transport?.socketPath || "./data/playground.sock",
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
      actions.append(
        button(mod.enabled ? "Disable" : "Enable", (e) => {
          e.stopPropagation();
          saveConfigPatch((c) => {
            const set = new Set(c.extensions?.disabled || []);
            if (mod.enabled) set.add(mod.file);
            else set.delete(mod.file);
            c.extensions = { disabled: [...set] };
          }, `${mod.file} ${mod.enabled ? "disabled" : "enabled"} in agent.config.json.`);
        }),
      );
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
        () =>
          saveConfigPatch((c) => {
            c.transport = {
              mode: $("modTransMode").value,
              socketPath:
                $("modTransSocket").value.trim() || "./data/playground.sock",
              host: $("modTransHost").value.trim() || "127.0.0.1",
              port: Number($("modTransPort").value) || 4123,
            };
          }, "Saved transport settings to agent.config.json."),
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

    grid.append(modeLbl, sockLbl, hostLbl, portLbl);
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

    const head = el("div", "", "mod-prop-head");
    const headBtns = el("div", "", "row");
    headBtns.append(
      button("⚙ Manage providers…", openProvidersDialog),
      button(
        "Save models",
        () =>
          saveConfigPatch((c) => {
            const checked = [
              ...inspector.querySelectorAll(
                "input[data-provider-id]:checked",
              ),
            ].map((cb) => cb.dataset.providerId);
            const defProv = $("modDefProvider").value;
            if (defProv && !checked.includes(defProv)) checked.push(defProv);
            if (!checked.length) checked.push("faux");
            c.models = {
              providers: checked,
              default: {
                provider: defProv || checked[0],
                modelId: $("modDefModelId").value.trim() || "faux-1",
              },
              authFile:
                $("modAuthFile")?.value.trim() || "./data/auth.json",
            };
          }, "Saved model settings to agent.config.json."),
        false,
        "accent",
      ),
    );
    head.append(el("strong", "Models & Providers · agent.config.json"), headBtns);

    const checks = el("div", "", "provider-checks");
    for (const p of known) {
      const lbl = el("label", "", "inline-check");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.providerId = p.id;
      cb.checked = cfg.models.providers.includes(p.id);
      const signedIn = Boolean(oauthStatus?.[p.id]?.loggedIn);
      const tag = signedIn
        ? "OAuth ✓"
        : p.oauthSupported
          ? "OAuth"
          : p.builtin
            ? p.envVar || ""
            : "custom";
      const txt = tag ? `${p.label} (${tag})` : p.label;
      lbl.append(cb, document.createTextNode(txt));
      checks.append(lbl);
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
    defPSel.onchange = () => {
      const list = modelsForProvider(defPSel.value);
      if (list.length && !list.some((m) => m.id === defMInp.value.trim())) {
        defMInp.value = list[0].id;
      }
      ac.refresh();
    };

    const authLbl = el("label", "OAuth credentials file (models.authFile)");
    const authRow = el("div", "", "path-row");
    const authInp = el("input", "");
    authInp.id = "modAuthFile";
    authInp.value = cfg.models.authFile || "./data/auth.json";
    authInp.placeholder = "./data/auth.json or ~/.pi/agent/auth.json";
    authRow.append(authInp);
    if (studioAuthFile) {
      authRow.append(
        button("Use Studio auth", () => {
          authInp.value = studioAuthFile;
        }),
      );
    }
    authRow.append(
      button("Use Pi CLI auth", () => {
        authInp.value = "~/.pi/agent/auth.json";
      }),
    );
    authLbl.append(authRow);

    grid.append(defPLbl, defMLbl);
    if (customNote)
      inspector.append(head, checks, grid, authLbl, customNote, note);
    else inspector.append(head, checks, grid, authLbl, note);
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
  updateOAuthBox(id, canOAuth);
};

$("saveOAuthClientBtn").onclick = async () => {
  const providerId = $("provId").value.trim().toLowerCase();
  if (!providerId) return;
  $("provError").hidden = true;
  $("provFeedback").hidden = true;
  try {
    const res = await pi.send(0, "save-oauth-client", {
      providerId,
      clientId: $("oauthClientId").value.trim(),
      clientSecret: $("oauthClientSecret").value.trim(),
    });
    oauthClientStatus = res.oauthClientStatus || oauthClientStatus;
    $("oauthClientId").value = "";
    $("oauthClientSecret").value = "";
    updateOAuthBox(providerId, true);
    $("provFeedback").textContent = `Saved OAuth client keys for ${providerId}.`;
    $("provFeedback").hidden = false;
  } catch (err) {
    $("provError").textContent = err.message;
    $("provError").hidden = false;
  }
};

$("oauthLoginBtn").onclick = async () => {
  const providerId = $("provId").value.trim().toLowerCase();
  if (!providerId) return;
  $("provError").hidden = true;
  $("provFeedback").hidden = true;
  oauthBusyProvider = providerId;
  activeOAuthEvent = null;
  activeOAuthPrompt = null;
  updateOAuthBox(providerId, true);
  try {
    const payload = { providerId };
    if (providerId === "google-ai-ultra") {
      const cid = $("oauthClientId").value.trim();
      const csec = $("oauthClientSecret").value.trim();
      if (cid && csec) {
        payload.clientId = cid;
        payload.clientSecret = csec;
      }
    }
    const res = await pi.send(0, "oauth-login", payload);
    oauthStatus = res.authStatus;
    oauthClientStatus = res.oauthClientStatus || oauthClientStatus;
    studioAuthFile = res.authFile || studioAuthFile;
    if (providerId === "google-ai-ultra") {
      $("oauthClientId").value = "";
      $("oauthClientSecret").value = "";
    }
    activeOAuthEvent = {
      providerId,
      type: "progress",
      message: `Signed in to ${providerId} via OAuth.`,
    };
  } catch (err) {
    $("provError").textContent = err.message;
    $("provError").hidden = false;
  } finally {
    oauthBusyProvider = null;
    activeOAuthPrompt = null;
    const shownId = $("provId").value.trim().toLowerCase();
    if (shownId) {
      updateOAuthBox(
        shownId,
        Boolean(providerCatalog?.oauthCapableIds?.includes(shownId)),
      );
    }
    renderProvidersDialog();
    refreshModelsInspectorPreservingDraft();
  }
};

$("oauthCancelBtn").onclick = () => pi.send(0, "oauth-cancel");

$("oauthPromptSubmit").onclick = () => {
  const text = $("oauthPromptInput").value.trim();
  if (text) {
    activeOAuthPrompt = null;
    $("oauthPromptBox").hidden = true;
    pi.send(0, "oauth-prompt-reply", { text });
  }
};

$("oauthLogoutBtn").onclick = async () => {
  const providerId = $("provId").value.trim().toLowerCase();
  if (!providerId) return;
  $("provError").hidden = true;
  try {
    const res = await pi.send(0, "oauth-logout", { providerId });
    oauthStatus = res.authStatus;
    const shownId = $("provId").value.trim().toLowerCase();
    if (shownId) {
      updateOAuthBox(
        shownId,
        Boolean(providerCatalog?.oauthCapableIds?.includes(shownId)),
      );
    }
    renderProvidersDialog();
    refreshModelsInspectorPreservingDraft();
  } catch (err) {
    $("provError").textContent = err.message;
    $("provError").hidden = false;
  }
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
    oauthStatus = res.authStatus || oauthStatus;
    studioAuthFile = res.authFile || studioAuthFile;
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
    oauthStatus = res.authStatus || oauthStatus;
    studioAuthFile = res.authFile || studioAuthFile;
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
  if (viewMode === "modules") scheduleModuleEdges();
});
$("graphStage").addEventListener("scroll", scheduleEdges);
$("moduleStage").addEventListener("scroll", scheduleModuleEdges);

renderCatalog();
$("tabs").firstElementChild.click();
setViewMode("graph");

const [provRes, initialProfiles] = await Promise.all([
  pi.send(0, "providers-state"),
  pi.send(0, "profiles"),
]);
globalProviders = provRes.providers;
providerCatalog = provRes.catalog;
oauthStatus = provRes.authStatus || {};
oauthClientStatus = provRes.oauthClientStatus || {};
studioAuthFile = provRes.authFile || "";
profiles = initialProfiles;
index = profiles.length ? 0 : -1;
initialized = true;
render();
