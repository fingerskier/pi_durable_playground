const STORAGE_KEY = "pi_durable_mobile_agents_v1";
const ACTIVE_KEY = "pi_durable_mobile_active_v1";

const $ = (id) => document.getElementById(id);

function el(tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function normalizeBaseUrl(raw) {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("URL must start with http:// or https://");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function contentText(m) {
  const parts =
    typeof m.content === "string"
      ? [m.content]
      : (m.content || [])
          .map((x) => {
            if (x.type === "thinking" && x.thinking)
              return "[thinking]\n" + x.thinking;
            if (x.text) return x.text;
            if (x.name) return `${x.name} ${JSON.stringify(x.arguments)}`;
            return "";
          })
          .filter(Boolean);
  if (m.errorMessage) parts.push("Error: " + m.errorMessage);
  return parts.join("\n");
}

function loadAgents() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveAgents(list) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
}

const app = {
  agents: loadAgents(),
  activeId: localStorage.getItem(ACTIVE_KEY) || null,
  editingAgentId: null,
  tab: "chat",
  preferredConvId: null,
  sending: false,
  conn: {
    status: "Offline", // Offline | Connecting | Online | Error
    sessionId: null,
    abortCtrl: null,
    reconnectTimer: null,
    backoffMs: 1000,
    view: null,
    id: null,
    conversations: [],
    graph: null,
    models: [],
    runtimeOptions: null,
    error: "",
  },
};

let toastTimer = null;
function showToast(msg, ok = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (ok ? " ok" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
  }, 4000);
}

function activeAgent() {
  return app.agents.find((a) => a.id === app.activeId) || null;
}

function resetConnState(preserveConv = false) {
  if (app.conn.reconnectTimer) {
    clearTimeout(app.conn.reconnectTimer);
    app.conn.reconnectTimer = null;
  }
  if (app.conn.abortCtrl) {
    app.conn.abortCtrl.abort();
    app.conn.abortCtrl = null;
  }
  if (!preserveConv) app.preferredConvId = null;
  app.conn.status = "Offline";
  app.conn.sessionId = null;
  app.conn.view = null;
  app.conn.id = null;
  app.conn.conversations = [];
  app.conn.graph = null;
  app.conn.models = [];
  app.conn.runtimeOptions = null;
  app.conn.error = "";
}

function handleServerEvent(data) {
  if (data.sessionId) app.conn.sessionId = data.sessionId;
  if ("view" in data) app.conn.view = data.view;
  if ("id" in data) app.conn.id = data.id;
  if ("conversations" in data) app.conn.conversations = data.conversations || [];
  if ("graph" in data) app.conn.graph = data.graph;
  if ("models" in data) app.conn.models = data.models || [];
  if ("runtimeOptions" in data) app.conn.runtimeOptions = data.runtimeOptions;
  if (data.error) showToast(data.error);
  if (data.ready) {
    app.conn.status = "Online";
    app.conn.error = "";
    if (
      app.preferredConvId !== null &&
      app.preferredConvId !== app.conn.id &&
      app.conn.conversations.some((c) => c.id === app.preferredConvId)
    ) {
      sendCommand("select", app.preferredConvId).catch(() => {});
    } else if (app.conn.id !== null) {
      app.preferredConvId = app.conn.id;
    }
  }
  render();
}

function connectActive(preserveConv = false) {
  resetConnState(preserveConv);
  const agent = activeAgent();
  if (!agent) {
    render();
    return;
  }
  app.conn.status = "Connecting";
  render();

  const abortCtrl = new AbortController();
  app.conn.abortCtrl = abortCtrl;
  const headers = { Accept: "text/event-stream" };
  if (agent.token) headers.Authorization = `Bearer ${agent.token}`;

  (async () => {
    try {
      const res = await fetch(`${agent.url}/api/events`, {
        headers,
        signal: abortCtrl.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(
          res.status === 401 ? "Unauthorized (check Bearer token)" : `HTTP ${res.status}`,
        );
      }
      app.conn.backoffMs = 1000;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (app.conn.abortCtrl !== abortCtrl) return;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              handleServerEvent(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
      }
      throw new Error("Stream closed");
    } catch (err) {
      if (abortCtrl.signal.aborted || app.conn.abortCtrl !== abortCtrl) return;
      app.conn.abortCtrl = null;
      app.conn.sessionId = null;
      app.conn.status = "Error";
      app.conn.error = err?.message
        ? `${err.message} — retrying…`
        : "Disconnected — retrying…";
      render();
      const delay = app.conn.backoffMs;
      app.conn.backoffMs = Math.min(app.conn.backoffMs * 2, 15000);
      app.conn.reconnectTimer = setTimeout(() => {
        if (activeAgent()?.id === agent.id) connectActive(true);
      }, delay);
    }
  })();
}

async function sendCommand(op, value) {
  const agent = activeAgent();
  if (!agent || !app.conn.sessionId) {
    showToast("Not connected to an agent.");
    return;
  }
  const headers = { "Content-Type": "application/json" };
  if (agent.token) headers.Authorization = `Bearer ${agent.token}`;
  const res = await fetch(`${agent.url}/api/command`, {
    method: "POST",
    headers,
    body: JSON.stringify({ sessionId: app.conn.sessionId, op, value }),
  });
  if (!res.ok) {
    let errText = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.error) errText = body.error;
    } catch {}
    showToast(errText);
    throw new Error(errText);
  }
}

