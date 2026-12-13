import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { cloudConflictsFor } from "./cloud-conflicts.js";
import { resolveVaultPath } from "./config.js";
import { NotesError, assert } from "./errors.js";
import {
  DEFAULT_NOTE_FILE_EXTENSION,
  MAX_NAME_BYTES,
  NOTE_FILE_EXTENSIONS,
  cleanFileNamePart,
  filenameKey,
  isNoteFileExtension,
  isRecordedName,
  legacyNamePart,
  limitNameBytes,
  noteFileExtension,
  tabFileName,
} from "./vault-filenames.js";
import { validateYaml } from "./yaml.js";

export const SCHEMA_VERSION = 2;
export const DEFAULT_DOC_TITLE = "無題のドキュメント";
export const MAX_TAB_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const IMAGE_ID_PATTERN = /^img-[A-Za-z0-9_-]{1,120}$/;
const IMAGE_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;
const PARTIAL_HASH_PREFIX = "partial:";
const LOCK_RETRY_MS = 30;
const LOCK_HEARTBEAT_MS = 5000;
// A lock whose holder is a live process on this machine is only broken after this long
const LOCK_ALIVE_STALE_MS = 5 * 60000;
// Tokens of locks held by this process right now
const activeLockTokens = new Set();

/**
 * Decides whether a lock file whose mtime is older than LOCK_STALE_MS may be broken.
 * The token is `${hostname}|${pid}|${uuid}`. A holder in this process is never stale.
 * For a holder on this machine (hostname matches) the pid decides: dead means stale,
 * alive means stale only after LOCK_ALIVE_STALE_MS. For other machines (e.g. a vault
 * synced by iCloud) the pid is meaningless, so the mtime alone decides.
 */
async function isLockBreakable(lockPath, ageMs) {
  const token = await fs.readFile(lockPath, "utf8").catch(() => ""); // catch-ok: unreadable token falls back to mtime only
  if (activeLockTokens.has(token)) return false;
  const [host, pidText] = token.split("|");
  const pid = Number(pidText);
  if (host === os.hostname() && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      return error?.code === "ESRCH" || ageMs > LOCK_ALIVE_STALE_MS;
    }
    return ageMs > LOCK_ALIVE_STALE_MS;
  }
  return true;
}
// Starting osascript is slow, so iCloud's conflict versions are looked for at most this often
const CONFLICT_SCAN_INTERVAL_MS = 10000;
const CONFLICT_COPY_SUFFIX = "（競合コピー）";

export function now() {
  return Date.now();
}

export function hashContent(content) {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

const EMPTY_CONTENT_HASH = hashContent("");

// The id of a conflict copy made from an iCloud conflict version. Another device
// (iOS) taking in the same conflict gets the same id, so the copies become one
// when the index.json files are merged. Same rule as iOS's VaultStore.conflictCopyId
export function conflictCopyId(tabId, content) {
  const digest = createHash("sha256").update(`${tabId}\n${content}`, "utf8").digest("hex");
  return `tab-conflict-${digest.slice(0, 32)}`;
}

// The structure of index.json: which documents and tabs there are, their order,
// titles and creation times, and the recorded file names and extension. Update
// times and the open document and tabs (each device's own view) are left out
export function indexStructure(index) {
  const fileNames = index?.fileNames && typeof index.fileNames === "object" ? index.fileNames : {};
  return JSON.stringify({
    schemaVersion: index?.schemaVersion,
    noteFileExtension: index?.noteFileExtension,
    fileNames: Object.keys(fileNames).sort().map((id) => [id, fileNames[id]]),
    documents: (Array.isArray(index?.documents) ? index.documents : []).map((doc) => ({
      id: doc?.id,
      title: doc?.title,
      createdAt: doc?.createdAt,
      tabs: (Array.isArray(doc?.tabs) ? doc.tabs : []).map((tab) => ({
        id: tab?.id,
        title: tab?.title,
        createdAt: tab?.createdAt,
      })),
    })),
  });
}

export function createDocId() {
  return `doc-${randomUUID()}`;
}

export function createTabId() {
  return `tab-${randomUUID()}`;
}

export function isSafeId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampText(value, max) {
  const text = typeof value === "string" ? value : "";
  return text.length > max ? text.slice(0, max) : text;
}

function cleanTitle(value, fallback) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, 120) : fallback;
}

function safeNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

async function atomicWrite(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Math.random()
    .toString(36)
    .slice(2)}`;
  await fs.writeFile(temp, content, "utf8");
  await fs.rename(temp, file);
}

async function atomicWriteBuffer(file, buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Math.random()
    .toString(36)
    .slice(2)}`;
  await fs.writeFile(temp, buffer);
  await fs.rename(temp, file);
}

