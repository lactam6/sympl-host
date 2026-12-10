/*
 * Where the vault is (the editor's 保存先 dialog): read it as a choice of
 * iCloud Drive / Documents / any folder, and switch it.
 * Switching only changes config.json's vaultPath. Notes are not moved: the
 * editor imports its notes into an empty folder, and the old folder keeps its
 * files. A folder that already has notes is used only with confirm: true.
 * The MCP server reads config.json on every call (lib/following-vault.js), so
 * AI clients follow the switch without a restart.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { envValue, resolveVaultPath, writeConfig } from "./config.js";
import { NotesError } from "./errors.js";

const VAULT_ENV = ["SYMPL_VAULT", "YAML_NOTES_VAULT"];
const MAX_NAME_LENGTH = 120;
export const DEFAULT_ROOT_NAME = "Sympl";

function context(options = {}) {
  return {
    env: options.env ?? process.env,
    home: options.home ?? os.homedir(),
    platform: options.platform ?? process.platform,
    exists: options.exists ?? fs.existsSync,
  };
}

/** iCloud Drive's folder on macOS, or null elsewhere. */
export function iCloudDrivePath(options) {
  const { home, platform } = context(options);
  if (platform !== "darwin") return null;
  return path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs");
}

function documentsPath(options) {
  return path.join(context(options).home, "Documents");
}

/** The vault folder as the dialog shows it. */
export function describeLocation(root, options) {
  const ctx = context(options);
  const resolved = path.resolve(root);
  const parent = path.dirname(resolved);
  const iCloud = iCloudDrivePath(options);
  const base =
    iCloud && parent === iCloud
      ? "icloud"
      : parent === documentsPath(options)
        ? "documents"
        : "custom";
  return {
    base,
    rootName: path.basename(resolved),
    path: resolved,
    root: resolved,
    iCloudAvailable: Boolean(iCloud && ctx.exists(iCloud)),
    envOverride: Boolean(envValue(VAULT_ENV, ctx.env)),
  };
}

function invalid(message) {
  return new NotesError("INVALID_ARGUMENT", message);
}

function checkRootName(value) {
  const name = String(value ?? "").trim();
  if (!name) throw invalid("フォルダ名を入力してください。");
  if (name.length > MAX_NAME_LENGTH) {
    throw invalid(`フォルダ名は ${MAX_NAME_LENGTH} 文字以内にしてください。`);
  }
  if (/[\/\\\0]/.test(name) || name === "." || name === "..") {
    throw invalid("フォルダ名に / や \\ は使えません。");
  }
  return name;
}

/** The folder a request points at: { base, rootName } or { base: "custom", path }. */
export function targetPath(request, options) {
  const ctx = context(options);
  const base = request?.base;
  if (base === "icloud") {
    const iCloud = iCloudDrivePath(options);
    if (!iCloud || !ctx.exists(iCloud)) {
      throw invalid("iCloud Drive が見つかりません。システム設定で iCloud Drive をオンにしてください。");
    }
    return path.join(iCloud, checkRootName(request.rootName));
  }
  if (base === "documents") {
    return path.join(documentsPath(options), checkRootName(request.rootName));
  }
  if (base === "custom") {
    let raw = String(request.path ?? "").trim();
    if (raw === "~" || raw.startsWith("~/")) raw = path.join(ctx.home, raw.slice(1));
    if (!raw) throw invalid("フォルダのパスを入力してください。");
    if (!path.isAbsolute(raw)) {
      throw invalid("フォルダのパスは / か ~/ から始めてください。");
    }
    const resolved = path.resolve(raw);
    if (resolved === path.parse(resolved).root || resolved === path.resolve(ctx.home)) {
      throw invalid("ホームフォルダやディスクの一番上は保存先にできません。中にフォルダを作って指定してください。");
    }
    return resolved;
  }
  throw invalid("保存先の種類が正しくありません。");
}

/**
 * Whether a folder already holds notes. Reads without creating anything, so
 * checking a candidate leaves no folder behind.
 */
export async function hasNotes(root) {
  try {
    const index = JSON.parse(await fsp.readFile(path.join(root, "index.json"), "utf8"));
    if (Array.isArray(index?.documents) && index.documents.length > 0) return true;
  } catch {
    // catch-ok: index.json is missing or unreadable; fall back to docs/
  }
  try {
    const entries = await fsp.readdir(path.join(root, "docs"));
    return entries.some((name) => !name.startsWith("."));
  } catch {
    return false;
  }
}

/**
 * Switches the vault to the requested folder and returns its description.
 * Throws INVALID_ARGUMENT for a bad request or a vault fixed by an
 * environment variable, and CONFLICT when the folder has notes and confirm
 * is not true.
 */
export async function setLocation(request, options) {
  const ctx = context(options);
  if (envValue(VAULT_ENV, ctx.env)) {
    throw invalid("環境変数 SYMPL_VAULT で保存先が固定されているため、ここでは変更できません。");
  }
  const target = targetPath(request, options);
  const current = path.resolve(resolveVaultPath(options));
  if (target === current) return describeLocation(target, options);

  // Create it if missing. If it cannot be read (permissions, etc.), do not treat it as missing; fail as is
  const stat = await fsp.stat(target).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (stat && !stat.isDirectory()) {
    throw invalid("そのパスはフォルダではありません。");
  }
  if (request.confirm !== true && (await hasNotes(target))) {
    throw new NotesError("CONFLICT", "この保存先には既にノートがあります。", { path: target });
  }

  await fsp.mkdir(target, { recursive: true });
  writeConfig({ vaultPath: target }, options);
  return describeLocation(target, options);
}
