// The internals of sympl-host setup / uninstall / status. cli.js handles screen output.
import fs from "node:fs";
import path from "node:path";

import { defaultVaultPath, readConfig, resolveVaultPath, writeConfig } from "../config.js";
import {
  DEFAULT_EXTENSION_IDS,
  findUnpackedSymplIds,
  isExtensionId,
  registerHost,
  registeredHosts,
  unregisterHost,
  writeHostLauncher,
} from "./chrome.js";
import { registerClients, unregisterClients } from "./clients.js";
import { exists, installDir } from "./context.js";
import { copyIfChanged, installPlan } from "./runtime.js";
import { installSkills, removeSkills, skillNames, stageSkills } from "./skills.js";

export const KNOWN_SKILLS = ["importing-notes-into-sympl", "writing-sympl-notes"];

function configOptions(ctx) {
  return { env: ctx.env, home: ctx.home, platform: ctx.platform };
}

/** Install the program, register with Chrome, and decide the save location (does not touch AI or skills). */
export function installHost(ctx, runtime, options = {}) {
  const extensionIds = [
    ...new Set([...DEFAULT_EXTENSION_IDS, ...(options.extensionIds || []), ...findUnpackedSymplIds(ctx)]),
  ];
  const bad = extensionIds.filter((id) => !isExtensionId(id));
  if (bad.length) throw new Error(`拡張機能の ID の形が違います: ${bad.join(", ")}（英小文字 a〜p の 32 文字）`);

  const plan = installPlan(ctx, runtime, { copyBinary: options.copyBinary });
  fs.mkdirSync(plan.dir, { recursive: true });
  const updated = plan.copies.map(([from, to]) => copyIfChanged(from, to)).some(Boolean);
  if (plan.skillsDir && plan.skillsDir !== runtime.skillsDir) {
    stageSkills(runtime.skillsDir, plan.skillsDir);
  }

  const launcher = writeHostLauncher(ctx, plan.command("native-host"));
  const hosts = registerHost(ctx, {
    launcher,
    extensionIds,
    userDataDirs: options.userDataDirs || [],
  });

  // Save location: the given one if any, else the previously chosen one, else the default
  const cfg = configOptions(ctx);
  let vaultPath;
  if (options.vault) {
    vaultPath = path.resolve(options.vault);
    writeConfig({ vaultPath }, cfg);
  } else {
    vaultPath = resolveVaultPath(cfg);
    if (!readConfig(cfg).vaultPath) writeConfig({ vaultPath }, cfg);
  }
  fs.mkdirSync(vaultPath, { recursive: true });

  return { plan, updated, launcher, hosts, vaultPath, extensionIds };
}

/** Full setup. ask(question) returns yes / no (whether to install skills). */
export async function setup(ctx, runtime, options = {}, ask = async () => true) {
  const host = installHost(ctx, runtime, options);
  const server = host.plan.command("serve");
  const clients = options.clients === false ? [] : registerClients(ctx, server);

  let skills = null;
  const names = skillNames(host.plan.skillsDir);
  if (options.skills !== false && names.length > 0) {
    const want = options.skills === true || (await ask());
    if (want) skills = installSkills(ctx, host.plan.skillsDir);
  }

  return { ...host, server, clients, skills, skillNames: names };
}

/**
 * When started from Claude Desktop's .mcpb, set up the connection to Chrome first.
 * Safe to call any number of times (no copy when contents are the same). The MCP server runs even if this fails.
 */
export function ensureNativeHost(ctx, runtime) {
  return installHost(ctx, runtime, { copyBinary: true });
}

export function uninstall(ctx) {
  const hosts = unregisterHost(ctx);
  const clients = unregisterClients(ctx);
  const dir = installDir(ctx);
  const names = [...new Set([...KNOWN_SKILLS, ...skillNames(path.join(dir, "skills"))])];
  const skills = removeSkills(ctx, names);
  const removedDir = exists(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return { hosts, clients, skills, dir: removedDir ? dir : "" };
}

export function status(ctx) {
  const cfg = configOptions(ctx);
  return {
    dir: installDir(ctx),
    installed: exists(installDir(ctx)),
    hosts: registeredHosts(ctx),
    vaultPath: resolveVaultPath(cfg),
    defaultVaultPath: defaultVaultPath(cfg),
  };
}