async function probeAgent(baseUrl, token) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/api/health`, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.ok) throw new Error("Unexpected response from /api/health");
  return data;
}

function setTab(tab) {
  app.tab = tab;
  $("viewChat").hidden = tab !== "chat";
  $("viewTasks").hidden = tab !== "tasks";
  $("viewAgents").hidden = tab !== "agents";
  for (const btn of document.querySelectorAll(".tab")) {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  }
  render();
}

function render() {
  const agent = activeAgent();
  const c = app.conn;
  const online = c.status === "Online";
  const docs = c.view?.docs || {};
  const live = docs["pi.live"] || {};
  const agentDoc = docs["pi.agent"] || {};
  const readOnly = Boolean(c.runtimeOptions?.readOnly);
  const running = Boolean(live.run);
  const tasks = Object.values(c.graph?.tasks || {});

  // Header
  $("agentTitle").textContent = agent ? agent.name : "No agent";
  $("statusDot").className =
    "dot " +
    (!agent
      ? "idle"
      : c.status === "Online"
        ? running
          ? "busy"
          : "online"
        : c.status === "Connecting"
          ? "warn"
          : c.status === "Error"
            ? "err"
            : "idle");

  $("agentSub").textContent = !agent
    ? "Tap Agents to add an endpoint"
    : online
      ? (readOnly ? "Read-only" : running ? "Running" : "Idle") +
        (agentDoc.model?.modelId ? ` · ${agentDoc.model.modelId}` : "")
      : c.error || c.status;

  // Conversation select
  const convSel = $("convSelect");
  convSel.disabled = !online || !c.conversations.length;
  const convOpts = c.conversations.map(
    (conv) => new Option(`#${conv.id}`, String(conv.id), false, conv.id === c.id),
  );
  convSel.replaceChildren(
    ...(convOpts.length ? convOpts : [new Option("No chats", "", true, true)]),
  );
  $("moreBtn").disabled = !online || readOnly;

  // Composer controls
  const canPrompt = online && !readOnly && Boolean(c.id);
  $("promptInput").disabled = !canPrompt;
  $("sendBtn").disabled = !canPrompt || app.sending;
  $("steerBtn").hidden = !(canPrompt && running);
  $("steerBtn").disabled = app.sending;
  $("abortBtn").hidden = !(canPrompt && running);

  // Tasks badge
  const badge = $("tasksBadge");
  badge.textContent = String(tasks.length);
  badge.hidden = tasks.length === 0;

  // Transcript
  const log = $("transcript");
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 64;
  log.replaceChildren();

  function appendMessage(m, id, kind) {
    if (kind === "pi.reset" && !m) {
      const box = el("article", "", "msg meta");
      const head = el("div", "", "msg-head");
      head.append(el("span", "CONTEXT RESET" + (id ? ` #${id}` : ""), "msg-role"));
      if (id && !readOnly) {
        const fk = el("button", "Fork", "msg-fork");
        fk.type = "button";
        fk.onclick = () => sendCommand("fork", id).catch(() => {});
        head.append(fk);
      }
      box.append(head, document.createTextNode("New active context started."));
      log.append(box);
      return;
    }
    if (!m || m.role === "system") return;
    let cls = m.role;
    let roleLabel = m.role.toUpperCase();
    if (kind === "pi.reset") {
      cls = "meta";
      roleLabel = "CONTEXT RESET · HANDOFF";
    } else if (kind === "pi.compaction") {
      cls = "meta";
      roleLabel = "COMPACTION SUMMARY";
    } else if (m.role === "toolResult") {
      cls = "toolResult" + (m.isError ? " err" : "");
      roleLabel = `TOOL · ${m.toolName || "tool"}${m.isError ? " · ERROR" : ""}`;
    }
    const box = el("article", "", `msg ${cls}`);
    const head = el("div", "", "msg-head");
    head.append(el("span", roleLabel + (id ? ` #${id}` : ""), "msg-role"));
    if (id && !readOnly) {
      const fk = el("button", "Fork", "msg-fork");
      fk.type = "button";
      fk.onclick = () => sendCommand("fork", id).catch(() => {});
      head.append(fk);
    }
    box.append(head, document.createTextNode(contentText(m)));
    log.append(box);
  }

  for (const entry of c.view?.entries || []) {
    appendMessage(entry.model?.[0], entry.id, entry.kind);
  }
  if (live.generation?.message) {
    appendMessage(live.generation.message, null, null);
  }

  if (!log.children.length) {
    const empty = el("div", "", "empty-state");
    if (!agent) {
      empty.append(
        el("h2", "Pi.Durable Remote"),
        el(
          "p",
          "Connect directly to any Pi.Durable agent exposing the HTTP/SSE bridge over Tailscale.",
        ),
      );
      const btn = el("button", "Add an Agent", "btn primary");
      btn.type = "button";
      btn.onclick = () => setTab("agents");
      empty.append(btn);
    } else if (!online) {
      empty.append(
        el("h2", c.status === "Connecting" ? "Connecting…" : "Agent offline"),
        el("p", c.error || `Waiting for ${agent.url}`),
      );
      const btn = el("button", "Retry", "btn secondary");
      btn.type = "button";
      btn.onclick = () => connectActive();
      empty.append(btn);
    } else {
      empty.append(
        el("h2", "Ready"),
        el("p", `Connected to ${agent.name}. Send a prompt below.`),
      );
    }
    log.append(empty);
  }
  if (nearBottom) log.scrollTop = log.scrollHeight;

  // Tasks view
  const tasksList = $("tasksList");
  if (!tasks.length) {
    tasksList.replaceChildren(
      el("div", online ? "No active tasks." : "Connect to an agent to see tasks.", "card hint"),
    );
  } else {
    tasksList.replaceChildren(
      ...tasks.map((t) => {
        const card = el("div", "", "card agent-card-head");
        const left = el("div");
        left.append(
          el("strong", `#${t.id} · ${t.kind || "task"}`),
          el("div", t.status || "", "agent-card-url"),
        );
        card.append(left);
        if (!readOnly) {
          const btn = el("button", "Cancel", "btn danger small");
          btn.type = "button";
          btn.onclick = () => sendCommand("cancel", t.id).catch(() => {});
          card.append(btn);
        }
        return card;
      }),
    );
  }

  // Agents view
  const agentsList = $("agentsList");
  if (!app.agents.length) {
    agentsList.replaceChildren(
      el("div", "No saved agent endpoints yet. Add one below.", "card hint"),
    );
  } else {
    agentsList.replaceChildren(
      ...app.agents.map((a) => {
        const isSelected = a.id === app.activeId;
        const card = el("div", "", "card" + (isSelected ? " selected" : ""));
        const head = el("div", "", "agent-card-head");
        const title = el("div", "", "agent-card-title");
        title.append(
          el(
            "span",
            "",
            "dot " +
              (isSelected
                ? online
                  ? "online"
                  : c.status === "Connecting"
                    ? "warn"
                    : "err"
                : "idle"),
          ),
          el("strong", a.name),
        );
        head.append(title);
        if (a.token) head.append(el("span", "token", "hint"));
        card.append(head, el("div", a.url, "agent-card-url"));

        const actions = el("div", "", "agent-card-actions");
        const useBtn = el(
          "button",
          isSelected ? "Reconnect" : "Connect",
          "btn " + (isSelected ? "secondary" : "primary") + " small",
        );
        useBtn.type = "button";
        useBtn.onclick = () => {
          app.activeId = a.id;
          localStorage.setItem(ACTIVE_KEY, a.id);
          connectActive();
          setTab("chat");
        };
        const editBtn = el("button", "Edit", "btn secondary small");
        editBtn.type = "button";
        editBtn.onclick = () => startEditAgent(a);
        const delBtn = el("button", "Remove", "btn ghost small");
        delBtn.type = "button";
        delBtn.onclick = () => {
          if (app.editingAgentId === a.id) resetAgentForm();
          app.agents = app.agents.filter((x) => x.id !== a.id);
          saveAgents(app.agents);
          if (app.activeId === a.id) {
            app.activeId = app.agents[0]?.id || null;
            if (app.activeId) localStorage.setItem(ACTIVE_KEY, app.activeId);
            else localStorage.removeItem(ACTIVE_KEY);
            connectActive();
          } else {
            render();
          }
        };
        actions.append(useBtn, editBtn, delBtn);
        card.append(actions);
        return card;
      }),
    );
  }

  // Model selector inside sheet
  const modelSel = $("modelSelect");
  const models = c.models || [];
  modelSel.replaceChildren(
    ...(models.length
      ? models.map(
          (m) =>
            new Option(
              m.provider === "faux" ? "Offline · Echo" : `${m.provider}/${m.modelId}`,
              JSON.stringify(m),
              false,
              m.provider === agentDoc.model?.provider &&
                m.modelId === agentDoc.model?.modelId,
            ),
        )
      : [new Option("No models reported", "", true, true)]),
  );
}

