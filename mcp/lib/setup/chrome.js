// Register the native messaging host with Chrome (and Chromium-based browsers).
// On macOS and Linux, put a JSON file in each browser's folder; on Windows, write
// the JSON location to the registry. Chrome reads this registration every time an
// extension connects, so there is no need to reinstall the extension or restart Chrome after registering.
import fs from "node:fs";
import path from "node:path";

import { exists, installDir, writeFileAtomic, writeJsonFile } from "./context.js";

export const HOST_NAME = "io.github.lactam6.sympl";

// Sympl from the Chrome Web Store. The store ID is fixed per listing and does not change across versions
export const STORE_EXTENSION_ID = "pfbddaaongacnhaglbjgddahlojgjkif";
// dist/sympl built by npm run dist in the dev repository (the manifest contains the key)
export const LOCAL_BUILD_EXTENSION_ID = "idlfakdfgcogclkokoeanmdelegfpkjp";
export const DEFAULT_EXTENSION_IDS = [STORE_EXTENSION_ID, LOCAL_BUILD_EXTENSION_ID];

const ID_PATTERN = /^[a-p]{32}$/;
const ORIGIN_PATTERN = /^chrome-extension:\/\/[a-p]{32}\/$/;

export function isExtensionId(value) {
  return ID_PATTERN.test(value);
}

/**
 * Chromium-based browsers. profile is the user data folder (used to detect
 * installation and to find the ID of a locally loaded Sympl), hostDir is where
 * the registration JSON goes, and regKey is the Windows registration target.
 */
export function browsers(ctx) {
  const { home, env, platform } = ctx;
  if (platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    return [
      ["Google Chrome", "Google/Chrome"],
      ["Google Chrome Beta", "Google/Chrome Beta"],
      ["Google Chrome Canary", "Google/Chrome Canary"],
      ["Chromium", "Chromium"],
      ["Brave", "BraveSoftware/Brave-Browser"],
      ["Microsoft Edge", "Microsoft Edge"],
    ].map(([name, dir]) => ({
      name,
      profile: path.join(base, dir),
      hostDir: path.join(base, dir, "NativeMessagingHosts"),
    }));
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    // Brave reads Chrome's registry registration
    return [
      ["Google Chrome", "Google/Chrome/User Data", "Google\\Chrome"],
      ["Chromium", "Chromium/User Data", "Chromium"],
      ["Brave", "BraveSoftware/Brave-Browser/User Data", "Google\\Chrome"],
      ["Microsoft Edge", "Microsoft/Edge/User Data", "Microsoft\\Edge"],
    ].map(([name, dir, key]) => ({
      name,
      profile: path.join(local, dir),
      regKey: `HKCU\\Software\\${key}\\NativeMessagingHosts\\${HOST_NAME}`,
    }));
  }
  const config = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return [
    ["Google Chrome", "google-chrome"],
    ["Google Chrome Beta", "google-chrome-beta"],
    ["Google Chrome Dev", "google-chrome-unstable"],
    ["Chromium", "chromium"],
    ["Brave", "BraveSoftware/Brave-Browser"],
    ["Microsoft Edge", "microsoft-edge"],
  ].map(([name, dir]) => ({
    name,
    profile: path.join(config, dir),
    hostDir: path.join(config, dir, "NativeMessagingHosts"),
  }));
}

/** Browsers to register. Chrome is registered even if it has never been started; the others only if installed. */
export function targetBrowsers(ctx) {
  return browsers(ctx).filter((b, i) => i === 0 || exists(b.profile));
}

function profileDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && (e.name === "Default" || e.name.startsWith("Profile ")))
      .map((e) => path.join(root, e.name));
  } catch {
    return [];
  }
}

/**
 * IDs of Sympl loaded via "Load unpacked extension".
 * A loaded folder is treated as Sympl when it contains vault-client.js and its manifest requests nativeMessaging.
 */
export function findUnpackedSymplIds(ctx) {
  const ids = new Set();
  for (const browser of browsers(ctx)) {
    for (const profile of profileDirs(browser.profile)) {
      for (const name of ["Secure Preferences", "Preferences"]) {
        let settings;
        try {
          settings = JSON.parse(fs.readFileSync(path.join(profile, name), "utf8"))?.extensions?.settings;
        } catch {
          continue;
        }
        if (!settings || typeof settings !== "object") continue;
        for (const [id, setting] of Object.entries(settings)) {
          if (!isExtensionId(id) || typeof setting?.path !== "string") continue;
          if (!path.isAbsolute(setting.path)) continue; // store-installed extensions have a relative path
          if (!exists(path.join(setting.path, "vault-client.js"))) continue;
          try {
            const manifest = JSON.parse(fs.readFileSync(path.join(setting.path, "manifest.json"), "utf8"));
            if (manifest?.permissions?.includes("nativeMessaging")) ids.add(id);
          } catch {
            // catch-ok: skip entries whose manifest cannot be read
          }
        }
      }
    }
  }
  return [...ids];
}

