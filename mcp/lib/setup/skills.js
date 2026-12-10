// Copy skills (how to write YAML notes, how to import material) into AI skill folders.
// Put a marker file in each copied folder; the next setup replaces only the marked ones.
// Never touch a same-named folder (or link) the user placed themselves.
import fs from "node:fs";
import path from "node:path";

import { exists, which, xdgConfigHome } from "./context.js";

const MARKER = ".installed-by-sympl-host";

export function skillNames(sourceDir) {
  if (!sourceDir) return [];
  try {
    return fs
      .readdirSync(sourceDir, { withFileTypes: true })
      // The dev repository's .opencode/skills also has skills unrelated to Sympl, so filter by name
      .filter((e) => e.isDirectory() && e.name.includes("sympl") && exists(path.join(sourceDir, e.name, "SKILL.md")))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Clients that can hold skills, and their folders. */
export function skillTargets(ctx) {
  const targets = [];
  const claudeDir = path.join(ctx.home, ".claude");
  if (exists(claudeDir) || which("claude", ctx) || ctx.env.SYMPL_CLAUDE_BIN) {
    targets.push({ name: "Claude Code", dir: path.join(claudeDir, "skills") });
  }
  const opencodeDir = path.join(xdgConfigHome(ctx), "opencode");
  if (exists(opencodeDir) || which("opencode", ctx)) {
    targets.push({ name: "opencode", dir: path.join(opencodeDir, "skills") });
  }
  return targets;
}

function ownedBySymplHost(dir) {
  try {
    return !fs.lstatSync(dir).isSymbolicLink() && exists(path.join(dir, MARKER));
  } catch {
    return false;
  }
}

/** Copy the skills from sourceDir into skillsDir (~/.sympl-host/skills). */
export function stageSkills(sourceDir, skillsDir) {
  if (!sourceDir || path.resolve(sourceDir) === path.resolve(skillsDir)) return;
  fs.rmSync(skillsDir, { recursive: true, force: true });
  for (const name of skillNames(sourceDir)) {
    fs.cpSync(path.join(sourceDir, name), path.join(skillsDir, name), {
      recursive: true,
      dereference: true,
    });
  }
}

/**
 * Returns [{ name, dir, installed: [...], skipped: [...] }].
 * skipped is a same-named folder the user placed themselves.
 */
export function installSkills(ctx, sourceDir) {
  const names = skillNames(sourceDir);
  return skillTargets(ctx).map((target) => {
    const installed = [];
    const skipped = [];
    for (const name of names) {
      const dest = path.join(target.dir, name);
      if (exists(dest) || isLink(dest)) {
        if (!ownedBySymplHost(dest)) {
          skipped.push(name);
          continue;
        }
        fs.rmSync(dest, { recursive: true, force: true });
      }
      fs.cpSync(path.join(sourceDir, name), dest, { recursive: true, dereference: true });
      fs.writeFileSync(path.join(dest, MARKER), "sympl-host setup が置きました。sympl-host uninstall で消えます。\n");
      installed.push(name);
    }
    return { ...target, installed, skipped };
  });
}

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Remove only the skills setup installed. */
export function removeSkills(ctx, names) {
  const removed = [];
  for (const target of skillTargets(ctx)) {
    for (const name of names) {
      const dest = path.join(target.dir, name);
      if (ownedBySymplHost(dest)) {
        fs.rmSync(dest, { recursive: true, force: true });
        removed.push(dest);
      }
    }
  }
  return removed;
}
