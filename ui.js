const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = cls || "";
  return e;
};
const button = (name, fn, active) => {
  const b = el("button", name, active ? "active" : "");
  b.onclick = fn;
  return b;
};
const json = (v) => JSON.stringify(v, null, 2);
let profiles = await pi.send(0, "profiles"),
  index = 0,
  states = [],
  selectedConv = "",
  selectedAgent = "";
const state = () => (states[index] ??= {});
function error(message) {
  $("error").textContent = message || "";
  $("error").hidden = !message;
}
async function run(op, value) {
  error("");
  try {
    return await pi.send(index, op, value);
  } catch (e) {
    error(e.message);
  }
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
  } else sidebar();
});
function sidebar() {
  $("instances").replaceChildren(
    ...profiles.map(({ name, host }, i) => {
      const b = button(
        name,
        () => {
          index = i;
          selectedConv = "";
          selectedAgent = "";
          $("input").value = "";
          $("prompt").value = state().prompt || "";
          error(state().error);
          render();
        },
        i === index,
      );
      b.append(
        el(
          "small",
          (host || "Local") + " · " + (states[i]?.status || "Stopped"),
        ),
      );
      return b;
    }),
  );
  const s = state();
  $("threads").replaceChildren(
    ...(s.conversations || []).map((c) =>
      button(
        (c.owner ? "↳ Child " : "Conversation ") + c.id,
        () => run("select", c.id),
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
function render() {
  sidebar();
  const s = state(),
    online = s.status === "Online",
    busyPower = ["Starting", "Stopping"].includes(s.status),
    docs = s.view?.docs || {},
    live = docs["pi.live"] || {},
    agent = docs["pi.agent"] || {};
  $("title").textContent = profiles[index].name + (s.id ? " / " + s.id : "");
  $("status").textContent = online
    ? (live.run ? "Running" : "Idle") +
      " · " +
      (agent.model?.modelId || "") +
      " · " +
      (docs["pi.inbox"]?.items.length || 0) +
      " queued"
    : s.status || "Stopped";
  $("power").textContent = online ? "Stop instance" : "Start instance";
  $("power").disabled = busyPower;
  $("remove").hidden = online || busyPower || profiles.length <= 1;
  for (const id of ["composer", "right", "threads", "new"])
    $(id).inert = !online;
  const convKey = [index, s.id, online].join(":");
  const convChanged = selectedConv !== convKey;
  if (convChanged) {
    selectedConv = convKey;
    s.inspection = null;
    s.history = null;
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
    $("limit").value = agent.maxTurns || 6;
    $("tools").checked = !agent.tools;
    $("auth").textContent = s.key
      ? "OpenAI key available on host"
      : "OpenAI requires OPENAI_API_KEY on host";
  }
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
      if (id) a.append(button("Fork", () => run("fork", id)));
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
    if (id) a.append(button("Fork", () => run("fork", id)));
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
      el("h2", online ? "Try a durable run" : "Start your playground"),
      el(
        "p",
        online
          ? "Send a message or try a tool. Offline Echo uses scripted replies and real Durable tasks."
          : "Start this instance to open its SQLite session and resume unfinished work.",
      ),
    );
    if (online && agent.model?.provider === "faux")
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
$("power").onclick = () => run(state().status === "Online" ? "close" : "start");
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
    selectedConv = "";
    selectedAgent = "";
    $("input").value = "";
    $("prompt").value = state().prompt || "";
    error(state().error);
    render();
  }
};
$("add").onclick = () => {
  $("dialogError").hidden = true;
  $("dialogError").textContent = "";
  document.querySelector("dialog").showModal();
};
$("cancel").onclick = () => document.querySelector("dialog").close();
document.querySelector("form").onsubmit = async (e) => {
  e.preventDefault();
  $("dialogError").hidden = true;
  try {
    const rows = await pi.send(index, "add", {
      name: $("name").value.trim(),
      host: $("host").value.trim(),
    });
    document.querySelector("dialog").close();
    if (rows) {
      profiles = rows;
      index = rows.length - 1;
      selectedConv = "";
      selectedAgent = "";
      e.target.reset();
      $("prompt").value = "";
      $("input").value = "";
      error("");
      render();
    }
  } catch (err) {
    $("dialogError").textContent = err.message;
    $("dialogError").hidden = false;
  }
};
for (const op of ["new", "abort", "continue"]) $(op).onclick = () => run(op);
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
  });
};
$("reload").onclick = () => run("reload", $("prompt").value);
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
      $(t.textContent).hidden = t !== tab;
    }
  };
$("tabs").firstElementChild.click();
render();
