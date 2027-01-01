import { execFile, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function defaultExec(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 3000,
  });
}

function defaultExecAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { encoding: "utf8", timeout: 3000 },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });
}

export function validatePort(raw, label = "port") {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid ${label}: "${raw}" (expected integer 1..65535)`);
  }
  return n;
}

export function parseTailscaleIdentity(rawJson) {
  const data = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  if (!data || data.BackendState !== "Running") {
    throw new Error(
      `Tailscale is not running (BackendState=${data?.BackendState || "unknown"}). Run "tailscale up" first.`,
    );
  }
  const dnsName = String(data.Self?.DNSName || "").replace(/\.$/, "");
  if (!dnsName) {
    throw new Error("Tailscale node has no MagicDNS name. Enable MagicDNS in your tailnet.");
  }
  return {
    dnsName,
    hostName: data.Self?.HostName || dnsName.split(".")[0],
    tailscaleIps: data.TailscaleIPs || data.Self?.TailscaleIPs || [],
  };
}

export function parseServeConfig(rawJson) {
  if (!rawJson || !String(rawJson).trim()) {
    return { TCP: {}, Web: {}, AllowFunnel: {} };
  }
  const data = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  return {
    TCP: data?.TCP && typeof data.TCP === "object" ? data.TCP : {},
    Web: data?.Web && typeof data.Web === "object" ? data.Web : {},
    AllowFunnel:
      data?.AllowFunnel && typeof data.AllowFunnel === "object"
        ? data.AllowFunnel
        : {},
  };
}

export function checkServeRoute(serveConfig, dnsName, httpsPort, targetUrl) {
  const portKey = String(httpsPort);
  const webKey = `${dnsName}:${httpsPort}`;
  const webEntry = serveConfig.Web?.[webKey];
  const tcpEntry = serveConfig.TCP?.[portKey];
  const funnelEnabled = Boolean(serveConfig.AllowFunnel?.[webKey]);

  if (!webEntry && !tcpEntry && !funnelEnabled) {
    return { status: "free", existing: null };
  }

  if (funnelEnabled) {
    return {
      status: "conflict",
      existing: `Tailscale Funnel is enabled on ${webKey}`,
    };
  }

  const rootProxy = webEntry?.Handlers?.["/"]?.Proxy || null;
  const handlerKeys = Object.keys(webEntry?.Handlers || {});
  if (
    rootProxy === targetUrl &&
    handlerKeys.length === 1 &&
    tcpEntry?.HTTPS === true
  ) {
    return { status: "match", existing: rootProxy };
  }

  return {
    status: "conflict",
    existing: rootProxy || JSON.stringify(webEntry || tcpEntry),
  };
}

export function buildServeArgs({ httpsPort, localPort, off = false }) {
  const hp = validatePort(httpsPort, "httpsPort");
  if (off) {
    return ["serve", `--https=${hp}`, "off"];
  }
  const lp = validatePort(localPort, "localPort");
  return ["serve", "--bg", `--https=${hp}`, `http://127.0.0.1:${lp}`];
}

function extractTailscaleRoutes(identity, serve) {
  const routes = [];
  const prefix = `${identity.dnsName}:`;
  for (const [webKey, webEntry] of Object.entries(serve.Web || {})) {
    if (!webKey.startsWith(prefix)) continue;
    const portStr = webKey.slice(prefix.length);
    const httpsPort = Number(portStr);
    if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) {
      continue;
    }
    if (serve.AllowFunnel?.[webKey]) continue;
    if (serve.TCP?.[portStr]?.HTTPS !== true) continue;
    const handlerKeys = Object.keys(webEntry?.Handlers || {});
    const targetUrl = webEntry?.Handlers?.["/"]?.Proxy || null;
    if (!targetUrl || handlerKeys.length !== 1) continue;
    let localPort = null;
    let localHost = null;
    try {
      const u = new URL(targetUrl);
      const rawHost = u.hostname.replace(/^\[|\]$/g, "");
      if (
        u.protocol === "http:" &&
        (rawHost === "127.0.0.1" || rawHost === "localhost" || rawHost === "::1")
      ) {
        localHost = rawHost;
        localPort = Number(u.port || 80);
      }
    } catch {}
    const httpsUrl =
      httpsPort === 443
        ? `https://${identity.dnsName}`
        : `https://${identity.dnsName}:${httpsPort}`;
    routes.push({
      httpsUrl,
      httpsPort,
      targetUrl,
      localHost,
      localPort,
    });
  }
  return routes;
}

export function discoverTailscaleState(exec = defaultExec) {
  try {
    const identity = parseTailscaleIdentity(
      exec("tailscale", ["status", "--self", "--json"]),
    );
    const serve = parseServeConfig(
      exec("tailscale", ["serve", "status", "--json"]),
    );
    return {
      running: true,
      dnsName: identity.dnsName,
      routes: extractTailscaleRoutes(identity, serve),
    };
  } catch {
    return {
      running: false,
      dnsName: null,
      routes: [],
    };
  }
}

