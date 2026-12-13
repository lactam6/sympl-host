import fs from "node:fs";

import { asNotesError, assert, NotesError } from "./errors.js";
import { describeLocation, setLocation } from "./location.js";
import { Vault } from "./vault.js";
import { acknowledge, collectEntries, entryKey, sameEntries } from "./vault-signature.js";
import { VERSION } from "./version.js";

const HOST_VERSION = VERSION;
const MAX_CHUNK_BYTES = 600_000;
const DEBUG = Boolean(process.env.SYMPL_DEBUG || process.env.YAML_NOTES_DEBUG);

// Files this host wrote or removed. rememberOwnWrite marks them known
const ownWrites = new Set();

function openVault(root) {
  const opened = new Vault(root, {
    onWrite(file) {
      const key = entryKey(opened, file);
      if (key) ownWrites.add(key);
    },
  });
  return opened;
}

// Swapped out when the save location changes (setLocation)
let vault = null;
let watcher = null;
let indexWatcher = null;
let pollTimer = null;
let watchTimer = null;
let suppressUntil = 0;
let knownEntries = new Map();
let pendingNotify = false;

// Write ops are processed one at a time in a single queue (so the save location cannot change mid-save)
const WRITE_OPS = new Set(["save", "import", "saveImage", "setLocation"]);
let writeQueue = Promise.resolve();
const SHUTDOWN_DRAIN_MS = 25000;

function debug(...args) {
  if (DEBUG) console.error("[sympl-host]", ...args);
}

function sendRaw(payload) {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

function send(payload) {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, "utf8");

  // Chrome native messaging allows up to 1MB from host to Chrome.
  // Large responses are split into base64 chunks.
  if (body.length <= MAX_CHUNK_BYTES) {
    sendRaw(payload);
    return;
  }

  const total = Math.ceil(body.length / MAX_CHUNK_BYTES);
  for (let index = 0; index < total; index += 1) {
    const slice = body.subarray(
      index * MAX_CHUNK_BYTES,
      Math.min(body.length, (index + 1) * MAX_CHUNK_BYTES)
    );
    sendRaw({
      chunk: true,
      id: payload.id,
      index,
      total,
      b64: slice.toString("base64"),
    });
  }
}

function sendError(id, error) {
  const normalized = asNotesError(error);
  send({ id, ok: false, error: normalized.toJSON() });
}

function respond(id, data) {
  send({ id, ok: true, data });
}

// Mark the files we wrote as known. Otherwise, once the suppression ends, our own
// save is sent back to the editor as an external change and makes it reload what
// is being edited. Only our own files: a change that arrived from another device
// (iOS over iCloud) or the MCP server during the save stays, and is reported when
// the suppression ends
async function rememberOwnWrite() {
  const keys = [...ownWrites];
  ownWrites.clear();
  if (!watcher && !pollTimer) return;
  knownEntries = acknowledge(knownEntries, await collectEntries(vault), keys);
}

function notifyChanged() {
  pendingNotify = true;
  clearTimeout(watchTimer);

  // Suppress events right after our own save. But to avoid dropping external changes
  // that happened meanwhile, check once more after the suppression ends.
  const delay = Math.max(0, suppressUntil - Date.now()) + 250;
  watchTimer = setTimeout(() => {
    void collectEntries(vault)
      .then((entries) => {
        if (Date.now() < suppressUntil) {
          notifyChanged();
          return;
        }
        if (!pendingNotify) return;
        if (sameEntries(entries, knownEntries)) {
          pendingNotify = false;
          return;
        }
        knownEntries = entries;
        pendingNotify = false;
        send({ event: "changed", at: Date.now() });
      })
      .catch((error) => debug("watch error", error));
  }, delay);
}

async function startPolling(v = vault) {
  if (pollTimer) return;
  knownEntries = await collectEntries(v);
  pollTimer = setInterval(() => {
    void collectEntries(v)
      .then((entries) => {
        if (sameEntries(entries, knownEntries)) return;
        if (Date.now() < suppressUntil) return;
        knownEntries = entries;
        send({ event: "changed", at: Date.now() });
      })
      .catch((error) => debug("watch error", error));
  }, 1500);
}

async function startWatching(v = vault) {
  if (watcher || pollTimer) return;
  await v.ensure();

  // On Linux, recursive fs.watch (Node 20/22) watches the file inode. The Vault
  // saves with a temp file + rename, so after a file is saved once, later changes
  // are no longer reported (confirmed in CI). Use reliable polling on Linux
  if (process.platform === "linux") {
    await startPolling(v);
    debug("polling", v.docsDir);
    return;
  }

  knownEntries = await collectEntries(v);

  try {
    watcher = fs.watch(
      v.docsDir,
      { recursive: true, persistent: true },
      (_event, filename) => {
        if (!filename) return;
        const name = String(filename);
        if (
          name.includes(".tmp-") ||
          name.startsWith(".history") ||
          name.startsWith(".trash") ||
          name.endsWith(".lock")
        ) {
          return;
        }
        notifyChanged();
      }
    );
    watcher.on("error", () => {
      watcher?.close();
      watcher = null;
      void startPolling(v).catch((error) => debug("watch error", error));
    });

    indexWatcher = fs.watch(v.root, { persistent: true }, (_event, filename) => {
      if (filename && String(filename) !== "index.json") return;
      notifyChanged();
    });
    indexWatcher.on("error", () => {
      indexWatcher?.close();
      indexWatcher = null;
    });
    debug("watching", v.docsDir);
  } catch {
    await startPolling(v);
  }
}

function stopWatching() {
  watcher?.close();
  watcher = null;
  indexWatcher?.close();
  indexWatcher = null;
  clearInterval(pollTimer);
  pollTimer = null;
  clearTimeout(watchTimer);
  watchTimer = null;
}

