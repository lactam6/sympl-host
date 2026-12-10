// Decides which form the running sympl-host was distributed as, and the command
// Chrome or AI calls after setup.
//
//   source … the git-cloned folder (mcp/cli.js and node_modules). Used in place.
//   bundle … the npm package (a single sympl-host.mjs run with node). npx's
//            temp folder may vanish or move, so copy it to ~/.sympl-host
//   binary … an executable that needs no Node.js (Homebrew, .pkg, Claude Desktop .mcpb)
//
// The form is embedded into process.env.SYMPL_BUILD at build time (scripts/build-dist.mjs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { exists, installDir } from "./context.js";

const BUILD = process.env.SYMPL_BUILD || "source";

function moduleDir() {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

/** Turn a versioned path inside Homebrew's Cellar into a <prefix>/bin path that stays the same across upgrades. */
export function stableBinPath(file, existsFn = exists) {
  const match = /^(.*)[/\\]Cellar[/\\][^/\\]+[/\\][^/\\]+[/\\]bin[/\\]([^/\\]+)$/.exec(file);
  if (match) {
    const stable = path.join(match[1], "bin", match[2]);
    if (existsFn(stable)) return stable;
  }
  return file;
}

function firstExisting(candidates) {
  return candidates.find((dir) => exists(path.join(dir, "writing-sympl-notes", "SKILL.md"))) || "";
}

/** The form and location of what is running now. */
export function currentRuntime(ctx, { kind = BUILD } = {}) {
  if (kind === "binary") {
    const self = ctx.execPath;
    const dir = path.dirname(self);
    return {
      kind,
      self,
      skillsDir: firstExisting([
        path.join(dir, "skills"),
        path.join(dir, "..", "share", "sympl-host", "skills"),
        path.join(dir, "..", "skills"),
      ]),
    };
  }
  if (kind === "bundle") {
    const dir = moduleDir();
    return {
      kind,
      self: path.join(dir, "sympl-host.mjs"),
      skillsDir: firstExisting([path.join(dir, "skills")]),
    };
  }
  // source: from lib/setup/runtime.js up to mcp/
  const mcpDir = path.resolve(moduleDir(), "..", "..");
  return {
    kind: "source",
    self: path.join(mcpDir, "cli.js"),
    skillsDir: firstExisting([
      path.join(mcpDir, "..", "skills"), // lactam6/sympl-host
      path.join(mcpDir, "..", ".opencode", "skills"), // the dev repository
    ]),
  };
}

/** The node location that GUI apps like Claude Desktop can find too. */
export function nodePath(ctx) {
  return stableBinPath(ctx.execPath);
}

function isEphemeral(file) {
  const tmp = os.tmpdir();
  return (
    file.startsWith(tmp) ||
    file.includes(`${path.sep}_npx${path.sep}`) ||
    file.includes(`${path.sep}Claude Extensions${path.sep}`)
  );
}

/**
 * Where things go after setup.
 *   copies: [from, to] pairs (copy the program to ~/.sympl-host)
 *   command(sub): the { command, args } that AI or Chrome calls
 */
export function installPlan(ctx, runtime, { copyBinary = false } = {}) {
  const dir = installDir(ctx);
  const exe = ctx.platform === "win32" ? ".exe" : "";

  if (runtime.kind === "bundle") {
    const target = path.join(dir, "sympl-host.mjs");
    const node = nodePath(ctx);
    return {
      dir,
      target,
      copies: [[runtime.self, target]],
      skillsDir: path.join(dir, "skills"),
      command: (sub) => ({ command: node, args: [target, sub] }),
    };
  }

  if (runtime.kind === "binary") {
    const stable = stableBinPath(runtime.self);
    const copy = copyBinary || isEphemeral(stable);
    const target = copy ? path.join(dir, "bin", `sympl-host${exe}`) : stable;
    return {
      dir,
      target,
      copies: copy ? [[runtime.self, target]] : [],
      skillsDir: copy ? path.join(dir, "skills") : runtime.skillsDir,
      command: (sub) => ({ command: target, args: [sub] }),
    };
  }

  const node = nodePath(ctx);
  return {
    dir,
    target: runtime.self,
    copies: [],
    skillsDir: runtime.skillsDir,
    command: (sub) => ({ command: node, args: [runtime.self, sub] }),
  };
}

/** Skip the copy when the contents are the same (Claude Desktop calls this on every start). */
export function copyIfChanged(from, to) {
  if (path.resolve(from) === path.resolve(to)) return false;
  try {
    const a = fs.readFileSync(from);
    const b = fs.readFileSync(to);
    if (a.equals(b)) return false;
  } catch {
    // catch-ok: if they cannot be compared (the destination does not exist yet), copy. If the source cannot be read, it throws below
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const temp = `${to}.tmp-${process.pid}`;
  fs.copyFileSync(from, temp);
  fs.chmodSync(temp, 0o755);
  fs.renameSync(temp, to);
  return true;
}