function createImageId() {
  return `img-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function assertImageId(value) {
  assert(
    typeof value === "string" && IMAGE_ID_PATTERN.test(value),
    "INVALID_ARGUMENT",
    `不正な画像 ID: ${value}`
  );
  return value;
}

function normalizeImageData(value) {
  const text = typeof value === "string" ? value.trim() : "";
  const match = text.match(/^data:[^;]+;base64,(.*)$/s);
  const base64 = (match ? match[1] : text).replace(/\s+/g, "");
  assert(
    base64.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64),
    "INVALID_ARGUMENT",
    "画像データは base64 で指定してください"
  );
  const buffer = Buffer.from(base64, "base64");
  assert(
    buffer.length > 0,
    "INVALID_ARGUMENT",
    "画像データが空です"
  );
  assert(
    buffer.length <= MAX_IMAGE_BYTES,
    "TOO_LARGE",
    `画像が大きすぎます（上限 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB）`
  );
  return { buffer };
}

function detectImageType(buffer, fallback = "image/png") {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buffer.subarray(0, 6).toString("ascii") === "GIF89a") {
    return "image/gif";
  }
  return fallback;
}

async function readIfExists(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function emptyIndex() {
  return {
    schemaVersion: SCHEMA_VERSION,
    documents: [],
    ui: { activeDocumentId: null },
    fileNames: {},
    noteFileExtension: DEFAULT_NOTE_FILE_EXTENSION,
  };
}

function normalizeIndex(raw) {
  if (!raw || typeof raw !== "object") {
    throw new NotesError("IO_ERROR", "index.json の形式が不正です");
  }

  const documents = [];
  const docIds = new Set();
  const tabIds = new Set();

  for (const rawDoc of Array.isArray(raw.documents) ? raw.documents : []) {
    if (!rawDoc || typeof rawDoc !== "object") continue;
    if (!isSafeId(rawDoc.id) || docIds.has(rawDoc.id)) continue;

    const tabs = [];
    for (const rawTab of Array.isArray(rawDoc.tabs) ? rawDoc.tabs : []) {
      if (!rawTab || typeof rawTab !== "object") continue;
      if (!isSafeId(rawTab.id) || tabIds.has(rawTab.id)) continue;
      const createdAt = safeNumber(rawTab.createdAt, now());
      tabs.push({
        id: rawTab.id,
        title: cleanTitle(rawTab.title, `タブ ${tabs.length + 1}`),
        createdAt,
        updatedAt: safeNumber(rawTab.updatedAt, createdAt),
      });
      tabIds.add(rawTab.id);
    }

    const createdAt = safeNumber(rawDoc.createdAt, now());
    const activeTabId = tabs.some((tab) => tab.id === rawDoc.activeTabId)
      ? rawDoc.activeTabId
      : tabs[0]?.id ?? null;

    documents.push({
      id: rawDoc.id,
      title: cleanTitle(rawDoc.title, DEFAULT_DOC_TITLE),
      activeTabId,
      createdAt,
      updatedAt: safeNumber(rawDoc.updatedAt, createdAt),
      tabs,
    });
    docIds.add(rawDoc.id);
  }

  let activeDocumentId = raw?.ui?.activeDocumentId ?? null;
  if (!documents.some((doc) => doc.id === activeDocumentId)) {
    activeDocumentId = null;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    documents,
    ui: { activeDocumentId },
    fileNames: normalizeFileNames(raw?.fileNames),
    noteFileExtension: noteFileExtension(raw.noteFileExtension),
  };
}

// Tab id → the name of its file without the extension. Keyed by id, not title:
// a title change is written out under a new name on the next save
function normalizeFileNames(value) {
  const names = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return names;
  for (const [id, name] of Object.entries(value)) {
    if (isSafeId(id) && isRecordedName(name)) names[id] = name;
  }
  return names;
}

function normalizeIncomingState(value) {
  const source = value && typeof value === "object" ? value : {};
  const documents = [];
  const docIds = new Set();
  const tabIds = new Set();
  let totalBytes = 0;

  for (const rawDoc of Array.isArray(source.documents) ? source.documents : []) {
    if (!rawDoc || typeof rawDoc !== "object") continue;
    assert(
      isSafeId(rawDoc.id),
      "INVALID_ARGUMENT",
      `ドキュメント ID が不正です: ${rawDoc.id}`
    );
    assert(
      !docIds.has(rawDoc.id),
      "INVALID_ARGUMENT",
      `ドキュメント ID が重複しています: ${rawDoc.id}`
    );

    const tabs = [];
    for (const rawTab of Array.isArray(rawDoc.tabs) ? rawDoc.tabs : []) {
      if (!rawTab || typeof rawTab !== "object") continue;
      assert(
        isSafeId(rawTab.id),
        "INVALID_ARGUMENT",
        `タブ ID が不正です: ${rawTab.id}`
      );
      assert(
        !tabIds.has(rawTab.id),
        "INVALID_ARGUMENT",
        `タブ ID が重複しています: ${rawTab.id}`
      );
      const content = typeof rawTab.content === "string" ? rawTab.content : "";
      const bytes = Buffer.byteLength(content, "utf8");
      assert(
        bytes <= MAX_TAB_BYTES,
        "TOO_LARGE",
        `タブが大きすぎます: ${rawTab.id}`
      );
      totalBytes += bytes;
      assert(
        totalBytes <= MAX_TOTAL_BYTES,
        "TOO_LARGE",
        "ノート全体が大きすぎます"
      );
      const createdAt = safeNumber(rawTab.createdAt, now());
      tabs.push({
        id: rawTab.id,
        title: cleanTitle(rawTab.title, `タブ ${tabs.length + 1}`),
        createdAt,
        updatedAt: safeNumber(rawTab.updatedAt, createdAt),
        content,
      });
      tabIds.add(rawTab.id);
    }

    const createdAt = safeNumber(rawDoc.createdAt, now());
    const activeTabId = tabs.some((tab) => tab.id === rawDoc.activeTabId)
      ? rawDoc.activeTabId
      : tabs[0]?.id ?? null;

    documents.push({
      id: rawDoc.id,
      title: cleanTitle(rawDoc.title, DEFAULT_DOC_TITLE),
      activeTabId,
      createdAt,
      updatedAt: safeNumber(rawDoc.updatedAt, createdAt),
      tabs,
    });
    docIds.add(rawDoc.id);
  }

  let activeDocumentId = source.activeDocumentId ?? null;
  if (!documents.some((doc) => doc.id === activeDocumentId)) {
    activeDocumentId = null;
  }

  return { documents, activeDocumentId };
}

function summaryTab(tab, hash = undefined) {
  return {
    id: tab.id,
    title: tab.title,
    createdAt: tab.createdAt,
    updatedAt: tab.updatedAt,
    ...(hash !== undefined ? { hash } : {}),
  };
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

// Optional save-request field: { docs: {id: {title, tabIds}}, tabs: {id: {title}} }.
// Returns null when absent or malformed (then the editor's titles and order win).
function normalizeBaseStructure(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const docs = new Map();
  const tabs = new Map();
  for (const [id, doc] of Object.entries(value.docs || {})) {
    if (doc && typeof doc.title === "string" && Array.isArray(doc.tabIds)) {
      docs.set(id, { title: doc.title, tabIds: doc.tabIds.filter((x) => typeof x === "string") });
    }
  }
  for (const [id, tab] of Object.entries(value.tabs || {})) {
    if (tab && typeof tab.title === "string") tabs.set(id, { title: tab.title });
  }
  return { docs, tabs };
}

// Optional save-request field: { tabId: [hash...] } -> Map<tabId, Set<hash>>
function normalizeAltHashes(value) {
  const out = new Map();
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, list] of Object.entries(value)) {
    if (Array.isArray(list)) out.set(id, new Set(list.filter((x) => typeof x === "string")));
  }
  return out;
}

function summaryDoc(doc) {
  return {
    id: doc.id,
    title: doc.title,
    activeTabId: doc.activeTabId,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    tabCount: doc.tabs.length,
    tabs: doc.tabs.map((tab) => summaryTab(tab)),
  };
}

export class Vault {
  constructor(root = resolveVaultPath(), options = {}) {
    this.root = path.resolve(root);
    this.historyLimit = Number.isInteger(options.historyLimit)
      ? options.historyLimit
      : 20;
    // Called with the path whenever index.json or a note file is written or removed.
    // The native host uses it to tell its own writes from external changes
    this.onWrite = typeof options.onWrite === "function" ? options.onWrite : null;
    // Reads iCloud's conflict versions (lib/cloud-conflicts.js). Tests replace it
    this.cloudConflicts = options.cloudConflicts !== undefined
      ? options.cloudConflicts
      : cloudConflictsFor(this.root);
    this.conflictScanIntervalMs = Number.isFinite(options.conflictScanIntervalMs)
      ? options.conflictScanIntervalMs
      : CONFLICT_SCAN_INTERVAL_MS;
  }

  #conflictScanAt = 0;

  #wrote(file) {
    try {
      this.onWrite?.(file);
    } catch {
      // catch-ok: a failing listener must not fail the save
    }
  }

  get indexPath() {
    return path.join(this.root, "index.json");
  }

  get docsDir() {
    return path.join(this.root, "docs");
  }

  get historyDir() {
    return path.join(this.root, ".history");
  }

  get imagesDir() {
    return path.join(this.root, "images");
  }

  get trashDir() {
    return path.join(this.root, ".trash");
  }

  // The folder that new files of a document are written to: named after the
  // title, or after the id when no title is given or nothing usable is left
  docDir(docId, title = null) {
    assert(isSafeId(docId), "INVALID_ARGUMENT", `不正なドキュメント ID: ${docId}`);
    const cleaned = title ? cleanFileNamePart(title) : "";
    const name = cleaned || docId;
    return path.join(this.docsDir, name);
  }

  // Where a tab's file is expected: the folder from #docDirName, the recorded name
  // or else the title. Reading goes through #findTabFile, which also finds older names
  tabPath(doc, tab, fileNames, extension = DEFAULT_NOTE_FILE_EXTENSION) {
    assert(isSafeId(tab.id), "INVALID_ARGUMENT", `不正なタブ ID: ${tab.id}`);
    const dirName = this.#docDirName(doc, fileNames);
    const name = fileNames[tab.id] ?? tabFileName(tab);
    return path.join(this.docsDir, dirName, `${name}.${noteFileExtension(extension)}`);
  }

  // The folder a document's files are in now. A document with any recorded file
  // name has been written in the title-based layout, so its folder is named after
  // the title; otherwise it is still in the id-named folder of schemaVersion 1
  #docDirName(doc, fileNames = {}) {
    const cleaned = cleanFileNamePart(doc.title);
    if (!cleaned) return doc.id;
    const hasNames = doc.tabs?.some?.((tab) => fileNames[tab.id]) ?? false;
    return hasNames ? cleaned : doc.id;
  }

  async ensure() {
    await fs.mkdir(this.docsDir, { recursive: true });
    await fs.mkdir(this.historyDir, { recursive: true });
    await fs.mkdir(this.trashDir, { recursive: true });
    await fs.mkdir(this.imagesDir, { recursive: true });
    try {
      await fs.writeFile(
        this.indexPath,
        `${JSON.stringify(emptyIndex(), null, 2)}\n`,
        { encoding: "utf8", flag: "wx" }
      );
      this.#wrote(this.indexPath);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }

  async readIndex() {
    await this.ensure();
    const raw = await readIfExists(this.indexPath);
    if (raw === null) return emptyIndex();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new NotesError(
        "IO_ERROR",
        `index.json を読み込めません: ${error.message}`
      );
    }
    return normalizeIndex(parsed);
  }

  // A write that leaves the structure as it is (update times from editing text,
  // switching the open tab) is skipped. index.json is one file every device
  // writes, and each write can become an iCloud conflict. Update times come from
  // the files' modification times when reading (#fileTime)
  async writeIndex(index) {
    const raw = await readIfExists(this.indexPath);
    if (raw !== null) {
      try {
        if (indexStructure(JSON.parse(raw)) === indexStructure(index)) return;
      } catch {
        // catch-ok: an unreadable index.json is written again
      }
    }
    await atomicWrite(this.indexPath, `${JSON.stringify(index, null, 2)}\n`);
    this.#wrote(this.indexPath);
  }

  async getNoteFileExtension() {
    const index = await this.readIndex();
    return index.noteFileExtension;
  }

  async setNoteFileExtension(extension) {
    assert(isNoteFileExtension(extension), "INVALID_ARGUMENT", "同期ファイルの保存形式が不正です");
    return this.withLock(async () => {
      const index = await this.readIndex();
      if (extension === index.noteFileExtension) return extension;
      const current = await this.#loadCurrentTabs(index);
      assert([...current.values()].every(({ exists }) => exists),
        "CONFLICT", "同期フォルダで一部のノートが見つかりません。同期を確認してから再試行してください。");
      await this.#publishNames({ ...index, noteFileExtension: extension }, index.documents, current);
      return extension;
    });
  }

  async #findTabFile(index, doc, tab) {
    const recorded = index.fileNames[tab.id];
    const dir = this.#docDirName(doc, index.fileNames);
    const names = recorded ? [recorded, tab.id] : [tab.id];
    const legacyTitle = legacyNamePart(doc.title);
    const legacyName = [legacyTitle, legacyNamePart(tab.title)].filter(Boolean).join(" - ");
    // When an older version rewrote the index, it cut the recorded tab name at 80
    // characters while the file kept the full name
    if (recorded && legacyName.length > 80 && recorded === legacyName.slice(0, 80) &&
        isRecordedName(legacyName) && !Object.values(index.fileNames).includes(legacyName)) {
      names.push(legacyName);
    }
    const dirs = new Set([dir, doc.id]);
    if (isRecordedName(legacyTitle)) dirs.add(legacyTitle);
    // Look for the chosen extension everywhere first, then the other one (as iOS's
    // VaultStore does). Right after another device switches the extension,
    // index.json may arrive before the renamed files. A file found under the other
    // extension moves to the chosen one on the next write (preferredPaths in #publishNames)
    const extensions = [index.noteFileExtension, ...NOTE_FILE_EXTENSIONS.filter(
      (extension) => extension !== index.noteFileExtension
    )];
    for (const extension of extensions) {
      for (const name of names) {
        for (const directory of dirs) {
          const file = path.join(this.docsDir, directory, `${name}.${extension}`);
          const content = await readIfExists(file);
          if (content !== null) return { file, content };
        }
      }
    }
    if (!recorded || !isRecordedName(legacyTitle)) return null;

    // Older versions numbered a folder whose title was taken ("Title 2") without
    // recording it in the index, so look through those too
    const matches = [];
    for (const entry of await fs.readdir(this.docsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(`${legacyTitle} `)) continue;
      if (!/^\d+$/.test(entry.name.slice(legacyTitle.length + 1))) continue;
      for (const name of names) {
        const file = path.join(this.docsDir, entry.name, `${name}.${index.noteFileExtension}`);
        const content = await readIfExists(file);
        if (content !== null) matches.push({ file, content });
      }
    }
    assert(matches.length < 2, "CONFLICT", "タブの保存ファイルを一意に特定できません");
    return matches[0] ?? null;
  }

  async #writeNamedTab(doc, tab, content, { previous, extension, preferredPath, reservedNames }) {
    const dir = this.docDir(doc.id, doc.title);
    const base = preferredPath ? path.parse(preferredPath).name : tabFileName(tab);
    await fs.mkdir(dir, { recursive: true });
    const occupied = new Set((await fs.readdir(dir)).map(filenameKey));
    for (let index = 1; ; index += 1) {
      const suffix = index === 1 ? "" : `_${index}`;
      const name = preferredPath && index === 1
        ? base
        : `${limitNameBytes(base, MAX_NAME_BYTES - suffix.length)}${suffix}`;
      const file = path.join(dir, `${name}.${extension}`);
      if (previous?.file === file) {
        return { name, file, created: false };
      }
      if (occupied.has(filenameKey(path.basename(file)))) continue;
      if (index > 1 && reservedNames.has(filenameKey(file))) continue;
      const handle = await fs.open(file, "wx").catch((error) => {
        if (error.code !== "EEXIST") throw error;
        return null;
      });
      if (!handle) continue;
      try {
        await handle.writeFile(content, "utf8");
        await handle.close();
        this.#wrote(file);
        return { name, file, created: true };
      } catch (error) {
        await handle.close().catch(() => {}); // catch-ok: cleanup. The write error is what is reported
        await fs.unlink(file).catch(() => {}); // catch-ok: a half-written file left here is not in the index
        throw error;
      }
    }
  }

  /**
   * Write the tabs of `documents` under their title-based names, then index.json
   * with the names they got, then remove files left at old names.
   * - current: tabId → what #loadCurrentTabs read (where each file is now)
   * - writes: tabId → { content } for tabs whose content changes
   * - onlyDocId: when set, only that document's files are touched; the others
   *   keep their recorded names
   * If anything fails before index.json is written, new files are removed and
   * edited files are put back, so the Vault is as before.
   */
  async #publishNames(index, documents, current, { writes = new Map(), onlyDocId = null } = {}) {
    const extension = index.noteFileExtension;
    const preferredPaths = new Map();
    for (const doc of documents) {
      const dir = this.docDir(doc.id, doc.title);
      for (const tab of doc.tabs) {
        const file = current.get(tab.id)?.file;
        if (!file || path.extname(file) === `.${extension}`) continue;
        const { name } = path.parse(file);
        preferredPaths.set(tab.id, path.join(dir, `${name}.${extension}`));
      }
    }
    const reservedNames = new Set(Array.from(preferredPaths.values(), filenameKey));
    const names = Object.create(null);
    const created = [];
    const replaced = [];
    const edited = [];
    try {
      for (const doc of documents) {
        for (const tab of doc.tabs) {
          if (onlyDocId && onlyDocId !== doc.id) {
            if (index.fileNames[tab.id]) names[tab.id] = index.fileNames[tab.id];
            continue;
          }
          const previous = current.get(tab.id);
          const write = writes.get(tab.id);
          if (!previous?.exists && !write) {
            // Keep the recorded name of a tab whose file is missing: without it a
            // file arriving late over iCloud would be looked for by id only
            if (index.fileNames[tab.id]) names[tab.id] = index.fileNames[tab.id];
            continue;
          }
          const content = write?.content ?? previous.content;
          const { name, file, created: isNew } = await this.#writeNamedTab(
            doc, tab, content, { previous, extension, preferredPath: preferredPaths.get(tab.id), reservedNames }
          );
          names[tab.id] = name;
          if (isNew) created.push({ file, content });
          else if (write && content !== previous.content) {
            await this.#assertFileUnchanged(previous);
            await atomicWrite(file, content);
            this.#wrote(file);
            edited.push({ file, content, before: previous.content });
          }
          if (previous?.exists && previous.file !== file) replaced.push(previous);
        }
      }
      for (const previous of replaced) await this.#assertFileUnchanged(previous);
      await this.writeIndex({ ...index, documents, fileNames: names });
    } catch (error) {
      await Promise.allSettled(created.map((entry) => this.#removePreviousFile(entry)));
      await Promise.allSettled(edited.map(async ({ file, content, before }) => {
        if (await readIfExists(file) !== content) return;
        await atomicWrite(file, before);
        this.#wrote(file);
      }));
      throw error;
    }

    for (const previous of replaced) await this.#removePreviousFile(previous);
  }

  async #assertFileUnchanged(previous) {
    assert(
      await readIfExists(previous.file) === previous.content,
      "CONFLICT",
      "タブが別の場所で更新されています"
    );
  }

  async #removePreviousFile(previous) {
    // After the new index is written, remove the old file, but only if nobody has
    // edited it since it was read
    if (!previous?.file || await readIfExists(previous.file).catch(() => null) !== previous.content) return;
    await fs.unlink(previous.file).catch(() => {}); // catch-ok: already gone
    this.#wrote(previous.file);
    await fs.rmdir(path.dirname(previous.file)).catch(() => {}); // catch-ok: keep it if not empty
  }

  imageMetadataPath(imageId) {
    assertImageId(imageId);
    return path.join(this.imagesDir, `${imageId}.json`);
  }

  async readImageMetadata(imageId) {
    assertImageId(imageId);
    const raw = await readIfExists(this.imageMetadataPath(imageId));
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.id !== imageId) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async putImage({ id, data, mimeType, width, height } = {}) {
    await this.ensure();
    const imageId = id ? assertImageId(id) : createImageId();
    const { buffer } = normalizeImageData(data);
    const detected = detectImageType(buffer);
    const type =
      typeof mimeType === "string" && IMAGE_EXTENSIONS[mimeType]
        ? mimeType
        : detected;
    const ext = IMAGE_EXTENSIONS[type] || IMAGE_EXTENSIONS["image/png"];
    const fileName = `${imageId}.${ext}`;
    const metadata = {
      id: imageId,
      ext,
      type,
      width: Number.isFinite(width) && width > 0 ? Math.round(width) : null,
      height: Number.isFinite(height) && height > 0 ? Math.round(height) : null,
      size: buffer.length,
      createdAt: now(),
    };

    await atomicWriteBuffer(path.join(this.imagesDir, fileName), buffer);
    await atomicWrite(
      this.imageMetadataPath(imageId),
      `${JSON.stringify(metadata, null, 2)}\n`
    );

    return metadata;
  }

  async getImage(imageId) {
    await this.ensure();
    assertImageId(imageId);

    let metadata = await this.readImageMetadata(imageId);
    if (!metadata) {
      const entries = await fs.readdir(this.imagesDir).catch(() => []);
      const fileName = entries.find(
        (name) => name.startsWith(`${imageId}.`) && !name.endsWith(".json")
      );
      if (!fileName) {
        throw new NotesError("NOT_FOUND", `画像が見つかりません: ${imageId}`);
      }
      const ext = path.extname(fileName).slice(1);
      const type =
        Object.entries(IMAGE_EXTENSIONS).find(([, value]) => value === ext)?.[0] ||
        "image/png";
      metadata = { id: imageId, ext, type, width: null, height: null, createdAt: null };
    }

    let buffer;
    try {
      buffer = await fs.readFile(
        path.join(this.imagesDir, `${imageId}.${metadata.ext}`)
      );
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new NotesError("NOT_FOUND", `画像が見つかりません: ${imageId}`);
      }
      throw error;
    }
    return {
      ...metadata,
      size: buffer.length,
      data: buffer.toString("base64"),
    };
  }

  async listImages() {
    await this.ensure();
    const entries = await fs.readdir(this.imagesDir).catch(() => []);
    const images = [];
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const imageId = name.slice(0, -5);
      if (!IMAGE_ID_PATTERN.test(imageId)) continue;
      const metadata = await this.readImageMetadata(imageId).catch(() => null); // catch-ok: drop broken image metadata from the list
      if (metadata) images.push(metadata);
    }
    images.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { images, count: images.length };
  }

  async withLock(fn) {
    await this.ensure();
    const lockPath = path.join(this.root, ".lock");
    const startedAt = Date.now();
    let handle = null;

    while (!handle) {
      try {
        handle = await fs.open(lockPath, "wx");
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        try {
          const stat = await fs.stat(lockPath);
          const age = Date.now() - stat.mtimeMs;
          if (age > LOCK_STALE_MS && (await isLockBreakable(lockPath, age))) {
            await fs.unlink(lockPath).catch(() => {}); // catch-ok: another process removed it first
            continue;
          }
        } catch {
          // catch-ok: if the lock is gone, retry right away
        }
        if (Date.now() - startedAt > LOCK_TIMEOUT_MS) {
          throw new NotesError(
            "IO_ERROR",
            "Vault がロックされています。しばらく待って再試行してください。"
          );
        }
        await sleep(LOCK_RETRY_MS + Math.random() * 20);
      }
    }

    const token = `${os.hostname()}|${process.pid}|${randomUUID()}`;
    activeLockTokens.add(token);
    // Keep the mtime fresh so a long-running holder is not judged stale
    const heartbeat = setInterval(() => {
      const now = new Date();
      fs.utimes(lockPath, now, now).catch(() => {}); // catch-ok: the lock may have been removed; the next check handles it
    }, LOCK_HEARTBEAT_MS);
    heartbeat.unref();

    try {
      await handle.writeFile(token).catch(() => {}); // catch-ok: without a token the lock falls back to mtime-only staleness
      return await fn();
    } finally {
      clearInterval(heartbeat);
      activeLockTokens.delete(token);
      await handle.close().catch(() => {}); // catch-ok: cleanup. The result of the inner work takes priority
      // Remove the lock only if it is still ours (it may have been broken and re-taken)
      const current = await fs.readFile(lockPath, "utf8").catch(() => null); // catch-ok: already gone
      if (current === token) {
        await fs.unlink(lockPath).catch(() => {}); // catch-ok: if it remains, it is removed as a stale lock after LOCK_STALE_MS
      }
    }
  }

  async #readTabFile(index, doc, tab) {
    return (await this.#findTabFile(index, doc, tab))?.content ?? null;
  }

  async #loadCurrentTabs(index, docId = null) {
    const map = new Map();

    for (const doc of index.documents) {
      if (docId && doc.id !== docId) continue;
      for (const tab of doc.tabs) {
        const entry = await this.#findTabFile(index, doc, tab);
        const content = entry?.content ?? null;
        map.set(tab.id, {
          file: entry?.file ?? null,
          docId: doc.id,
          meta: tab,
          content: content ?? "",
          hash: content === null ? null : hashContent(content),
          exists: content !== null,
        });
      }
    }

    return map;
  }

  async loadState() {
    const found = await this.#scanCloudConflicts();
    let resolved = null;
    if (found) resolved = await this.withLock(() => this.#mergeCloudConflicts(found));
    // Read inside the lock: a save may be moving files to new title-based names
    const result = await this.withLock(() => this.#readState());
    const recovered = result.data.recovered;
    if (recovered.length > 0) {
      // Put the restored content back in its file, so it is not only on screen
      await this.withLock(async () => {
        let index = await this.readIndex();
        for (const doc of result.data.state.documents) {
          const meta = index.documents.find((candidate) => candidate.id === doc.id);
          if (!meta) continue;
          const writes = new Map();
          for (const tab of doc.tabs) {
            const tabMeta = meta.tabs.find((candidate) => candidate.id === tab.id);
            if (!recovered.includes(tab.id) || !tabMeta) continue;
            if (await this.#findTabFile(index, meta, tabMeta) !== null) continue;
            writes.set(tab.id, { content: tab.content });
          }
          if (writes.size === 0) continue;
          try {
            const current = await this.#loadCurrentTabs(index, meta.id);
            await this.#publishNames(index, index.documents, current, { writes, onlyDocId: meta.id });
          } catch {
            // catch-ok: the write-back is a help; without a hash the next save writes it
            continue;
          }
          for (const [tabId, { content }] of writes) result.data.hashes[tabId] = hashContent(content);
          index = await this.readIndex();
        }
      });
    }
    await this.#resolveCloudConflicts(resolved);
    return result;
  }

  async #readState() {
    const index = await this.readIndex();
    const hashes = {};
    const documents = [];
    const recovered = [];

    for (const doc of index.documents) {
      const tabs = [];
      for (const tab of doc.tabs) {
        const found = await this.#findTabFile(index, doc, tab);
        const stored = found?.content ?? null;
        let content = stored ?? "";
        if (stored === null) {
          // Listed but no file: a tab moved to another document was trashed by an
          // older version (or a save failed halfway). Restore it from the trash copy
          const candidate = await this.#recoverableContent(tab.id);
          if (candidate !== null) {
            content = candidate;
            recovered.push(tab.id);
          }
        }
        tabs.push({
          id: tab.id,
          title: tab.title,
          content,
          createdAt: tab.createdAt,
          // index.json is not written for text edits, so the file has the latest time
          updatedAt: Math.max(tab.updatedAt, stored === null ? 0 : await this.#fileTime(found.file)),
        });
        // No hash for a missing file
        if (stored !== null) hashes[tab.id] = hashContent(stored);
      }
      documents.push({
        id: doc.id,
        title: doc.title,
        activeTabId: doc.activeTabId,
        createdAt: doc.createdAt,
        updatedAt: Math.max(doc.updatedAt, ...tabs.map((tab) => tab.updatedAt)),
        tabs,
      });
    }

    return {
      ok: true,
      data: {
        state: {
          documents,
          activeDocumentId: index.ui.activeDocumentId,
        },
        hashes,
        baseDocIds: documents.map((doc) => doc.id),
        root: this.root,
        recovered,
      },
    };
  }

  async saveState(request = {}) {
    // The slow look for iCloud conflicts runs before taking the lock; taking them
    // in (quick) runs inside it, against what is there by then
    const found = await this.#scanCloudConflicts();
    let resolved = null;
    const result = await this.withLock(async () => {
      if (found) resolved = await this.#mergeCloudConflicts(found);
      return this.#saveStateLocked(request);
    });
    await this.#resolveCloudConflicts(resolved);
    return result;
  }

  async #saveStateLocked({
    state,
    baseHashes = {},
    baseDocIds = [],
    baseStructure = null,
    altHashes = null,
  } = {}) {
    {
      const index = await this.readIndex();
      const incoming = normalizeIncomingState(state);
      const current = await this.#loadCurrentTabs(index);
      const base =
        baseHashes && typeof baseHashes === "object" ? baseHashes : {};
      const baseDocSet = new Set(
        Array.isArray(baseDocIds) ? baseDocIds.filter(isSafeId) : []
      );
      // Optional: the folder's titles and tab order as of the editor's last sync.
      // Without it, titles and order are taken from the editor as before
      const structure = normalizeBaseStructure(baseStructure);
      const alt = normalizeAltHashes(altHashes);
      // The content on disk is what the editor last saw (or submitted in a save
      // whose reply it never received)
      const matchesBase = (tabId, hash) =>
        hash === base[tabId] || (alt.get(tabId)?.has(hash) ?? false);
      // The editor deleted this tab if it had a base hash, or (when the editor
      // sent its structure) listed the tab in that document
      const editorKnewTab = (docId, tabId, wasBaseDoc) =>
        Object.prototype.hasOwnProperty.call(base, tabId) ||
        Boolean(wasBaseDoc && structure?.docs.get(docId)?.tabIds.includes(tabId));
      // A deletion is safe unless the file changed since the editor saw it
      const changedSinceBase = (tabId, cur) => {
        if (!cur?.exists) return false;
        if (typeof base[tabId] !== "string") {
          return !Object.prototype.hasOwnProperty.call(base, tabId);
        }
        return !matchesBase(tabId, cur.hash);
      };
      let structureKept = false;
      const incomingDocIds = new Set(incoming.documents.map((doc) => doc.id));
      const incomingTabIds = new Set(
        incoming.documents.flatMap((doc) => doc.tabs.map((tab) => tab.id))
      );

      const finalDocs = [];
      const writes = new Map();
      const deletes = new Map();
      const conflicts = [];
      const updated = [];
      const removed = [];
      const removedDocuments = [];
      const hashFor = new Map();
      const conflictsByDoc = new Map();

      const recordConflict = (docId, tab, cur, deleted) => {
        conflicts.push({
          documentId: docId,
          tabId: tab.id,
          title: tab.title,
          content: cur?.content ?? "",
          hash: cur?.hash ?? null,
          deleted: Boolean(deleted),
        });
        conflictsByDoc.set(docId, true);
      };

      for (const doc of incoming.documents) {
        const currentDoc = index.documents.find(
          (candidate) => candidate.id === doc.id
        );
        const wasBaseDoc = baseDocSet.has(doc.id);
        const outTabs = [];

        for (const tab of doc.tabs) {
          const cur = current.get(tab.id);
          const baseHash =
            typeof base[tab.id] === "string" ? base[tab.id] : null;
          const localHash = hashContent(tab.content);
          let finalContentHash = null;

          if (cur?.exists) {
            if (!baseHash) {
              if (localHash !== cur.hash) {
                recordConflict(doc.id, tab, cur, false);
              }
              finalContentHash = cur.hash;
            } else if (localHash === cur.hash) {
              finalContentHash = cur.hash;
            } else if (matchesBase(tab.id, cur.hash)) {
              writes.set(tab.id, {
                docId: doc.id,
                content: tab.content,
                hash: localHash,
              });
              finalContentHash = localHash;
            } else if (localHash === baseHash) {
              updated.push({
                documentId: doc.id,
                tabId: tab.id,
                content: cur.content,
                hash: cur.hash,
              });
              finalContentHash = cur.hash;
            } else {
              recordConflict(doc.id, tab, cur, false);
              finalContentHash = cur.hash;
            }
          } else if (cur) {
            // Listed in index.json but the file is not there: iCloud has not
            // delivered it yet, or another device is moving it. Not a deletion
            // (that would drop the tab from the index and strand the file when it
            // arrives). The tab stays, and
            // - untouched since the editor read it: write nothing, keep its hash, so
            //   the next save still has a base and a late file is not overwritten
            // - no base and empty: write nothing; do not blank out what was not read
            // - edited, or no base with content (a restored copy): write it
            if (baseHash && localHash === baseHash) {
              finalContentHash = baseHash;
            } else if (baseHash || localHash !== EMPTY_CONTENT_HASH) {
              writes.set(tab.id, {
                docId: doc.id,
                content: tab.content,
                hash: localHash,
              });
              finalContentHash = localHash;
            }
          } else if (baseHash) {
            // No longer in the index (deleted by the MCP server or another device)
            if (localHash === baseHash) {
              removed.push(tab.id);
              continue;
            }
            recordConflict(doc.id, tab, cur, true);
            continue;
          } else {
            writes.set(tab.id, {
              docId: doc.id,
              content: tab.content,
              hash: localHash,
            });
            finalContentHash = localHash;
          }

          // Moved to another document: its file moves to that document's folder.
          // The old file is removed once the new index is written
          if (cur?.exists && cur.docId !== doc.id) {
            if (!writes.has(tab.id)) {
              writes.set(tab.id, { docId: doc.id, content: cur.content, hash: cur.hash, moved: true });
            }
          }

          if (outTabs.some((candidate) => candidate.id === tab.id)) continue;
          let tabTitle = tab.title;
          const baseTab = structure?.tabs.get(tab.id);
          if (
            baseTab &&
            cur?.meta &&
            tab.title === baseTab.title &&
            cur.meta.title !== baseTab.title
          ) {
            // Renamed meanwhile (by the AI) while the editor did not touch the title
            tabTitle = cur.meta.title;
            structureKept = true;
          }
          outTabs.push({
            id: tab.id,
            title: tabTitle,
            createdAt: cur?.meta?.createdAt ?? tab.createdAt,
            updatedAt: tab.updatedAt,
          });
          if (finalContentHash !== null) hashFor.set(tab.id, finalContentHash);
        }

        // Tell tabs deleted in the editor apart from tabs added externally while editing
        if (currentDoc) {
          for (const meta of currentDoc.tabs) {
            if (incomingTabIds.has(meta.id)) continue;
            if (outTabs.some((tab) => tab.id === meta.id)) continue;

            const cur = current.get(meta.id);
            if (
              editorKnewTab(currentDoc.id, meta.id, wasBaseDoc) &&
              !changedSinceBase(meta.id, cur)
            ) {
              deletes.set(meta.id, { docId: currentDoc.id });
              removed.push(meta.id);
            } else {
              // Added externally, or edited externally after the editor read it:
              // keep it, and its hash tells the editor to show it
              outTabs.push({ ...meta });
              if (cur?.hash) hashFor.set(meta.id, cur.hash);
            }
          }
        }

        let docTitle = doc.title;
        const baseDoc = structure?.docs.get(doc.id);
        if (currentDoc && baseDoc) {
          if (doc.title === baseDoc.title && currentDoc.title !== baseDoc.title) {
            docTitle = currentDoc.title;
            structureKept = true;
          }
          // The editor did not reorder, but the order changed meanwhile: follow it
          const sentIds = [...new Set(doc.tabs.map((tab) => tab.id))];
          const currentOrder = currentDoc.tabs.map((meta) => meta.id);
          if (
            sameList(sentIds, baseDoc.tabIds) &&
            !sameList(currentOrder, baseDoc.tabIds)
          ) {
            const byId = new Map(outTabs.map((tab) => [tab.id, tab]));
            const ordered = currentOrder.filter((id) => byId.has(id));
            const placed = new Set(ordered);
            const next = [
              ...ordered.map((id) => byId.get(id)),
              ...outTabs.filter((tab) => !placed.has(tab.id)),
            ];
            if (!sameList(next.map((tab) => tab.id), outTabs.map((tab) => tab.id))) {
              outTabs.splice(0, outTabs.length, ...next);
              structureKept = true;
            }
          }
        }

        if (outTabs.length === 0) {
          if (conflictsByDoc.has(doc.id)) {
            // Keep it as an empty document until the editor makes a conflict copy
            finalDocs.push({
              id: doc.id,
              title: docTitle,
              activeTabId: null,
              createdAt: currentDoc?.createdAt ?? doc.createdAt,
              updatedAt: doc.updatedAt,
              tabs: [],
            });
            continue;
          }
          if (currentDoc || wasBaseDoc) removedDocuments.push(doc.id);
          continue;
        }

        const activeTabId = outTabs.some((tab) => tab.id === doc.activeTabId)
          ? doc.activeTabId
          : outTabs[0].id;

        finalDocs.push({
          id: doc.id,
          title: docTitle,
          activeTabId,
          createdAt: currentDoc?.createdAt ?? doc.createdAt,
          updatedAt: doc.updatedAt,
          tabs: outTabs,
        });
      }

      // Keep documents the editor does not know about (added by MCP).
      // But ones in baseDocIds that disappeared from the editor are deleted.
      for (const currentDoc of index.documents) {
        if (incomingDocIds.has(currentDoc.id)) continue;
        const wasBaseDoc = baseDocSet.has(currentDoc.id);
        const keptTabs = [];

        for (const meta of currentDoc.tabs) {
          // Moved into a document the editor sent
          if (incomingTabIds.has(meta.id)) continue;
          if (
            wasBaseDoc &&
            editorKnewTab(currentDoc.id, meta.id, wasBaseDoc) &&
            !changedSinceBase(meta.id, current.get(meta.id))
          ) {
            deletes.set(meta.id, { docId: currentDoc.id });
            removed.push(meta.id);
          } else {
            keptTabs.push({ ...meta });
            const cur = current.get(meta.id);
            if (cur?.hash) hashFor.set(meta.id, cur.hash);
          }
        }

        if (keptTabs.length === 0) {
          removedDocuments.push(currentDoc.id);
          continue;
        }

        finalDocs.push({
          ...currentDoc,
          tabs: keptTabs,
          activeTabId: keptTabs.some(
            (tab) => tab.id === currentDoc.activeTabId
          )
            ? currentDoc.activeTabId
            : keptTabs[0].id,
        });
      }

      for (const [tabId, op] of writes) {
        const prev = current.get(tabId);
        if (prev?.exists && !op.moved) {
          await this.#snapshot(op.docId, tabId, prev.content);
        }
      }

      for (const doc of finalDocs) {
        for (const tab of doc.tabs) {
          if (hashFor.has(tab.id)) continue;
          // A missing file gets no hash (see the missing-file case above)
          const cur = current.get(tab.id);
          if (cur?.exists) hashFor.set(tab.id, cur.hash);
        }
      }

      const activeDocumentId = finalDocs.some(
        (doc) => doc.id === incoming.activeDocumentId
      )
        ? incoming.activeDocumentId
        : finalDocs.some((doc) => doc.id === index.ui.activeDocumentId)
          ? index.ui.activeDocumentId
          : finalDocs[0]?.id ?? null;

      // Writes the tab files under their title-based names, then the index. A tab
      // moved to another document is written into that document's folder, and
      // its old file is removed once the new index is written
      await this.#publishNames({ ...index, ui: { activeDocumentId } }, finalDocs, current, { writes });

      // Files leave only after the new index is written. Removing them first and
      // then failing to write the index would leave tabs listed without files
      for (const [tabId, op] of deletes) {
        const prev = current.get(tabId);
        if (prev?.exists) await this.#trashTab(op.docId, tabId, prev);
      }
      for (const tabId of deletes.keys()) await this.#removePreviousFile(current.get(tabId));

      return {
        ok: true,
        data: {
          hashes: Object.fromEntries(hashFor),
          conflicts,
          updated,
          removed: [...new Set(removed)],
          removedDocuments: [...new Set(removedDocuments)],
          documents: finalDocs.map(summaryDoc),
          activeDocumentId,
          ...(structureKept ? { structureKept: true } : {}),
        },
      };
    }
  }

  async importState(state) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      assert(
        index.documents.length === 0,
        "CONFLICT",
        "Vault に既にノートがあります。import は空の Vault にだけ実行できます。"
      );

      const incoming = normalizeIncomingState(state);
      const documents = [];
      const writes = new Map();

      for (const doc of incoming.documents) {
        const tabs = doc.tabs.length > 0 ? doc.tabs : [
          {
            id: createTabId(),
            title: "タブ 1",
            content: "",
            createdAt: now(),
            updatedAt: now(),
          },
        ];
        for (const tab of tabs) writes.set(tab.id, { content: tab.content });
        documents.push({
          id: doc.id,
          title: doc.title,
          activeTabId: tabs.some((tab) => tab.id === doc.activeTabId)
            ? doc.activeTabId
            : tabs[0].id,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          tabs: tabs.map(({ content, ...meta }) => meta),
        });
      }

      const activeDocumentId = documents.some((doc) => doc.id === incoming.activeDocumentId)
        ? incoming.activeDocumentId
        : documents[0]?.id ?? null;
      await this.#publishNames({ ...index, ui: { activeDocumentId } }, documents, new Map(), { writes });

      return this.#readState();
    });
  }

  async listDocuments({ query = "", limit = 100 } = {}) {
    const index = await this.#withFileTimes(await this.readIndex());
    const needle = String(query || "").trim().toLowerCase();
    const documents = [...index.documents]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((doc) => {
        if (!needle) return true;
        if (doc.title.toLowerCase().includes(needle)) return true;
        return doc.tabs.some((tab) =>
          tab.title.toLowerCase().includes(needle)
        );
      })
      .slice(0, Math.max(1, Math.min(500, Number(limit) || 100)))
      .map(summaryDoc);

    return {
      ok: true,
      data: { documents, root: this.root },
    };
  }

  async getDocument(documentId) {
    return this.withLock(async () => {
      assert(isSafeId(documentId), "INVALID_ARGUMENT", "documentId が不正です");
      const index = await this.#withFileTimes(await this.readIndex());
      const doc = index.documents.find((candidate) => candidate.id === documentId);
      assert(doc, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);

      const tabs = [];
      for (const tab of doc.tabs) {
        const content = await this.#readTabFile(index, doc, tab);
        tabs.push(
          summaryTab(tab, content === null ? null : hashContent(content))
        );
      }

      return {
        ok: true,
        data: {
          document: {
            id: doc.id,
            title: doc.title,
            activeTabId: doc.activeTabId,
            createdAt: doc.createdAt,
            updatedAt: doc.updatedAt,
            tabs,
          },
        },
      };
    });
  }

  async #findTab(tabId) {
    assert(isSafeId(tabId), "INVALID_ARGUMENT", `tabId が不正です: ${tabId}`);
    const index = await this.readIndex();
    for (const doc of index.documents) {
      const tab = doc.tabs.find((candidate) => candidate.id === tabId);
      if (tab) return { index, doc, tab };
    }
    throw new NotesError("NOT_FOUND", `タブが見つかりません: ${tabId}`);
  }

  async readTab(tabId, { offset = 0, limit = 2000 } = {}) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      const found = await this.#findTabFile(index, doc, tab);
      const content = found?.content ?? "";
      const updatedAt = Math.max(tab.updatedAt, found ? await this.#fileTime(found.file) : 0);
      const lines = content.split("\n");
      const start = Math.max(0, Math.floor(Number(offset) || 0));
      const max = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 2000)));
      const end = Math.min(lines.length, start + max);
      const slice = lines.slice(start, end);
      const truncated = start > 0 || end < lines.length;

      return {
        ok: true,
        data: {
          documentId: doc.id,
          documentTitle: doc.title,
          tabId: tab.id,
          title: tab.title,
          content: slice.join("\n"),
          // A partial read gets a "partial:" hash: usable for replaceText / insert,
          // but rejected by mode "replace" (the content would drop the unread lines)
          hash: truncated ? `${PARTIAL_HASH_PREFIX}${hashContent(content)}` : hashContent(content),
          updatedAt,
          totalLines: lines.length,
          offset: start,
          limit: end - start,
          truncated,
        },
      };
    });
  }

  async createDocument({ title, tabs } = {}) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      const createdAt = now();
      const docId = createDocId();
      const inputTabs =
        Array.isArray(tabs) && tabs.length > 0
          ? tabs
          : [{ title: "タブ 1", content: "" }];

      assert(inputTabs.length <= 100, "INVALID_ARGUMENT", "タブが多すぎます");

      const metaTabs = [];
      let totalBytes = 0;

      for (let i = 0; i < inputTabs.length; i += 1) {
        const input = inputTabs[i] ?? {};
        const tabId = createTabId();
        const content = typeof input.content === "string" ? input.content : "";
        const bytes = Buffer.byteLength(content, "utf8");
        assert(bytes <= MAX_TAB_BYTES, "TOO_LARGE", "タブが大きすぎます");
        totalBytes += bytes;
        assert(
          totalBytes <= MAX_TOTAL_BYTES,
          "TOO_LARGE",
          "ノート全体が大きすぎます"
        );
        metaTabs.push({
          id: tabId,
          title: cleanTitle(input.title, `タブ ${i + 1}`),
          createdAt,
          updatedAt: createdAt,
        });
      }

      const doc = {
        id: docId,
        title: cleanTitle(title, DEFAULT_DOC_TITLE),
        activeTabId: metaTabs[0].id,
        createdAt,
        updatedAt: createdAt,
        tabs: metaTabs,
      };

      const writes = new Map(metaTabs.map((tab, index) => [
        tab.id, { content: typeof inputTabs[index]?.content === "string" ? inputTabs[index].content : "" },
      ]));
      index.ui.activeDocumentId ??= doc.id;
      await this.#publishNames(index, [doc, ...index.documents], new Map(), { writes, onlyDocId: doc.id });

      const hashes = {};
      for (let i = 0; i < metaTabs.length; i += 1) {
        hashes[metaTabs[i].id] = hashContent(
          typeof inputTabs[i]?.content === "string" ? inputTabs[i].content : ""
        );
      }

      return {
        ok: true,
        data: { document: summaryDoc(doc), hashes },
      };
    });
  }

  async updateDocument(documentId, { title } = {}) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      const doc = index.documents.find((candidate) => candidate.id === documentId);
      assert(doc, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);
      const nextTitle = cleanTitle(title, doc.title);
      if (nextTitle !== doc.title) {
        // Read the files under the old folder name before the title changes; the
        // write moves them to the new one. A tab whose file is missing is not
        // created empty, so a file still on its way is not hidden
        const current = await this.#loadCurrentTabs(index, doc.id);
        doc.title = nextTitle;
        doc.updatedAt = now();
        await this.#publishNames(index, index.documents, current, { onlyDocId: doc.id });
      }
      return { ok: true, data: { document: summaryDoc(doc) } };
    });
  }

  async deleteDocument(documentId) {
    return this.withLock(async () => {
      const index = await this.readIndex();
      const position = index.documents.findIndex(
        (candidate) => candidate.id === documentId
      );
      assert(position >= 0, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);
      const doc = index.documents[position];

      const entries = await Promise.all(doc.tabs.map((tab) => this.#findTabFile(index, doc, tab)));
      const tabs = doc.tabs.map((tab, index) => ({ ...tab, content: entries[index]?.content ?? "" }));

      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      await atomicWrite(
        path.join(this.trashDir, `${stamp}-doc-${doc.id}.json`),
        `${JSON.stringify({ kind: "document", document: doc, tabs }, null, 2)}\n`
      );

      for (const tab of doc.tabs) delete index.fileNames[tab.id];

      index.documents.splice(position, 1);
      if (index.ui.activeDocumentId === doc.id) {
        index.ui.activeDocumentId = index.documents[0]?.id ?? null;
      }
      await this.writeIndex(index);
      for (const entry of entries) await this.#removePreviousFile(entry);

      return {
        ok: true,
        data: { deleted: true, documentId: doc.id, title: doc.title },
      };
    });
  }

  async createTab(documentId, { title, content = "", index: position } = {}) {
    return this.withLock(async () => {
      const vaultIndex = await this.readIndex();
      const doc = vaultIndex.documents.find(
        (candidate) => candidate.id === documentId
      );
      assert(doc, "NOT_FOUND", `ドキュメントが見つかりません: ${documentId}`);
      assert(
        typeof content === "string",
        "INVALID_ARGUMENT",
        "content は文字列で指定してください"
      );
      assert(
        Buffer.byteLength(content, "utf8") <= MAX_TAB_BYTES,
        "TOO_LARGE",
        "タブが大きすぎます"
      );

      const timestamp = now();
      const tab = {
        id: createTabId(),
        title: cleanTitle(title, `タブ ${doc.tabs.length + 1}`),
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      const current = await this.#loadCurrentTabs(vaultIndex, doc.id);

      const at = Number.isFinite(position)
        ? Math.max(0, Math.min(doc.tabs.length, Math.floor(position)))
        : doc.tabs.length;
      doc.tabs.splice(at, 0, tab);
      doc.updatedAt = timestamp;
      await this.#publishNames(vaultIndex, vaultIndex.documents, current, {
        writes: new Map([[tab.id, { content }]]),
        onlyDocId: doc.id,
      });

      return {
        ok: true,
        data: {
          documentId: doc.id,
          tab: summaryTab(tab, hashContent(content)),
          content,
        },
      };
    });
  }

  async editTab({
    tabId,
    baseHash,
    mode,
    content,
    oldText,
    newText,
    replaceAll = false,
    text,
    afterLine,
    title,
    strict = false,
  } = {}) {
    return this.withLock(async () => {
      assert(isSafeId(tabId), "INVALID_ARGUMENT", "tabId が不正です");
      assert(
        typeof baseHash === "string" && baseHash.length > 0,
        "INVALID_ARGUMENT",
        "baseHash が必要です。notes_read_tab で取得してください"
      );

      const index = await this.readIndex();
      let doc = null;
      let tab = null;
      for (const candidate of index.documents) {
        const found = candidate.tabs.find((item) => item.id === tabId);
        if (found) {
          doc = candidate;
          tab = found;
          break;
        }
      }
      assert(doc && tab, "NOT_FOUND", `タブが見つかりません: ${tabId}`);

      const entry = await this.#findTabFile(index, doc, tab);
      assert(entry, "NOT_FOUND", "タブのファイルがありません");
      const before = entry.content;
      const currentHash = hashContent(before);
      const isPartial = baseHash.startsWith(PARTIAL_HASH_PREFIX);
      if (isPartial) {
        assert(
          mode !== "replace",
          "INVALID_ARGUMENT",
          "notes_read_tab が一部の行だけを返したため、全文置換（replace）はできません。offset / limit でタブの全行を読み直すか、replaceText / insert を使ってください。"
        );
      }
      if (currentHash !== (isPartial ? baseHash.slice(PARTIAL_HASH_PREFIX.length) : baseHash)) {
        throw new NotesError(
          "CONFLICT",
          "タブが別の場所で更新されています。notes_read_tab で読み直してください。",
          { tabId, currentHash }
        );
      }

      let next = before;
      if (mode === "replace") {
        assert(typeof content === "string", "INVALID_ARGUMENT", "content が必要です");
        next = content;
      } else if (mode === "replaceText") {
        assert(
          typeof oldText === "string" && oldText.length > 0,
          "INVALID_ARGUMENT",
          "oldText が必要です"
        );
        assert(
          typeof newText === "string",
          "INVALID_ARGUMENT",
          "newText が必要です"
        );
        const count = before.split(oldText).length - 1;
        assert(count > 0, "NOT_FOUND", "oldText が見つかりません");
        assert(
          count === 1 || replaceAll,
          "INVALID_ARGUMENT",
          `oldText が ${count} 箇所あります。replaceAll を指定するか、より長い文字列を指定してください`
        );
        next = replaceAll
          ? before.split(oldText).join(newText)
          : before.replace(oldText, newText);
      } else if (mode === "insert") {
        assert(typeof text === "string", "INVALID_ARGUMENT", "text が必要です");
        const lines = before.split("\n");
        // A newline-terminated file splits into a phantom empty last line; set it aside
        const terminated = lines.length > 1 && lines[lines.length - 1] === "";
        if (terminated) lines.pop();
        const at = Number.isFinite(afterLine)
          ? Math.max(0, Math.min(lines.length, Math.floor(afterLine)))
          : lines.length;
        const block = text.endsWith("\n") ? text : `${text}\n`;
        lines.splice(at, 0, ...block.slice(0, -1).split("\n"));
        next = lines.join("\n") + (terminated ? "\n" : "");
      } else {
        throw new NotesError(
          "INVALID_ARGUMENT",
          "mode は replace / replaceText / insert のいずれかです"
        );
      }

      assert(
        Buffer.byteLength(next, "utf8") <= MAX_TAB_BYTES,
        "TOO_LARGE",
        "タブが大きすぎます"
      );

      const validation = validateYaml(next);
      if (strict && !validation.ok) {
        throw new NotesError(
          "INVALID_YAML",
          "YAML が不正なため保存しませんでした",
          validation
        );
      }

      const current = await this.#loadCurrentTabs(index, doc.id);
      assert(current.get(tab.id)?.content === before, "CONFLICT", "タブが別の場所で更新されています");
      await this.#snapshot(doc.id, tab.id, before);

      const timestamp = now();
      tab.updatedAt = timestamp;
      tab.title = cleanTitle(title, tab.title);
      doc.updatedAt = timestamp;
      await this.#publishNames(index, index.documents, current, {
        writes: new Map([[tab.id, { content: next }]]),
        onlyDocId: doc.id,
      });

      return {
        ok: true,
        data: {
          documentId: doc.id,
          tabId: tab.id,
          title: tab.title,
          hash: hashContent(next),
          updatedAt: timestamp,
          validation,
        },
      };
    });
  }

  async deleteTab(tabId) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      assert(
        doc.tabs.length > 1,
        "LAST_TAB",
        "最後のタブは削除できません。ドキュメントごと削除してください。"
      );

      const entry = await this.#findTabFile(index, doc, tab);
      const content = entry?.content ?? "";
      await this.#snapshot(doc.id, tab.id, content);
      if (entry) await this.#trashTab(doc.id, tab.id, entry);

      doc.tabs = doc.tabs.filter((candidate) => candidate.id !== tab.id);
      if (doc.activeTabId === tab.id) {
        doc.activeTabId = doc.tabs[0]?.id ?? null;
      }
      doc.updatedAt = now();
      delete index.fileNames[tab.id];
      await this.writeIndex(index);
      await this.#removePreviousFile(entry);

      return {
        ok: true,
        data: {
          deleted: true,
          documentId: doc.id,
          tabId: tab.id,
          title: tab.title,
        },
      };
    });
  }

  async moveTab(tabId, position) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      const from = doc.tabs.findIndex((candidate) => candidate.id === tab.id);
      const to = Math.max(0, Math.min(doc.tabs.length - 1, Math.floor(Number(position))));
      assert(Number.isFinite(to), "INVALID_ARGUMENT", "index が不正です");
      doc.tabs.splice(from, 1);
      doc.tabs.splice(to, 0, tab);
      doc.updatedAt = now();
      await this.writeIndex(index);
      return {
        ok: true,
        data: {
          documentId: doc.id,
          tabs: doc.tabs.map((item) => summaryTab(item)),
        },
      };
    });
  }

  async search(query, { documentId = null, limit = 50 } = {}) {
    return this.withLock(async () => {
      const needle = String(query || "").toLowerCase();
      assert(needle.length > 0, "INVALID_ARGUMENT", "query が必要です");
      const index = await this.readIndex();
      const max = Math.max(1, Math.min(200, Number(limit) || 50));
      const matches = [];

      for (const doc of index.documents) {
        if (documentId && doc.id !== documentId) continue;
        for (const tab of doc.tabs) {
          const content = (await this.#readTabFile(index, doc, tab)) ?? "";
          const lines = content.split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            if (!lines[i].toLowerCase().includes(needle)) continue;
            matches.push({
              documentId: doc.id,
              documentTitle: doc.title,
              tabId: tab.id,
              tabTitle: tab.title,
              line: i + 1,
              snippet: lines[i].trim().slice(0, 240),
            });
            if (matches.length >= max) {
              return {
                ok: true,
                data: { query, matches, truncated: true },
              };
            }
          }
        }
      }

      return {
        ok: true,
        data: { query, matches, truncated: false },
      };
    });
  }

  async validateTab(tabId) {
    return this.withLock(async () => {
      const { index, doc, tab } = await this.#findTab(tabId);
      const content = (await this.#readTabFile(index, doc, tab)) ?? "";
      return {
        ok: true,
        data: {
          tabId: tab.id,
          documentId: doc.id,
          ...validateYaml(content),
        },
      };
    });
  }

  validateContent(content) {
    return { ok: true, data: validateYaml(content) };
  }

  /* ---------- Update times, restoring, and iCloud conflicts ---------- */

  // A file's modification time (ms), 0 when it is missing. index.json is not
  // written for text edits, so the time of the latest edit is on the file
  async #fileTime(file) {
    try {
      return Math.floor((await fs.stat(file)).mtimeMs);
    } catch {
      return 0; // catch-ok: a missing file adds no time
    }
  }

  // The index with each tab's and document's update time raised to its files' times
  async #withFileTimes(index) {
    const documents = [];
    for (const doc of index.documents) {
      const tabs = [];
      for (const tab of doc.tabs) {
        const time = await this.#fileTime(this.tabPath(doc, tab, index.fileNames, index.noteFileExtension));
        tabs.push({ ...tab, updatedAt: Math.max(tab.updatedAt, time) });
      }
      documents.push({ ...doc, tabs, updatedAt: Math.max(doc.updatedAt, ...tabs.map((tab) => tab.updatedAt)) });
    }
    return { ...index, documents };
  }

  // The content to restore for a listed tab without a file: the latest copy, if
  // that is a trash copy (the content when it was removed). A .history copy is
  // the content before an overwrite, one version old; restoring it for a file
  // iCloud has not delivered yet would write the old version back on the next save
  async #recoverableContent(tabId) {
    const candidates = [];
    const historyDir = path.join(this.historyDir, tabId);
    for (const name of await fs.readdir(historyDir).catch(() => [])) { // catch-ok: no history
      candidates.push({ name, file: path.join(historyDir, name), fromTrash: false });
    }
    const suffix = `-tab-${tabId}.yaml`;
    for (const name of await fs.readdir(this.trashDir).catch(() => [])) { // catch-ok: no trash yet
      if (name.endsWith(suffix)) candidates.push({ name, file: path.join(this.trashDir, name), fromTrash: true });
    }
    // Names start with an ISO time, so descending string order is newest first
    candidates.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const { file, fromTrash } of candidates) {
      const content = await readIfExists(file);
      if (content !== null) return fromTrash && content ? content : null;
    }
    return null;
  }

  // The contents this tab had before (its .history copies)
  async #historyContents(tabId) {
    const dir = path.join(this.historyDir, tabId);
    const contents = new Set();
    for (const name of await fs.readdir(dir).catch(() => [])) { // catch-ok: no history
      const content = await readIfExists(path.join(dir, name));
      if (content !== null) contents.add(content);
    }
    return contents;
  }

  // Tabs and documents with a copy in the trash: <time>-tab-<tabId>.yaml, and
  // <time>-doc-<docId>.json (which lists its tabs)
  async #trashedIds() {
    const tabs = new Set();
    const docs = new Set();
    for (const name of await fs.readdir(this.trashDir).catch(() => [])) { // catch-ok: no trash yet
      const base = name.replace(/\.[^.]+$/, "");
      const tabAt = base.indexOf("-tab-");
      if (tabAt >= 0) {
        tabs.add(base.slice(tabAt + 5));
        continue;
      }
      const docAt = base.indexOf("-doc-");
      if (docAt < 0) continue;
      docs.add(base.slice(docAt + 5));
      try {
        const data = JSON.parse(await fs.readFile(path.join(this.trashDir, name), "utf8"));
        for (const tab of data?.document?.tabs ?? []) {
          if (typeof tab?.id === "string") tabs.add(tab.id);
        }
      } catch {
        // catch-ok: the document id alone is enough
      }
    }
    return { tabs, docs };
  }

  /**
   * Outside the lock: ask iCloud for conflict versions of index.json and the tab
   * files (slow: starts osascript). At most once per conflictScanIntervalMs.
   * Returns { versions: { [file]: [{ id, content }] }, titles: { [file]: tab title },
   * owners: { [file]: { tabId, docId } } }, or null when there is nothing. The
   * titles name a copy whose tab is deleted before the versions are taken in.
   */
  async #scanCloudConflicts() {
    if (!this.cloudConflicts) return null;
    if (this.#conflictScanAt && Date.now() - this.#conflictScanAt < this.conflictScanIntervalMs) return null;
    this.#conflictScanAt = Date.now();
    try {
      // Files have title-based names, so the scan also records which tab and
      // document each file belonged to
      const index = await this.readIndex();
      const files = [this.indexPath];
      const titles = {};
      const owners = {};
      for (const [tabId, entry] of await this.#loadCurrentTabs(index)) {
        if (!entry.exists) continue;
        files.push(entry.file);
        titles[entry.file] = entry.meta.title;
        owners[entry.file] = { tabId, docId: entry.docId };
      }
      const versions = await this.cloudConflicts.list(files);
      return versions && Object.keys(versions).length > 0 ? { versions, titles, owners } : null;
    } catch {
      return null; // catch-ok: taking in conflicts is a help; the next scan tries again
    }
  }

  /**
   * Inside the lock: take in the versions scan found, against the index and files
   * as they are now. Returns the version ids to mark resolved ({ [file]: [id] }).
   * - index.json: tabs and documents only in a losing version come back
   *   (#mergeIndexVersions)
   * - a tab file: a version with content the tab never had becomes a
   *   "（競合コピー）" tab right after it. Content equal to the file now, or to
   *   one of the tab's earlier contents (.history), is old and adds nothing
   */
  async #mergeCloudConflicts({ versions: found, titles, owners = {} }) {
    const resolved = {};
    // Copy files written here; removed again if the index cannot be written, so a
    // retry does not leave a second, unlisted file next to the copy
    const copies = [];
    try {
      let index = await this.readIndex();
      let changed = false;
      const trashed = await this.#trashedIds();

      const indexIds = [];
      const versions = [];
      for (const version of found[this.indexPath] ?? []) {
        if (version.content === null) continue;
        indexIds.push(version.id);
        try {
          versions.push({ id: version.id, index: normalizeIndex(JSON.parse(version.content)) });
        } catch {
          // catch-ok: an unreadable version is resolved without taking it in
        }
      }
      if (indexIds.length > 0) {
        const merged = await this.#mergeIndexVersions(index, versions, trashed);
        if (merged.changed) {
          index = merged.index;
          changed = true;
        }
        const done = indexIds.filter((id) => !merged.pending.has(id));
        if (done.length > 0) resolved[this.indexPath] = done;
      }

      for (const [file, list] of Object.entries(found)) {
        if (file === this.indexPath) continue;
        const owner = owners[file];
        if (!owner) continue;
        const { tabId, docId } = owner;
        if (!isSafeId(docId) || !isSafeId(tabId)) continue;
        const earlier = await this.#historyContents(tabId);
        const holder = index.documents.find((doc) => doc.tabs.some((tab) => tab.id === tabId));
        const original = holder?.tabs.find((tab) => tab.id === tabId);
        // The tab's file may have been renamed since the scan (a title change)
        const currentEntry = holder ? await this.#findTabFile(index, holder, original) : null;
        const current = currentEntry?.content ?? await readIfExists(file);

        for (const version of list) {
          if (version.content === null) continue;
          (resolved[file] ??= []).push(version.id);
          if (version.content === current || earlier.has(version.content)) continue;
          const id = conflictCopyId(tabId, version.content);
          // Already taken in (here or by another device), or a copy that was deleted
          if (trashed.tabs.has(id)) continue;
          if (index.documents.some((doc) => doc.tabs.some((tab) => tab.id === id))) continue;

          // The tab may have been deleted meanwhile; keep the version anyway, in
          // its document or, if that is gone too, a document of its own
          let target = holder ?? index.documents.find((doc) => doc.id === docId);
          const stamp = now();
          const copy = {
            id,
            title: cleanTitle(
              `${String(original?.title ?? titles[file] ?? "").trim().slice(0, 120 - CONFLICT_COPY_SUFFIX.length)}${CONFLICT_COPY_SUFFIX}`,
              CONFLICT_COPY_SUFFIX
            ),
            createdAt: stamp,
            updatedAt: stamp,
          };
          if (!target) {
            target = {
              id: createDocId(),
              title: CONFLICT_COPY_SUFFIX,
              activeTabId: id,
              createdAt: stamp,
              updatedAt: stamp,
              tabs: [],
            };
            index.documents.unshift(target);
          }
          const { name, file: copyFile } = await this.#writeNamedTab(target, copy, version.content, {
            extension: index.noteFileExtension,
            reservedNames: new Set(),
          });
          copies.push({ file: copyFile, content: version.content });
          index.fileNames[id] = name;
          const at = target.tabs.findIndex((tab) => tab.id === tabId);
          target.tabs.splice(at >= 0 ? at + 1 : target.tabs.length, 0, copy);
          target.updatedAt = stamp;
          changed = true;
        }
      }

      if (changed) await this.writeIndex(index);
    } catch {
      // catch-ok: nothing is marked resolved, so the next scan takes them in again;
      // copies get the same id, so none is made twice
      await Promise.allSettled(copies.map((entry) => this.#removePreviousFile(entry)));
      return null;
    }
    return resolved;
  }

  // After the lock: mark what was taken in as resolved (slow: osascript)
  async #resolveCloudConflicts(resolved) {
    if (!resolved || Object.keys(resolved).length === 0) return;
    try {
      await this.cloudConflicts.resolve(resolved);
    } catch {
      // catch-ok: left unresolved, the next scan finds them and they add nothing new
    }
  }

  /**
   * Add to current the tabs and documents found only in losing index.json
   * versions, when their files exist. Same rules as iOS's VaultStore.mergedIndex:
   * - tabs and documents in the current version keep their titles, recorded
   *   file names and place (a rename may still be on its way)
   * - anything with a copy in the trash (it was deleted) does not come back
   * - the version's order is kept: each goes after the item before it there
   * versions: [{ id, index }]. pending holds the ids of versions with a tab whose
   * file has not arrived yet; they stay unresolved and are taken in later
   */
  async #mergeIndexVersions(current, versions, trashed) {
    const pending = new Set();
    let merged = structuredClone(current);
    let changed = false;
    const known = new Set(current.documents.flatMap((doc) => doc.tabs.map((tab) => tab.id)));
    const insertAfterAnchor = (list, versionList, position, item) => {
      const anchor = versionList.slice(0, position).reverse()
        .find((previous) => list.some((entry) => entry.id === previous.id));
      const at = anchor ? list.findIndex((entry) => entry.id === anchor.id) + 1 : (position === 0 ? 0 : list.length);
      list.splice(at, 0, item);
    };

    for (const { id: versionId, index: version } of versions) {
      const lookup = { ...version, noteFileExtension: merged.noteFileExtension };
      for (const [versionPosition, versionDoc] of version.documents.entries()) {
        if (trashed.docs.has(versionDoc.id)) continue;
        const candidates = [];
        for (const tab of versionDoc.tabs) {
          if (known.has(tab.id) || trashed.tabs.has(tab.id)) continue;
          if (await this.#findTabFile(lookup, versionDoc, tab)) candidates.push(tab);
          else pending.add(versionId);
        }
        if (candidates.length === 0) continue;

        const docPosition = merged.documents.findIndex((doc) => doc.id === versionDoc.id);
        if (docPosition >= 0) {
          for (const meta of candidates) {
            const trial = structuredClone(merged);
            const doc = trial.documents[docPosition];
            const order = versionDoc.tabs.findIndex((tab) => tab.id === meta.id);
            insertAfterAnchor(doc.tabs, versionDoc.tabs, order, { ...meta });
            if (version.fileNames[meta.id]) trial.fileNames[meta.id] = version.fileNames[meta.id];
            // Not readable through the current index (its folder changed with a rename): leave it out
            if (!(await this.#findTabFile(trial, doc, meta))) continue;
            merged = trial;
            known.add(meta.id);
            changed = true;
          }
        } else {
          const trial = structuredClone(merged);
          const entry = { ...structuredClone(versionDoc), tabs: candidates.map((tab) => ({ ...tab })) };
          if (!entry.tabs.some((tab) => tab.id === entry.activeTabId)) entry.activeTabId = entry.tabs[0].id;
          insertAfterAnchor(trial.documents, version.documents, versionPosition, entry);
          for (const meta of candidates) {
            if (version.fileNames[meta.id]) trial.fileNames[meta.id] = version.fileNames[meta.id];
          }
          let readable = true;
          for (const meta of candidates) {
            if (!(await this.#findTabFile(trial, entry, meta))) readable = false;
          }
          if (!readable) continue;
          merged = trial;
          for (const meta of candidates) known.add(meta.id);
          changed = true;
        }
      }
    }
    return { index: merged, changed, pending };
  }

  async #snapshot(docId, tabId, content) {
    const dir = path.join(this.historyDir, tabId);
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(
      dir,
      `${stamp}-${Math.random().toString(36).slice(2, 8)}.yaml`
    );
    await atomicWrite(file, content);
    const entries = (await fs.readdir(dir)).sort().reverse();
    for (const old of entries.slice(this.historyLimit)) {
      await fs.unlink(path.join(dir, old)).catch(() => {}); // catch-ok: at worst an old history entry remains
    }
  }

  async #trashTab(docId, tabId, { content }) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await atomicWrite(
      path.join(this.trashDir, `${stamp}-tab-${tabId}.yaml`),
      content
    );
  }
}

export function createVault(root, options) {
  return new Vault(root, options);
}