async function handleMessage(message) {
  const { id, op } = message ?? {};
  if (!op) {
    sendError(id, new NotesError("INVALID_ARGUMENT", "op がありません"));
    return;
  }

  try {
    switch (op) {
      case "hello":
        respond(id, {
          host: "sympl-host",
          version: HOST_VERSION,
          root: vault.root,
        });
        return;

      case "load": {
        // A load can write too (taking in iCloud conflict versions). That content
        // is in the reply, so it is not reported again as an external change
        suppressUntil = Date.now() + 1200;
        const result = await vault.loadState();
        await rememberOwnWrite();
        respond(id, result.data);
        return;
      }

      case "save": {
        suppressUntil = Date.now() + 1200;
        const result = await vault.saveState({
          state: message.state,
          baseHashes: message.baseHashes,
          baseDocIds: message.baseDocIds,
          baseStructure: message.baseStructure,
          altHashes: message.altHashes,
        });
        await rememberOwnWrite();
        respond(id, result.data);
        return;
      }

      case "import": {
        suppressUntil = Date.now() + 1200;
        const result = await vault.importState(message.state);
        await rememberOwnWrite();
        respond(id, result.data);
        return;
      }

      case "getTab": {
        const result = await vault.readTab(message.tabId, {
          offset: message.offset,
          limit: message.limit,
        });
        respond(id, result.data);
        return;
      }

      case "getImage": {
        const result = await vault.getImage(message.imageId);
        respond(id, result);
        return;
      }

      case "saveImage": {
        const result = await vault.putImage({
          id: message.imageId,
          data: message.data,
          mimeType: message.mimeType,
          width: message.width,
          height: message.height,
        });
        respond(id, result);
        return;
      }

      case "listImages": {
        const result = await vault.listImages();
        respond(id, result);
        return;
      }

      case "watch": {
        // Even if the save location changes midway, this request uses the same vault to the end
        const v = vault;
        await startWatching(v);
        respond(id, { watching: true, root: v.root });
        return;
      }

      case "getLocation":
        respond(id, describeLocation(vault.root));
        return;

      case "getNoteFileExtension":
      case "setNoteFileExtension": {
        const current = vault;
        let extension;
        if (op === "setNoteFileExtension") {
          assert(message.root === current.root, "CONFLICT", "同期フォルダが切り替わりました。");
          suppressUntil = Date.now() + 1200;
          extension = await current.setNoteFileExtension(message.extension);
          if (current === vault) await rememberOwnWrite();
        } else {
          extension = await current.getNoteFileExtension();
        }
        respond(id, { root: current.root, extension });
        return;
      }

      case "setLocation": {
        const info = await setLocation({
          base: message.base,
          rootName: message.rootName,
          path: message.path,
          confirm: message.confirm,
        });
        if (info.root !== vault.root) {
          // Stop change notifications for the old location and watch the new one
          const watching = Boolean(watcher || pollTimer);
          stopWatching();
          vault = openVault(info.root);
          if (watching) await startWatching();
        }
        respond(id, info);
        return;
      }

      case "ping":
        respond(id, { at: Date.now(), root: vault.root });
        return;

      default:
        sendError(id, new NotesError("INVALID_ARGUMENT", `未知の op です: ${op}`));
    }
  } catch (error) {
    debug("error", op, error);
    // The writes of a failed save are ours too; do not keep them until the next success
    if (ownWrites.size > 0) await rememberOwnWrite().catch(() => {}); // catch-ok: the error being reported matters more
    sendError(id, error);
  }
}

function enqueueWrite(message) {
  writeQueue = writeQueue
    .then(() => handleMessage(message))
    // Even if one fails, process the next request
    .catch((error) => debug("write error", error));
}

/**
 * Speaks over stdin / stdout as a Chrome native messaging host.
 * Chrome passes the calling extension's origin as the first argument.
 */
export function runNativeHost() {
  vault = openVault();
  let input = Buffer.alloc(0);

  process.stdin.on("data", (chunk) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4) {
      const length = input.readUInt32LE(0);
      if (length === 0) {
        input = input.subarray(4);
        continue;
      }
      if (input.length < 4 + length) return;
      const body = input.subarray(4, 4 + length);
      input = input.subarray(4 + length);

      let message;
      try {
        message = JSON.parse(body.toString("utf8"));
      } catch (error) {
        // The id is unknown, so respond with null
        sendError(null, new NotesError("INVALID_ARGUMENT", `要求を JSON として読めません: ${error?.message || error}`));
        continue;
      }
      if (WRITE_OPS.has(message?.op)) {
        enqueueWrite(message);
      } else {
        void handleMessage(message);
      }
    }
  });

  // Let a queued save finish before exiting (an interrupted save leaves index.json
  // behind the files and a stale .lock). Bounded so a hung write cannot keep us alive.
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopWatching();
    const timer = setTimeout(() => process.exit(0), SHUTDOWN_DRAIN_MS);
    timer.unref();
    writeQueue.then(() => process.exit(0), () => process.exit(0));
  };

  process.stdin.on("end", shutdown);

  process.stdout.on("error", (error) => {
    // Writing after Chrome closes the port gives EPIPE. While draining, the replies
    // cannot be delivered anyway, so ignore it; otherwise exit quietly.
    if (error?.code === "EPIPE") {
      // Drain the queued writes (bounded) instead of cutting a save short
      if (!shuttingDown) shutdown();
      return;
    }
    debug("stdout error", error);
  });

  process.on("SIGTERM", shutdown);

  debug("started", vault.root, process.argv[2] || "");
}
