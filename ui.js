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
  selected = "";
const state = () => (states[index] ??= {});
function error(message) {
  $("error").textContent = message;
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
  if (data.status === "Starting") states[i] = { ...data };
  else Object.assign(s, data);
  if (data.result) s.error = "";
  if (data.result?.status === "unanswered") s.error = json(data.result);
  if (i === index) {
    if (data.error !== undefined || data.result) error(state().error);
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
          selected = "";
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
  return typeof m.content === "string"
    ? m.content
    : (m.content || [])
        .map(
          (x) =>
            x.text ||
            (x.name && x.name + " " + JSON.stringify(x.arguments)) ||
            "",
        )
        .join("\n");
}
function render() {
  sidebar();
  const s = state(),
    online = s.status === "Online",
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
  $("power").disabled = ["Starting", "Stopping"].includes(s.status);
  for (const id of ["composer", "right", "threads", "new"])
    $(id).inert = !online;
  const key = [index, s.id, json(agent), online].join(":");
  const changed = selected !== key;
  if (changed) {
    selected = key;
    s.inspection = null;
    s.history = null;
    $("model").replaceChildren(
      ...(s.models || []).map(
        (m) =>
          new Option(
            m.provider === "faux" ? "Offline · Echo" : m.modelId,
            json(m),
            false,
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
  function message(m, id) {
    if (!m || m.role === "system") return;
    const a = el("article", "", m.role);
    if (id) a.append(button("Fork", () => run("fork", id)));
    a.append(
      el("small", m.role.toUpperCase() + (id ? "  #" + id : "")),
      document.createTextNode(content(m)),
    );
    log.append(a);
  }
  for (const entry of s.view?.entries || [])
    message(entry.model?.[0], entry.id);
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
  if (bottom || changed) log.scrollTop = log.scrollHeight;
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
$("add").onclick = () => document.querySelector("dialog").showModal();
$("cancel").onclick = () => document.querySelector("dialog").close();
document.querySelector("form").onsubmit = async (e) => {
  e.preventDefault();
  const rows = await run("add", {
    name: $("name").value,
    host: $("host").value.trim(),
  });
  document.querySelector("dialog").close();
  if (rows) {
    profiles = rows;
    index = rows.length - 1;
    e.target.reset();
    $("prompt").value = "";
    $("input").value = "";
    render();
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
$("apply").onclick = () =>
  run("configure", {
    model: JSON.parse($("model").value),
    maxTurns: Number($("limit").value),
    tools: $("tools").checked,
  });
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
$("older").onclick = () => run("history", state().history.next);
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