// Event wiring
$("agentPill").onclick = () => setTab(app.tab === "agents" ? "chat" : "agents");

for (const btn of document.querySelectorAll(".tab")) {
  btn.onclick = () => setTab(btn.dataset.tab);
}

$("convSelect").onchange = (e) => {
  const id = Number(e.target.value);
  if (Number.isInteger(id)) {
    app.preferredConvId = id;
    sendCommand("select", id).catch(() => {});
  }
};

$("promptInput").addEventListener("input", (e) => {
  const elInput = e.target;
  elInput.style.height = "auto";
  elInput.style.height = Math.min(elInput.scrollHeight, 140) + "px";
});

async function submitPrompt(op) {
  const input = $("promptInput");
  const text = input.value.trim();
  if (!text) {
    if (op === "steer") showToast("Type a steer message first.");
    return;
  }
  app.sending = true;
  render();
  try {
    await sendCommand(op, text);
    input.value = "";
    input.style.height = "auto";
  } catch {
    // Draft preserved on failure; toast already shown by sendCommand
  } finally {
    app.sending = false;
    render();
  }
}

$("composer").onsubmit = async (e) => {
  e.preventDefault();
  await submitPrompt("send");
};

$("steerBtn").onclick = async () => {
  await submitPrompt("steer");
};

