import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_FILE = "config.json";

// Also read the old YAML Notes name (the "legacy name compatibility" section
// of docs/decisions/2026-12-06-sympl-pr1-saving.md). The new name wins; the old name is used only when the new one has nothing.
const ENV = {
  vault: ["SYMPL_VAULT", "YAML_NOTES_VAULT"],
  configDir: ["SYMPL_CONFIG_DIR", "YAML_NOTES_CONFIG_DIR"],
};

/** The first non-empty value among names, or "". */
export function envValue(names, env = process.env) {
  for (const name of names) {
    if (env[name]) return env[name];
  }
  return "";
}

function platformConfigDir(name, { env, home, platform }) {
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", name.mac);
  }
  if (platform === "win32") {
    return path.join(env.APPDATA || home, name.mac);
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), name.linux);
}

function context(options = {}) {
  return {
    env: options.env ?? process.env,
    home: options.home ?? os.homedir(),
    platform: options.platform ?? process.platform,
    exists: options.exists ?? fs.existsSync,
  };
}

/** Where config.json is written. */
export function configDir(options) {
  const ctx = context(options);
  const fromEnv = envValue(ENV.configDir, ctx.env);
  if (fromEnv) return path.resolve(fromEnv);
  return platformConfigDir({ mac: "Sympl", linux: "sympl" }, ctx);
}

/** The config folder of the old name, read when the new one has no config. */
export function legacyConfigDir(options) {
  const ctx = context(options);
  if (envValue(ENV.configDir, ctx.env)) return null;
  return platformConfigDir({ mac: "YAML Notes", linux: "yaml-notes" }, ctx);
}

/**
 * The default vault: ~/Documents/Sympl. An existing ~/Documents/YAML Notes
 * is kept when there is no Sympl folder yet, so notes do not seem to vanish.
 */
export function defaultVaultPath(options) {
  const ctx = context(options);
  const current = path.join(ctx.home, "Documents", "Sympl");
  const legacy = path.join(ctx.home, "Documents", "YAML Notes");
  if (!ctx.exists(current) && ctx.exists(legacy)) return legacy;
  return current;
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export function readConfig(options) {
  const current = readJson(path.join(configDir(options), CONFIG_FILE));
  if (current) return current;
  const legacy = legacyConfigDir(options);
  return (legacy && readJson(path.join(legacy, CONFIG_FILE))) || {};
}

export function writeConfig(patch, options) {
  const dir = configDir(options);
  fs.mkdirSync(dir, { recursive: true });
  const next = { ...readConfig(options), ...patch };
  const file = path.join(dir, CONFIG_FILE);
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(temp, file);
  return next;
}

export function resolveVaultPath(options) {
  const ctx = context(options);
  const fromEnv = envValue(ENV.vault, ctx.env);
  if (fromEnv) return path.resolve(fromEnv);
  const config = readConfig(options);
  if (typeof config.vaultPath === "string" && config.vaultPath.trim()) {
    return path.resolve(config.vaultPath);
  }
  return defaultVaultPath(options);
}

export function nativeHostManifestPath({
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (platform === "darwin") {
    return path.join(
      home,
      "Library",
      "Application Support",
      "Google",
      "Chrome",
      "NativeMessagingHosts"
    );
  }
  if (platform === "win32") {
    return null;
  }
  return path.join(home, ".config", "google-chrome", "NativeMessagingHosts");
}
