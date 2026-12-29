// Native Electron Main Process hook for t3-translate-bridge.
// Loaded from apps/desktop/dist-electron/boot.cjs inside official T3 Code's app.asar.
// Runs translation engine natively via Electron IPC (zero external daemon, zero t3code-extensions).
"use strict";

if (!global.__t3tbMainHookInstalled) {
  const electron = require("electron");
  // Guard against ELECTRON_RUN_AS_NODE=1 where require("electron") returns the executable path string
  if (!electron || typeof electron !== "object" || !electron.app || !electron.ipcMain) {
    return;
  }
  global.__t3tbMainHookInstalled = true;

  const fs = require("node:fs");
  const path = require("node:path");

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

  function isAllowedAppUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      if (u.protocol === "t3code:" || u.protocol === "t3code-dev:") {
        return !u.hostname || u.hostname.toLowerCase() === "app";
      }
      if (u.protocol === "http:" || u.protocol === "https:") {
        const h = u.hostname.toLowerCase();
        return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
      }
      return false;
    } catch {
      return false;
    }
  }

  function hasAllowedPreload(wc) {
    if (!wc || typeof wc.getLastWebPreferences !== "function") return true;
    try {
      const prefs = wc.getLastWebPreferences();
      if (!prefs || typeof prefs !== "object") return true;
      if ("preload" in prefs) {
        if (typeof prefs.preload !== "string" || !prefs.preload) return false;
        return path.basename(prefs.preload).toLowerCase() === "preload.cjs";
      }
      return true;
    } catch {
      return true;
    }
  }

  let serviceInstance = null;
  let rendererBundleCache = null;

  function getService() {
    if (serviceInstance) return serviceInstance;
    const { createTranslateService } = require("./server.cjs");
    const dataDir = path.join(electron.app.getPath("userData"), "t3-translate-bridge");
    serviceInstance = createTranslateService({
      dataDir,
      log: (...args) => {
        try {
          console.info("[t3-translate-bridge]", ...args);
        } catch {
          // Ignore broken stdio pipes
        }
      },
    });
    return serviceInstance;
  }

  function getRendererBundle() {
    if (typeof rendererBundleCache === "string") return rendererBundleCache;
    const bundlePath = path.join(__dirname, "renderer-bundle.js");
    rendererBundleCache = fs.readFileSync(bundlePath, "utf8");
    return rendererBundleCache;
  }

  function attachRendererInjection(wc) {
    if (!wc || typeof wc.getType !== "function") return;
    if (wc.getType() !== "window") return;
    if (!hasAllowedPreload(wc)) return;

    const inject = () => {
      if (wc.isDestroyed()) return;
      if (!hasAllowedPreload(wc)) return;
      const url = typeof wc.getURL === "function" ? wc.getURL() : "";
      if (!isAllowedAppUrl(url)) return;
      try {
        const src = getRendererBundle();
        wc.executeJavaScript(src, true).catch((err) => {
          console.error("[t3-translate-bridge] renderer injection failed:", err?.message || err);
        });
      } catch (err) {
        console.error("[t3-translate-bridge] failed to load renderer bundle:", err?.message || err);
      }
    };

    wc.on("dom-ready", inject);
  }

  electron.ipcMain.handle("t3tb:rpc", async (event, payload) => {
    if (event?.senderFrame && event?.sender?.mainFrame && event.senderFrame !== event.sender.mainFrame) {
      throw new Error("t3-translate-bridge: rejected RPC from subframe");
    }
    if (event?.sender && !hasAllowedPreload(event.sender)) {
      throw new Error("t3-translate-bridge: rejected RPC from non-app preload");
    }
    const senderUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || "";
    if (!isAllowedAppUrl(senderUrl)) {
      throw new Error(`t3-translate-bridge: rejected RPC from untrusted origin (${senderUrl || "unknown"})`);
    }
    const method = typeof payload?.method === "string" ? payload.method : "";
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(`t3-translate-bridge: unknown RPC method "${method}"`);
    }
    const svc = getService();
    return svc[method](payload?.data ?? {});
  });

  electron.app.on("web-contents-created", (_event, wc) => {
    attachRendererInjection(wc);
  });

  electron.app.on("before-quit", () => {
    if (!serviceInstance) return;
    if (typeof serviceInstance.disposeSync === "function") {
      serviceInstance.disposeSync();
    } else if (typeof serviceInstance.dispose === "function") {
      void serviceInstance.dispose();
    }
  });
}