$("abortBtn").onclick = () => sendCommand("abort").catch(() => {});
$("syncBtn").onclick = () => sendCommand("sync").catch(() => {});

// Actions sheet
const sheet = $("actionsSheet");
$("moreBtn").onclick = () => sheet.showModal();
$("closeSheetBtn").onclick = () => sheet.close();
sheet.addEventListener("click", (e) => {
  if (e.target === sheet) sheet.close();
});

$("modelSelect").onchange = (e) => {
  if (!e.target.value) return;
  sendCommand("configure", { model: JSON.parse(e.target.value) })
    .then(() => showToast("Model updated", true))
    .catch(() => {});
};

$("newConvBtn").onclick = () => {
  sheet.close();
  sendCommand("new").catch(() => {});
};
$("continueBtn").onclick = () => {
  sheet.close();
  sendCommand("continue").catch(() => {});
};
$("compactBtn").onclick = () => {
  sheet.close();
  sendCommand("compact").catch(() => {});
};
$("resetBtn").onclick = () => {
  sheet.close();
  sendCommand("reset").catch(() => {});
};

function resetAgentForm() {
  app.editingAgentId = null;
  $("agentFormTitle").textContent = "Add Agent Endpoint";
  $("saveAgentBtn").textContent = "Save & Connect";
  $("cancelEditBtn").hidden = true;
  $("newAgentName").value = "";
  $("newAgentUrl").value = "";
  $("newAgentToken").value = "";
  $("addAgentFeedback").textContent = "";
}

function startEditAgent(agent) {
  app.editingAgentId = agent.id;
  $("agentFormTitle").textContent = `Edit Agent · ${agent.name}`;
  $("saveAgentBtn").textContent = "Save Changes";
  $("cancelEditBtn").hidden = false;
  $("newAgentName").value = agent.name || "";
  $("newAgentUrl").value = agent.url || "";
  $("newAgentToken").value = agent.token || "";
  $("addAgentFeedback").textContent = "";
  $("addAgentForm")?.scrollIntoView({ behavior: "smooth", block: "center" });
  $("newAgentUrl")?.focus();
}

