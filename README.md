# Pi Durable Playground

An Electron workbench for running several Pi Durable harnesses side by side. Each instance has a Node process, one SQLite session, its own extension registry and multiple conversations. The desktop starts the processes and controls them over standard input and output.

## Run locally

Use Node.js 24 and npm. From this directory run

```sh
npm ci
npm start
```

Choose **Start instance** on the included sandbox. Use **+** beside Instances to register another database, then start it. Switching instances leaves the other hosts running. Closing the window ends all host connections. Start an instance again to resume pending work. Abort cancels work, including background tasks in the selected conversation.

### First experiments

1. Send a message. Offline Echo uses Pi AI's scripted faux provider. It exercises real Durable storage and execution without network inference. It does not interpret instructions.
2. Send `/wait` and open **Tasks**. Stop the instance before five seconds elapse, then restart it. The timer should finish. Try again and abort instead.
3. Send `/delegate Explain SQLite`. Open the child conversation after the parent finishes. Offline mode echoes the request. An actual model can choose the delegate tool itself. Child agents start with tools disabled.
4. Fork an answer and switch models on the new branch. Use **Inspect → History** for paginated stored entries and **Snapshot** for the current context, runtime, agent and usage. Reset changes active context and retains stored history.
5. Try **Steer** during a run to inject instructions at a tool boundary. **Send** queues a follow-up. **Continue** retries eligible unfinished work.

## Models and extensions

Set `OPENAI_API_KEY` in the host environment before launching, select an OpenAI model and apply the configuration. Sending or resuming work on that model can incur charges and transmit conversation context to OpenAI. Use a fresh conversation to avoid sending previous experiments. Offline Echo is the default for new independent conversations. Model choice, tool access and round limits are conversation settings.

**Reload extension** reinstalls the built-in lab extension with edited system instructions for the whole instance. The next model request uses them. The only tools are delay and delegate. There is no shell, workspace access or arbitrary extension loader. Edit runtime.js and restart the host for new tool implementations.

## Remote instances

On a trusted Unix host, check out this same revision in `~/pi_durable_playground`. Install Node 24 and run `npm ci --omit=dev` there. Ensure node is on the noninteractive SSH PATH. Configure an SSH alias, verify its host key and set up key authentication first. Enter the alias or user@host in **Add instance**. The desktop uses OpenSSH in batch mode with strict host key checking.

This starts a companion host over SSH for the connection's lifetime. Reconnect by starting the same database again. Attaching to an arbitrary existing process and sharing a live instance between clients are outside this version. No TCP listener is required.

## Storage and architecture

- `main.js` manages profiles under Electron userData and one child process per running profile. `preload.cjs` exposes control and observation via isolated IPC.
- `host.js` accepts newline-delimited JSON commands. It holds a separate SQLite lock to prevent competing playground writers. Local and SSH hosts run the same protocol.
- `runtime.js` owns the SDK integration, watch subscriptions, task graph, durable timer and child delegation. `ui.js` renders watch snapshots and polls nothing.
- Host data lives under `~/.pi-playground` or `PI_PLAYGROUND_HOME`. Each instance has a SQLite database, lock file and optional prompt JSON. Transcripts and prompts are plaintext. Stop the host before backing up the directory.
- Run `npm test` for offline SQLite integration tests. Pi Durable is experimental. SDK packages are pinned together at 1.12.0. See the [SDK guide](https://docs.earendil.com/pi/latest/durable).

## Further exploration

The initial workbench covers lifecycle, object inspection, conversation management, prompting, streaming, agent configuration, context controls, persistence navigation and local/SSH hosts. Task scheduling and subagent orchestration currently use the two example tools. A general scheduler, editable tool registry, arbitrary extension hot reload and visual workflow editor remain open.
