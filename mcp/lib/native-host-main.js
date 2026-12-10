import fs from "node:fs";

import { asNotesError } from "./errors.js";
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

// 保存先の切り替え（setLocation）で入れ替える
let vault = null;
let watcher = null;
let indexWatcher = null;
let pollTimer = null;
let watchTimer = null;
let suppressUntil = 0;
let knownEntries = new Map();
let pendingNotify = false;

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

  // Chrome の native messaging はホスト -> Chrome が 1MB まで。
  // 大きい応答は base64 のチャンクに分ける。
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

  // 自分の保存直後はイベントを抑える。ただし、その間に起きた外部変更を
  // 捨てないように、抑止が終わってからもう一度確認する。
  const delay = Math.max(0, suppressUntil - Date.now()) + 250;
  watchTimer = setTimeout(() => {
    void collectEntries(vault).then((entries) => {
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
    });
  }, delay);
}

async function startPolling() {
  if (pollTimer) return;
  knownEntries = await collectEntries(vault);
  pollTimer = setInterval(() => {
    void collectEntries(vault).then((entries) => {
      if (sameEntries(entries, knownEntries)) return;
      if (Date.now() < suppressUntil) return;
      knownEntries = entries;
      send({ event: "changed", at: Date.now() });
    });
  }, 1500);
}

async function startWatching() {
  if (watcher || pollTimer) return;
  await vault.ensure();

  // Linux の再帰 fs.watch（Node 20/22）は、ファイルの inode を見張る。Vault は
  // 一時ファイル + rename で保存するので、一度保存したファイルはそれ以降の変更が
  // 通知されなくなる（CI で確認）。Linux では確実なポーリングを使う
  if (process.platform === "linux") {
    await startPolling();
    debug("polling", vault.docsDir);
    return;
  }

  knownEntries = await collectEntries(vault);

  try {
    watcher = fs.watch(
      vault.docsDir,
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
      void startPolling();
    });

    indexWatcher = fs.watch(vault.root, { persistent: true }, (_event, filename) => {
      if (filename && String(filename) !== "index.json") return;
      notifyChanged();
    });
    indexWatcher.on("error", () => {
      indexWatcher?.close();
      indexWatcher = null;
    });
    debug("watching", vault.docsDir);
  } catch {
    await startPolling();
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
    sendError(id, new Error("op がありません"));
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

      case "watch":
        await startWatching();
        respond(id, { watching: true, root: vault.root });
        return;

      case "getLocation":
        respond(id, describeLocation(vault.root));
        return;

      case "setLocation": {
        const info = await setLocation({
          base: message.base,
          rootName: message.rootName,
          path: message.path,
          confirm: message.confirm,
        });
        if (info.root !== vault.root) {
          // 古い保存先の変更通知を止めて、新しい保存先を見張り直す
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
        sendError(id, new Error(`未知の op です: ${op}`));
    }
  } catch (error) {
    debug("error", op, error);
    // The writes of a failed save are ours too; do not keep them until the next success
    if (ownWrites.size > 0) await rememberOwnWrite().catch(() => {}); // catch-ok: the error being reported matters more
    sendError(id, error);
  }
}

/**
 * Chrome の native messaging host として stdin / stdout で話す。
 * Chrome は 1 つ目の引数に呼び出し元の拡張の origin を渡す。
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
        sendError(null, error);
        continue;
      }
      void handleMessage(message);
    }
  });

  process.stdin.on("end", () => {
    stopWatching();
    process.exit(0);
  });

  process.stdout.on("error", (error) => {
    // Chrome がポートを閉じた後に書き込むと EPIPE になる。静かに終了する。
    if (error?.code === "EPIPE") process.exit(0);
    debug("stdout error", error);
  });

  process.on("SIGTERM", () => {
    stopWatching();
    process.exit(0);
  });

  debug("started", vault.root, process.argv[2] || "");
}