$("cancelEditBtn").onclick = () => resetAgentForm();

// Add / edit agent form
$("testAgentBtn").onclick = async () => {
  const fb = $("addAgentFeedback");
  try {
    const url = normalizeBaseUrl($("newAgentUrl").value);
    const token = $("newAgentToken").value.trim();
    fb.textContent = "Testing…";
    const health = await probeAgent(url, token);
    if (health.authRequired && !health.authenticated) {
      fb.textContent = token
        ? "Reachable, but Bearer token was rejected."
        : "Reachable, but requires a Bearer token.";
    } else {
      fb.textContent = `Connected ✓ (${health.readOnly ? "read-only" : "read-write"})`;
    }
  } catch (e) {
    fb.textContent = "Failed: " + e.message;
  }
};

$("addAgentForm").onsubmit = async (e) => {
  e.preventDefault();
  const fb = $("addAgentFeedback");
  try {
    const name = $("newAgentName").value.trim();
    const url = normalizeBaseUrl($("newAgentUrl").value);
    const token = $("newAgentToken").value.trim();
    if (!name) throw new Error("Enter a label for this agent.");
    if (app.editingAgentId) {
      const targetId = app.editingAgentId;
      const existing = app.agents.find((a) => a.id === targetId);
      if (!existing) {
        resetAgentForm();
        throw new Error("Agent no longer exists.");
      }
      existing.name = name;
      existing.url = url;
      existing.token = token;
      saveAgents(app.agents);
      resetAgentForm();
      showToast(`Updated "${name}"`, true);
      if (app.activeId === targetId) {
        connectActive();
      } else {
        render();
      }
      return;
    }
    const id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
    app.agents.push({ id, name, url, token });
    saveAgents(app.agents);
    app.activeId = id;
    localStorage.setItem(ACTIVE_KEY, id);
    resetAgentForm();
    connectActive();
    setTab("chat");
  } catch (err) {
    fb.textContent = err.message;
  }
};

function handleDeepLink() {
  const params = new URLSearchParams(window.location.search);
  const rawAdd = params.get("add");
  if (!rawAdd) return false;
  const rawName = (params.get("name") || "").trim();
  try {
    history.replaceState(null, "", window.location.pathname + window.location.hash);
  } catch {}
  let url;
  try {
    url = normalizeBaseUrl(rawAdd);
  } catch (err) {
    showToast("Invalid agent link: " + err.message);
    return false;
  }
  const existing = app.agents.find((a) => {
    try {
      return normalizeBaseUrl(a.url) === url;
    } catch {
      return a.url === url;
    }
  });
  if (existing) {
    app.activeId = existing.id;
    localStorage.setItem(ACTIVE_KEY, existing.id);
    connectActive();
    setTab("chat");
    showToast(`Switched to "${existing.name}"`, true);
    return true;
  }
  let fallbackName = "Pi Agent";
  try {
    fallbackName = new URL(url).hostname || fallbackName;
  } catch {}
  $("newAgentName").value = rawName || fallbackName;
  $("newAgentUrl").value = url;
  $("newAgentToken").value = "";
  $("addAgentFeedback").textContent =
    "Pre-filled from Studio link — tap Test or Add Agent to save.";
  setTab("agents");
  $("addAgentForm")?.scrollIntoView({ behavior: "smooth", block: "center" });
  $("newAgentName")?.focus();
  return true;
}

// Auto-detect same-origin agent if hosted directly via bridge.js serveHttp({ staticDir })
async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  const handledDeepLink = handleDeepLink();
  if (handledDeepLink) return;
  if (!app.agents.length) {
    try {
      const origin = window.location.origin;
      const health = await probeAgent(origin, "");
      if (health?.ok && health.transport === "http") {
        const id = "same-origin";
        app.agents.push({ id, name: window.location.hostname || "Local Agent", url: origin, token: "" });
        saveAgents(app.agents);
        app.activeId = id;
        localStorage.setItem(ACTIVE_KEY, id);
      }
    } catch {}
  }
  if (app.activeId && activeAgent()) {
    connectActive();
  } else if (app.agents.length) {
    app.activeId = app.agents[0].id;
    connectActive();
  } else {
    render();
  }
}

init();
