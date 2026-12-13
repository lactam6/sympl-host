import fsp from "node:fs/promises";
import path from "node:path";

import { NOTE_FILE_EXTENSIONS } from "./vault-filenames.js";

// What the native host compares to report changes: mtime and size of each file,
// index.json and docs/<folder>/<note>.yaml|.md (folders and notes are named after
// titles). Keys are "index" or "<folder>/<file>".
// Kept per file so that only our own writes are marked known (acknowledge).
// Taking in the whole Vault at once would also mark a change from another device
// that arrived over iCloud during the save, and the editor would never hear of it.

const NOTE_FILE = new RegExp(`\\.(?:${NOTE_FILE_EXTENSIONS.join("|")})$`);
const INDEX_KEY = "index";

// macOS treats names in different Unicode normalizations as one file, and readdir
// returns the form it was created in (NFD from iOS, for example). Use NFC so the
// keys match our own writes
function keyOf(folder, name) {
  return `${folder}/${name}`.normalize("NFC");
}

function describe(stat) {
  return `${stat.mtimeMs}:${stat.size}`;
}

/** Map<key, "mtime:size">. Empty when the Vault does not exist yet. */
export async function collectEntries(vault) {
  const entries = new Map();
  const indexStat = await fsp.stat(vault.indexPath).catch(() => null); // catch-ok: no index.json yet
  if (indexStat) entries.set(INDEX_KEY, describe(indexStat));

  const folders = await fsp.readdir(vault.docsDir, { withFileTypes: true }).catch(() => []); // catch-ok: no docs/ yet
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const dir = path.join(vault.docsDir, folder.name);
    const names = await fsp.readdir(dir).catch(() => []); // catch-ok: removed while we looked
    for (const name of names) {
      if (!NOTE_FILE.test(name)) continue;
      const stat = await fsp.stat(path.join(dir, name)).catch(() => null); // catch-ok: removed while we looked
      if (stat?.isFile()) entries.set(keyOf(folder.name, name), describe(stat));
    }
  }
  return entries;
}

/** The collectEntries key for a path the Vault wrote, or null if not tracked. */
export function entryKey(vault, file) {
  const resolved = path.resolve(file);
  if (resolved === vault.indexPath) return INDEX_KEY;
  const relative = path.relative(vault.docsDir, resolved);
  const parts = relative.split(path.sep);
  if (parts.length !== 2 || parts[0] === ".." || !NOTE_FILE.test(parts[1])) return null;
  return keyOf(parts[0], parts[1]);
}

export function sameEntries(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

/**
 * A new Map where only keys (files we wrote or removed) follow current. Changes
 * to other files stay, so the next comparison reports them as external.
 */
export function acknowledge(known, current, keys) {
  const next = new Map(known);
  for (const key of keys) {
    if (current.has(key)) next.set(key, current.get(key));
    else next.delete(key);
  }
  return next;
}
