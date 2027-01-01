# Pi.Durable Studio

An Electron control plane and observatory for operating multiple external [`@earendil-works/pi-durable`](https://docs.earendil.com/pi/latest/durable) Node.js projects—locally or remotely over SSH / Tailscale.

## Run locally

Use Node.js 24+ and npm:

```sh
npm ci
npm start
```

## Pi.Durable Agents

- **Structure**
  - A Node.js project
  - Storage (SQLite or JSON files — part of the _durable_ part)
  - Inference provision (model APIs or OAuth subscriptions)
  - Extensions & Tools (JavaScript / TypeScript modules)
  - Entrypoint: daemon+socket or stdio
- **Maintenance**
  - Run as a system process that auto-restarts (the other part of the _durable_ part)
  - SSH or IP/TCP access via Tailscale (or similar)

## Core Workflow

1. **Fleet Graph:** Register existing external `Pi.Durable` Node.js projects (**＋ Add instance**) or generate a new standalone project on disk (**⚡ Scaffold project**).
2. **Three Connection Modes:**
   - **Managed project (`stdio`):** Starts, stops, and restarts an external project's NDJSON stdio bridge locally or over SSH. Adding a local project auto-detects `package.json`'s `scripts.stdio` (or `index.js` / `index.ts` / `src/index.js` / `src/index.ts`), socket, and SQLite paths.
   - **Daemon attach (`daemon`):** Attaches to an already-running `Pi.Durable` daemon over a Unix domain socket or TCP `host:port` (locally, or over SSH `-W` / `socat`). Detaching leaves the daemon running.
   - **Observe SQLite (`observe`):** Zero-code read-only observer for any existing `Pi.Durable` SQLite database (`observe.js` pre-verifies required tables read-only before opening `Harness.open(..., { readOnly: true })`).
3. **Module Graph & `agent.config.json`:** Inspect a project's **Storage**, **Transport**, **Models & Providers** (with offline `@earendil-works/pi-ai` model autocomplete and per-provider saved defaults), **Harness Settings & Preamble**, and discovered `extensions/` / `src/extensions/` modules. Edit standard declarative properties in `agent.config.json`, and defer actual code edits to **`pi` CLI** in your system terminal (primed with `--append-system-prompt` so `pi` waits for your prompt).
4. **Per-Host Provider Auth:** Credentials live on each agent's own host machine (`0600` `auth.json` via `FileCredentialStore` or host env vars). Live connected hosts report non-secret `providerAuth` status, and **Sign in** launches `npm run login -- <provider>` (with bundled `login-host.js` / `pi-ai login` fallback) locally or over `ssh -t`.
5. **Conversation & Runtime Operations:** Live streaming transcripts, `Send` / `Steer` / `Continue` / `Abort`, conversation `Fork`, `Compact`, `Reset`, live per-conversation `configure()`, cancelable **Tasks** graph, and **Inspect** (Live view, Usage, Inbox, Snapshot, paginated History).

## Remote Instances over SSH / Tailscale

Run your `Pi.Durable` project on a remote host (for example, a `systemd --user` daemon bound to `127.0.0.1:<port>` or `./data/playground.sock`). In Studio, set **SSH destination** to your Tailscale MagicDNS name or SSH alias (e.g. `user@my-pi`). Studio uses OpenSSH in batch mode with strict host key checking for daemon tunnels and `ssh -t` for interactive **Edit in Pi CLI** and **Sign in on host** terminals.

## Mobile PWA & Direct Agent HTTP/SSE Bridge

`mobile/` is a standalone, zero-build mobile PWA (**Pi.Durable Remote**) for running and prompting agents from a phone without running the Electron Studio.

1. **Expose an agent directly over HTTP + SSE:** `bridge.js` exports `serveHttp(harness, { port, token?, staticDir? })` (loopback `127.0.0.1` by default). Scaffolded projects enable it via `--http <port>` (or `PI_HTTP_PORT` / `agent.config.json` `transport.httpPort`), plus optional `PI_HTTP_TOKEN`:

   ```sh
   PI_HTTP_TOKEN=your-token node index.js --http 7744
   ```

2. **Serve the Mobile PWA locally & expose via Tailscale Serve:**

   ```sh
   npm run mobile                          # http://127.0.0.1:7743
   npm run tailscale:serve -- --port 7743  # https://<node>.ts.net:7743 (tailnet only)
   npm run tailscale:serve -- --port 7744  # expose an agent daemon on https://<node>.ts.net:7744
   ```

   `tailscale-serve.js` inspects existing routes first, refuses to overwrite conflicting ports, and never resets unrelated Serve entries. Tear down a route with `npm run tailscale:serve -- --https-port 7743 --off`.

## Architecture & Tests

- `main.js` — Electron main process managing instance profiles (`userData/instances.json`), provider catalog (`userData/providers.json`), stdio/socket/SSH transports, `fs.watch` code-change detection, and system terminal spawning.
- `preload.cjs` — Sandboxed `contextBridge` IPC surface.
- `bridge.js` — Reusable bridge (`createController`, `serveStdio`, `serveSocket`, `serveHttp`) copied into scaffolded projects for multi-client attach/detach over stdio, sockets, or HTTP + SSE.
- `mobile/` — Standalone mobile PWA (`index.html`, `style.css`, `app.js`, `manifest.json`, `sw.js`, `serve.js`) connecting directly to agent HTTP/SSE endpoints.
- `tailscale-serve.js` — Non-destructive Tailscale Serve HTTPS route configurator and conflict checker.
- `observe.js` — Zero-code read-only SQLite observer worker.
- `scaffold.js` — Standalone external project scaffolder (`agent.config.json` + auto-loaded `extensions/*.js` + `login.js` + `auth-store.js`) and static project inspector.
- `auth-store.js` & `login-host.js` — Cross-process-locked `0600` `FileCredentialStore` and fallback CLI OAuth login helper.
- `providers.js` — Provider catalog backed by `@earendil-works/pi-ai/providers/all`.
- `index.html`, `style.css`, `ui.js` — Renderer UI (Fleet Graph, Module Graph, Conversation view, 5-tab Inspector & Guide).

Run the test suite with:

```sh
npm test
```

`Pi.Durable` is experimental; SDK packages are pinned together at `1.12.0`.
