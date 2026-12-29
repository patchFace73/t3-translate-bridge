#!/usr/bin/env node
// Standalone local HTTP RPC daemon for t3-translate-bridge.
// Required when Windows T3 Code runs with WSL backend enabled (where t3code-extensions
// does not load entries.server), and usable as a local OMP translation bridge on any OS.

import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createTranslateService } from "../server.mjs";

const ALLOWED_METHODS = new Set([
  "getProviders",
  "upsertProvider",
  "deleteProvider",
  "importFromOmp",
  "getOmpProviders",
  "translatePrompt",
  "translateReply",
  "lookupPrompt",
  "testProvider",
  "getCacheStats",
  "clearCache",
]);

const MAX_BODY_BYTES = 512 * 1024;
const CLIENT_HEADER = "x-t3tb-client";

/**
 * Strictly allow only local loopback / T3 desktop origins.
 * Explicitly rejects `Origin: null` (sandboxed iframe CSRF bypass vector).
 */
export function isAllowedOrigin(origin) {
  if (!origin) return true; // Non-browser direct local callers (curl / Node tests)
  const trimmed = String(origin).trim();
  if (!trimmed || trimmed === "null") return false;
  return (
    /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(trimmed) ||
    /^file:\/\/$/i.test(trimmed) ||
    /^t3code(?:-dev)?:\/\/app$/i.test(trimmed)
  );
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-T3TB-Client, X-T3TB-Token");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        req.pause?.();
        const err = new Error("Request body too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          const err = new Error("JSON body must be an object");
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function createBridgeHttpServer({
  host = "127.0.0.1",
  port = 18923,
  dataDir = path.join(os.homedir(), ".t3", "userdata", "t3-translate-bridge-daemon"),
  authToken = process.env.T3TB_TOKEN || "",
  service = null,
  log = (...args) => console.log("[t3tb-daemon]", ...args),
} = {}) {
  const svc = service || createTranslateService({ dataDir, log });
  const ownsService = !service;

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin !== undefined && !isAllowedOrigin(origin)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Forbidden origin" }));
      return;
    }

    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || "/", "http://localhost");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Invalid request URL" }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, service: "t3-translate-bridge-daemon", pid: process.pid }));
      return;
    }

    const rpcMatch = reqUrl.pathname.match(/^\/rpc\/([A-Za-z][\w.-]{0,63})$/);
    if (req.method === "POST" && rpcMatch) {
      // Enforce JSON Content-Type + custom client header to block simple-request CSRF from any browser tab
      const contentType = String(req.headers["content-type"] || "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        res.writeHead(415, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Content-Type must be application/json" }));
        return;
      }
      if (req.headers[CLIENT_HEADER] !== "1") {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Missing required X-T3TB-Client header" }));
        return;
      }
      if (authToken && req.headers["x-t3tb-token"] !== authToken) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Invalid bridge token" }));
        return;
      }

      const method = rpcMatch[1];
      if (!ALLOWED_METHODS.has(method)) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: `Unknown RPC method: ${method}` }));
        return;
      }
      try {
        const body = await readJsonBody(req);
        const result = await svc[method](body);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
        const message = err instanceof Error ? err.message : String(err ?? "Unknown error");
        const headers = { "Content-Type": "application/json; charset=utf-8" };
        if (statusCode === 413) {
          headers.Connection = "close";
          res.once("finish", () => req.destroy());
        }
        res.writeHead(statusCode, headers);
        res.end(JSON.stringify({ ok: false, error: message }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === "object" && addr ? addr.port : port });
        });
      });
    },
    async close() {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      if (ownsService) await svc.dispose();
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.T3TB_PORT || 18923);
  const host = process.env.T3TB_HOST || "127.0.0.1";
  const daemon = createBridgeHttpServer({ host, port });
  daemon
    .start()
    .then((info) => {
      const hostFmt = info.host.includes(":") && !info.host.startsWith("[") ? `[${info.host}]` : info.host;
      console.log(`[t3tb-daemon] listening on http://${hostFmt}:${info.port} (translate bridge ready)`);
    })
    .catch((err) => {
      console.error("[t3tb-daemon] failed to start:", err.message);
      process.exit(1);
    });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      void daemon.close().then(() => process.exit(0));
    });
  }
}
