import test from "node:test";
import assert from "node:assert/strict";
import {
  buildServeArgs,
  checkServeRoute,
  configureTailscaleServe,
  parseServeConfig,
  parseTailscaleIdentity,
} from "./tailscale-serve.js";

const SAMPLE_STATUS = JSON.stringify({
  BackendState: "Running",
  TailscaleIPs: ["100.92.247.99"],
  Self: {
    HostName: "omarchy",
    DNSName: "omarchy.tail1661e1.ts.net.",
  },
});

const SAMPLE_SERVE = JSON.stringify({
  TCP: { "8443": { HTTPS: true } },
  Web: {
    "omarchy.tail1661e1.ts.net:8443": {
      Handlers: { "/": { Proxy: "http://127.0.0.1:2768" } },
    },
  },
});

test("parseTailscaleIdentity extracts MagicDNS name and rejects stopped state", () => {
  const id = parseTailscaleIdentity(SAMPLE_STATUS);
  assert.equal(id.dnsName, "omarchy.tail1661e1.ts.net");
  assert.equal(id.hostName, "omarchy");

  assert.throws(
    () => parseTailscaleIdentity(JSON.stringify({ BackendState: "Stopped" })),
    /not running/i,
  );
});

test("checkServeRoute distinguishes free, match, and conflict", () => {
  const cfg = parseServeConfig(SAMPLE_SERVE);
  assert.equal(
    checkServeRoute(cfg, "omarchy.tail1661e1.ts.net", 7743, "http://127.0.0.1:7743").status,
    "free",
  );
  assert.equal(
    checkServeRoute(cfg, "omarchy.tail1661e1.ts.net", 8443, "http://127.0.0.1:2768").status,
    "match",
  );
  assert.equal(
    checkServeRoute(cfg, "omarchy.tail1661e1.ts.net", 8443, "http://127.0.0.1:7743").status,
    "conflict",
  );

  // Funnel enabled on matching port must still be treated as conflict
  const funnelCfg = parseServeConfig({
    TCP: { "7743": { HTTPS: true } },
    Web: {
      "omarchy.tail1661e1.ts.net:7743": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:7743" } },
      },
    },
    AllowFunnel: { "omarchy.tail1661e1.ts.net:7743": true },
  });
  assert.equal(
    checkServeRoute(funnelCfg, "omarchy.tail1661e1.ts.net", 7743, "http://127.0.0.1:7743")
      .status,
    "conflict",
  );
});

test("buildServeArgs builds non-destructive background HTTPS serve and off args", () => {
  assert.deepEqual(buildServeArgs({ httpsPort: 7743, localPort: 7743 }), [
    "serve",
    "--bg",
    "--https=7743",
    "http://127.0.0.1:7743",
  ]);
  assert.deepEqual(buildServeArgs({ httpsPort: 7743, off: true }), [
    "serve",
    "--https=7743",
    "off",
  ]);
});

test("configureTailscaleServe configures free port, verifies readback, and refuses conflicts", () => {
  const calls = [];
  let state = JSON.parse(SAMPLE_SERVE);
  const exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === "status") return SAMPLE_STATUS;
    if (args[0] === "serve" && args[1] === "status") return JSON.stringify(state);
    if (args[0] === "serve" && args[1] === "--bg") {
      state = {
        TCP: { ...state.TCP, "7743": { HTTPS: true } },
        Web: {
          ...state.Web,
          "omarchy.tail1661e1.ts.net:7743": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:7743" } },
          },
        },
      };
      return "";
    }
    if (args[0] === "serve" && args[2] === "off") {
      delete state.TCP["7743"];
      delete state.Web["omarchy.tail1661e1.ts.net:7743"];
      return "";
    }
    throw new Error("Unexpected command: " + args.join(" "));
  };

  // Conflict on 8443 is refused without calling tailscale serve --bg
  assert.throws(
    () =>
      configureTailscaleServe({ localPort: 7743, httpsPort: 8443, exec }),
    /already in use/i,
  );

  // Configure free port 7743
  const res = configureTailscaleServe({ localPort: 7743, exec });
  assert.equal(res.action, "configured");
  assert.equal(res.url, "https://omarchy.tail1661e1.ts.net:7743");

  // Re-running is idempotent
  const again = configureTailscaleServe({ localPort: 7743, exec });
  assert.equal(again.action, "unchanged");

  // Removing an unrelated route without --force is refused
  assert.throws(
    () =>
      configureTailscaleServe({
        localPort: 7743,
        httpsPort: 8443,
        off: true,
        exec,
      }),
    /refusing to remove/i,
  );

  // Removing our matching route works cleanly
  const removed = configureTailscaleServe({
    localPort: 7743,
    httpsPort: 7743,
    off: true,
    exec,
  });
  assert.equal(removed.action, "removed");
});
