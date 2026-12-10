// Collects the machine information setup touches (OS, home, environment variables, command execution).
// In tests, home and PATH are swapped for a temp folder so nothing real is touched.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function createContext(overrides = {}) {
  const env = overrides.env ?? process.env;
  return {
    platform: overrides.platform ?? process.platform,
    home: overrides.home ?? os.homedir(),
    env,
    execPath: overrides.execPath ?? process.execPath,
    run:
      overrides.run ??
      ((command, args, options = {}) =>
        spawnSync(command, args, {
          encoding: "utf8",
          env,
          // On Windows, claude is claude.cmd, so let it be found through the shell
          shell: (overrides.platform ?? process.platform) === "win32",
          ...options,
        })),
  };
}

/** The folder where setup puts the program and registration files. Can be changed with SYMPL_HOST_HOME. */
export function installDir(ctx) {
  return ctx.env.SYMPL_HOST_HOME
    ? path.resolve(ctx.env.SYMPL_HOST_HOME)
    : path.join(ctx.home, ".sympl-host");
}

/** XDG_CONFIG_HOME or ~/.config. opencode uses this even on macOS. */
export function xdgConfigHome(ctx) {
  return ctx.env.XDG_CONFIG_HOME || path.join(ctx.home, ".config");
}

/** The location of a command in PATH. "" if not found. */
export function which(name, ctx) {
  const dirs = (ctx.env.PATH || ctx.env.Path || "").split(ctx.platform === "win32" ? ";" : ":");
  const exts =
    ctx.platform === "win32"
      ? (ctx.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").map((e) => e.toLowerCase())
      : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // catch-ok: not there, try the next candidate
      }
    }
  }
  return "";
}

export function exists(file) {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

export function readJsonFile(file) {
  const text = fs.readFileSync(file, "utf8");
  return text.trim() ? JSON.parse(text) : {};
}

/** Write to a temp file, then replace (so an interrupted write leaves no broken JSON). */
export function writeFileAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text, "utf8");
  if (mode !== undefined) fs.chmodSync(temp, mode);
  fs.renameSync(temp, file);
}

export function writeJsonFile(file, value, mode) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}
