import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const staticDir = resolve(import.meta.dirname);

function readFlag(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : null;
}

const port = Number(readFlag("--port") || process.env.PORT || 7743);
const host = readFlag("--host") || process.env.HOST || "127.0.0.1";

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("Invalid port:", port);
  process.exit(1);
}

const server = createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method not allowed");
    return;
  }
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
  const filePath = resolve(staticDir, rel);
  if (
    (filePath === staticDir || filePath.startsWith(staticDir + sep)) &&
    existsSync(filePath)
  ) {
    try {
      const st = statSync(filePath);
      if (st.isFile()) {
        const ext = extname(filePath).toLowerCase();
        const data = readFileSync(filePath);
        res.writeHead(200, {
          "Content-Type": MIME[ext] || "application/octet-stream",
          "Content-Length": data.length,
          "Cache-Control":
            ext === ".html" || ext === ".js" || ext === ".css"
              ? "no-cache"
              : "public, max-age=3600",
        });
        if (req.method === "HEAD") res.end();
        else res.end(data);
        return;
      }
    } catch {}
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

server.listen(port, host, () => {
  console.log(`Pi.Durable Mobile PWA listening on http://${host}:${port}`);
});

const shutdown = () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