export function readAllowedOrigins(file) {
  try {
    const origins = JSON.parse(fs.readFileSync(file, "utf8")).allowed_origins;
    return Array.isArray(origins) ? origins.filter((o) => ORIGIN_PATTERN.test(o)) : [];
  } catch {
    return [];
  }
}

export function mergeOrigins(existing, ids) {
  return [...new Set([...existing, ...ids.map((id) => `chrome-extension://${id}/`)])];
}

/** The program Chrome launches. Chrome calls it with extra arguments, so pass "native-host" as an argument. */
export function writeHostLauncher(ctx, { command, args }) {
  const dir = installDir(ctx);
  if (ctx.platform === "win32") {
    const file = path.join(dir, "native-host.bat");
    const quoted = [command, ...args].map((part) => `"${part}"`).join(" ");
    writeFileAtomic(file, `@echo off\r\n${quoted} %*\r\n`);
    return file;
  }
  const file = path.join(dir, "native-host");
  const quote = (part) => `'${String(part).replace(/'/g, `'\\''`)}'`;
  writeFileAtomic(file, `#!/bin/sh\nexec ${[command, ...args].map(quote).join(" ")} "$@"\n`, 0o755);
  return file;
}

function manifestFor(launcher, origins) {
  return {
    name: HOST_NAME,
    description: "Sympl native messaging host",
    path: launcher,
    type: "stdio",
    allowed_origins: origins,
  };
}

/**
 * Write the registration. Keep allowed_origins from an existing registration (so both the dev and store builds work).
 * userDataDirs: the folder when Chrome is started with --user-data-dir.
 * Returns [{ browser, file }].
 */
export function registerHost(ctx, { launcher, extensionIds, userDataDirs = [] }) {
  const written = [];

  if (ctx.platform === "win32") {
    const file = path.join(installDir(ctx), `${HOST_NAME}.json`);
    const origins = mergeOrigins(readAllowedOrigins(file), extensionIds);
    writeJsonFile(file, manifestFor(launcher, origins));
    for (const browser of targetBrowsers(ctx)) {
      const result = ctx.run("reg", ["add", browser.regKey, "/ve", "/t", "REG_SZ", "/d", file, "/f"], {
        shell: false,
      });
      if (result.status === 0) written.push({ browser: browser.name, file: browser.regKey, origins });
    }
    return written;
  }

  const dirs = [
    ...targetBrowsers(ctx).map((b) => [b.name, b.hostDir]),
    ...userDataDirs.map((d) => [d, path.join(path.resolve(d), "NativeMessagingHosts")]),
  ];
  for (const [browser, dir] of dirs) {
    const file = path.join(dir, `${HOST_NAME}.json`);
    const origins = mergeOrigins(readAllowedOrigins(file), extensionIds);
    writeJsonFile(file, manifestFor(launcher, origins), 0o644);
    written.push({ browser, file, origins });
  }
  return written;
}

/** The list of registrations (for status). */
export function registeredHosts(ctx) {
  if (ctx.platform === "win32") {
    const file = path.join(installDir(ctx), `${HOST_NAME}.json`);
    if (!exists(file)) return [];
    return [{ browser: "Windows", file, origins: readAllowedOrigins(file), path: readLauncher(file) }];
  }
  return browsers(ctx)
    .map((b) => ({ browser: b.name, file: path.join(b.hostDir, `${HOST_NAME}.json`) }))
    .filter((entry) => exists(entry.file))
    .map((entry) => ({ ...entry, origins: readAllowedOrigins(entry.file), path: readLauncher(entry.file) }));
}

function readLauncher(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).path || "";
  } catch {
    return "";
  }
}

/** Remove the registrations. Returns the list of removed items. */
export function unregisterHost(ctx) {
  const removed = [];
  if (ctx.platform === "win32") {
    for (const browser of browsers(ctx)) {
      const result = ctx.run("reg", ["delete", browser.regKey, "/f"], { shell: false });
      if (result.status === 0) removed.push(browser.regKey);
    }
    return [...new Set(removed)];
  }
  for (const browser of browsers(ctx)) {
    const file = path.join(browser.hostDir, `${HOST_NAME}.json`);
    if (exists(file)) {
      fs.rmSync(file, { force: true });
      removed.push(file);
    }
  }
  return removed;
}