export async function discoverTailscaleStateAsync(
  execAsync = defaultExecAsync,
) {
  try {
    const [statusRaw, serveRaw] = await Promise.all([
      execAsync("tailscale", ["status", "--self", "--json"]),
      execAsync("tailscale", ["serve", "status", "--json"]),
    ]);
    const identity = parseTailscaleIdentity(statusRaw);
    const serve = parseServeConfig(serveRaw);
    return {
      running: true,
      dnsName: identity.dnsName,
      routes: extractTailscaleRoutes(identity, serve),
    };
  } catch {
    return {
      running: false,
      dnsName: null,
      routes: [],
    };
  }
}

export function configureTailscaleServe({
  localPort = 7743,
  httpsPort = localPort,
  off = false,
  force = false,
  dryRun = false,
  exec = defaultExec,
} = {}) {
  const hp = validatePort(httpsPort, "httpsPort");
  const lp = validatePort(localPort, "localPort");
  const identity = parseTailscaleIdentity(
    exec("tailscale", ["status", "--self", "--json"]),
  );
  const before = parseServeConfig(
    exec("tailscale", ["serve", "status", "--json"]),
  );
  const localUrl = `http://127.0.0.1:${lp}`;
  const url =
    hp === 443
      ? `https://${identity.dnsName}`
      : `https://${identity.dnsName}:${hp}`;
  const args = buildServeArgs({ httpsPort: hp, localPort: lp, off });

  if (off) {
    const check = checkServeRoute(before, identity.dnsName, hp, localUrl);
    if (check.status === "free") {
      return {
        action: "noop",
        url,
        httpsPort: hp,
        localPort: lp,
        command: ["tailscale", ...args].join(" "),
      };
    }
    if (check.status === "conflict" && !force) {
      throw new Error(
        `Refusing to remove Tailscale Serve route on port ${hp}: it points to ${check.existing}, not ${localUrl}. Pass --force to override.`,
      );
    }
    if (!dryRun) {
      exec("tailscale", args);
    }
    return {
      action: dryRun ? "dry-run" : "removed",
      url,
      httpsPort: hp,
      localPort: lp,
      command: ["tailscale", ...args].join(" "),
    };
  }

  const check = checkServeRoute(before, identity.dnsName, hp, localUrl);
  if (check.status === "conflict") {
    throw new Error(
      `Tailscale Serve port ${hp} on ${identity.dnsName} is already in use (${check.existing}). Choose another port with --https-port <port>.`,
    );
  }
  if (check.status === "match") {
    return {
      action: "unchanged",
      url,
      localUrl,
      httpsPort: hp,
      localPort: lp,
      command: ["tailscale", ...args].join(" "),
      teardown: `tailscale serve --https=${hp} off`,
    };
  }

  if (!dryRun) {
    exec("tailscale", args);
    const after = parseServeConfig(
      exec("tailscale", ["serve", "status", "--json"]),
    );
    const verify = checkServeRoute(after, identity.dnsName, hp, localUrl);
    if (verify.status !== "match") {
      throw new Error(
        `Tailscale Serve route verification failed for ${url} -> ${localUrl}`,
      );
    }
  }

  return {
    action: dryRun ? "dry-run" : "configured",
    url,
    localUrl,
    httpsPort: hp,
    localPort: lp,
    command: ["tailscale", ...args].join(" "),
    teardown: `tailscale serve --https=${hp} off`,
  };
}

function readFlag(argv, name) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : null;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Usage: node tailscale-serve.js [options]

Expose a local loopback port (mobile PWA or Pi.Durable agent HTTP/SSE bridge)
to your tailnet via Tailscale Serve HTTPS, without modifying unrelated routes.

Options:
  --port <n>         Local 127.0.0.1 port to proxy (default: 7743)
  --https-port <n>   Tailscale HTTPS port (default: same as --port)
  --off              Remove the Serve route for --https-port
  --dry-run          Check for conflicts and print command without applying
`);
    process.exit(0);
  }
  const localPort = Number(readFlag(argv, "--port") || 7743);
  const httpsPort = Number(readFlag(argv, "--https-port") || localPort);
  const off = argv.includes("--off");
  const force = argv.includes("--force");
  const dryRun = argv.includes("--dry-run");
  try {
    const res = configureTailscaleServe({
      localPort,
      httpsPort,
      off,
      force,
      dryRun,
    });
    console.log(JSON.stringify(res, null, 2));
  } catch (e) {
    console.error("Error:", e.message);
    process.exit(1);
  }
}
