// Register the MCP server with AI clients (Claude Code, Claude Desktop, opencode).
// All use the name "sympl". Do nothing for clients that are not installed.
import fs from "node:fs";
import path from "node:path";

import { exists, readJsonFile, which, writeJsonFile, xdgConfigHome } from "./context.js";

export const SERVER_NAME = "sympl";

// Whether the registration belongs to sympl-host (so uninstall does not remove a different "sympl" the user wrote by hand)
function isOurs(text) {
  return /sympl-host|server\.js|sympl-host\.mjs|cli\.js/.test(text);
}

/* ---------- Claude Code ---------- */

function claudeBin(ctx) {
  return ctx.env.SYMPL_CLAUDE_BIN || which("claude", ctx);
}

const claudeCode = {
  name: "Claude Code",
  detect(ctx) {
    return Boolean(claudeBin(ctx));
  },
  register(ctx, server) {
    const bin = claudeBin(ctx);
    // add fails when the same name exists, so remove it first (it fails if absent, which is fine)
    ctx.run(bin, ["mcp", "remove", SERVER_NAME, "--scope", "user"]);
    const result = ctx.run(bin, [
      "mcp",
      "add",
      "--scope",
      "user",
      SERVER_NAME,
      "--",
      server.command,
      ...server.args,
    ]);
    if (result.error || result.status !== 0) {
      throw new Error(
        (result.stderr || result.stdout || result.error?.message || "claude mcp add に失敗しました").trim()
      );
    }
    return "claude mcp add --scope user（すべてのフォルダで使えます）";
  },
  unregister(ctx) {
    const bin = claudeBin(ctx);
    if (!bin) return false;
    const current = ctx.run(bin, ["mcp", "get", SERVER_NAME]);
    if (current.status !== 0 || !isOurs(`${current.stdout}`)) return false;
    return ctx.run(bin, ["mcp", "remove", SERVER_NAME, "--scope", "user"]).status === 0;
  },
  manual(server) {
    return `claude mcp add --scope user ${SERVER_NAME} -- ${[server.command, ...server.args]
      .map((p) => (/\s/.test(p) ? `"${p}"` : p))
      .join(" ")}`;
  },
};

/* ---------- Claude Desktop ---------- */

export function claudeDesktopConfigPath(ctx) {
  if (ctx.platform === "darwin") {
    return path.join(ctx.home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (ctx.platform === "win32") {
    return path.join(ctx.env.APPDATA || path.join(ctx.home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  }
  return path.join(xdgConfigHome(ctx), "Claude", "claude_desktop_config.json");
}

/** Rewrite part of a JSON config file. If it cannot be read (e.g. contains comments), throw without touching it. */
function editJson(file, edit) {
  let value = {};
  if (exists(file)) {
    try {
      value = readJsonFile(file);
    } catch (error) {
      throw new Error(`${file} を JSON として読めないため、書き換えませんでした（${error.message}）`);
    }
    // Keep the original file only on the first rewrite
    const backup = `${file}.before-sympl-host`;
    if (!exists(backup)) fs.copyFileSync(file, backup);
  }
  const changed = edit(value);
  if (changed !== false) writeJsonFile(file, value);
  return changed;
}

const claudeDesktop = {
  name: "Claude Desktop",
  detect(ctx) {
    return exists(path.dirname(claudeDesktopConfigPath(ctx)));
  },
  register(ctx, server) {
    const file = claudeDesktopConfigPath(ctx);
    editJson(file, (config) => {
      config.mcpServers = { ...(config.mcpServers || {}) };
      config.mcpServers[SERVER_NAME] = { command: server.command, args: server.args };
    });
    return `${file}（Claude Desktop を再起動すると使えます）`;
  },
  unregister(ctx) {
    const file = claudeDesktopConfigPath(ctx);
    if (!exists(file)) return false;
    return editJson(file, (config) => {
      const entry = config.mcpServers?.[SERVER_NAME];
      if (!entry || !isOurs(JSON.stringify(entry))) return false;
      delete config.mcpServers[SERVER_NAME];
      return true;
    });
  },
  manual(server) {
    return JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: server.command, args: server.args } } }, null, 2);
  },
};

/* ---------- opencode ---------- */

function opencodeDir(ctx) {
  return path.join(xdgConfigHome(ctx), "opencode");
}

export function opencodeConfigPath(ctx) {
  const dir = opencodeDir(ctx);
  for (const name of ["opencode.json", "opencode.jsonc", "config.json"]) {
    if (exists(path.join(dir, name))) return path.join(dir, name);
  }
  return path.join(dir, "opencode.json");
}

const opencode = {
  name: "opencode",
  detect(ctx) {
    return exists(opencodeDir(ctx)) || Boolean(which("opencode", ctx));
  },
  register(ctx, server) {
    const file = opencodeConfigPath(ctx);
    editJson(file, (config) => {
      if (!exists(file)) config.$schema = "https://opencode.ai/config.json";
      config.mcp = { ...(config.mcp || {}) };
      config.mcp[SERVER_NAME] = {
        type: "local",
        command: [server.command, ...server.args],
        enabled: true,
      };
    });
    return file;
  },
  unregister(ctx) {
    const file = opencodeConfigPath(ctx);
    if (!exists(file)) return false;
    return editJson(file, (config) => {
      const entry = config.mcp?.[SERVER_NAME];
      if (!entry || !isOurs(JSON.stringify(entry))) return false;
      delete config.mcp[SERVER_NAME];
      return true;
    });
  },
  manual(server) {
    return JSON.stringify(
      { mcp: { [SERVER_NAME]: { type: "local", command: [server.command, ...server.args], enabled: true } } },
      null,
      2
    );
  },
};

export const CLIENTS = [claudeCode, claudeDesktop, opencode];

/**
 * Register with the clients that are installed.
 * Returns [{ name, status: "registered" | "failed" | "absent", detail, manual }].
 */
export function registerClients(ctx, server) {
  return CLIENTS.map((client) => {
    if (!client.detect(ctx)) return { name: client.name, status: "absent" };
    try {
      return { name: client.name, status: "registered", detail: client.register(ctx, server) };
    } catch (error) {
      return { name: client.name, status: "failed", detail: error.message, manual: client.manual(server) };
    }
  });
}

export function unregisterClients(ctx) {
  return CLIENTS.map((client) => {
    try {
      return { name: client.name, removed: Boolean(client.unregister(ctx)) };
    } catch (error) {
      return { name: client.name, removed: false, detail: error.message };
    }
  });
}

export function manualSnippets(server) {
  return CLIENTS.map((client) => ({ name: client.name, text: client.manual(server) }));
}
