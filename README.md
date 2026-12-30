# pi_durable_playground
GUI atop Pi.Durable

## Features
* Introspection of objects
* Harness lifecycle controls
* Conversation management
* Prompting and execution control
* Streaming and observation
* Agent configuration
* Extensions and tools registry
* Hot reloading
* Task scheduling and management
* Subagent orchestration
* Context management
* Persistence navigator
* Connect to multiple Pi.Durable instances, local and remote

## Architecture
* SQLite
* Electron app

## Pi.Durable Agents
* Structure
  * A nodejs project
  * Storage (sqlite or json files (part the _durable_ part))
  * Inference provision (model APIs or subs)
  * Extensions & Tools (more javascript)
  * Entrypoint: daemon+socket or stdio
* Maintenance
  * Run as a system process that auto-restarts (the other part the _durable_ part)
  * SSH or IP/TCP access via Tailscale (or similar)
