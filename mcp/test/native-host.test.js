import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { launch } from "./target.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [HOST_COMMAND, HOST_ARGS] = launch("native-host");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Start the host as a child process and return a function that sends framed requests and waits for replies.
function startHost(t, env) {
  const child = spawn(HOST_COMMAND, HOST_ARGS, {
    cwd: path.resolve(HERE, ".."),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  const pending = new Map();
  const replies = [];
  let input = Buffer.alloc(0);
  let nextId = 1;

  child.stdout.on("data", (chunk) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4) {
      const length = input.readUInt32LE(0);
      if (input.length < 4 + length) break;
      const message = JSON.parse(input.subarray(4, 4 + length).toString("utf8"));
      input = input.subarray(4 + length);
      replies.push(message);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });

  function write(body) {
    const buffer = Buffer.from(body, "utf8");
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(buffer.length, 0);
    child.stdin.write(Buffer.concat([header, buffer]));
  }

  function wait(id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply for id ${id}`)), 15000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  function send(message) {
    write(JSON.stringify(message));
    return message.id;
  }

  return {
    replies,
    write,
    wait,
    send,
    call(op, payload = {}) {
      const id = nextId++;
      send({ id, op, ...payload });
      return wait(id);
    },
    nextId: () => nextId++,
  };
}

test("native messaging host rejects malformed requests as INVALID_ARGUMENT", { timeout: 30000 }, async (t) => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "yaml-native-bad-test-"));
  const host = startHost(t, { ...process.env, SYMPL_VAULT: vault });
  t.after(() => fs.rm(vault, { recursive: true, force: true }));

  // no op
  const noOp = await host.call(undefined);
  assert.equal(noOp.ok, false);
  assert.equal(noOp.error.code, "INVALID_ARGUMENT");

  // unknown op
  const unknown = await host.call("unknown-op");
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "INVALID_ARGUMENT");

  // Not readable as JSON. The id is unknown, so the reply uses null
  host.write("{not json");
  const unreadable = await host.wait(null);
  assert.equal(unreadable.id, null);
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.error.code, "INVALID_ARGUMENT");
});

// Write requests are processed one at a time in a single queue. If setLocation
// cut in during a save, the save location would change mid-save
test("native messaging host finishes a save before switching the vault", { timeout: 30000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "yaml-native-order-test-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const configDir = path.join(home, "config");
  const first = path.join(home, "Documents", "Sympl");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({ vaultPath: first }));

  const env = { ...process.env, HOME: home, SYMPL_CONFIG_DIR: configDir };
  delete env.SYMPL_VAULT;
  delete env.YAML_NOTES_VAULT;
  const host = startHost(t, env);

  const docId = "doc-order";
  const tabId = "tab-order";
  const content = "x".repeat(700000) + "\n";
  const state = {
    activeDocumentId: docId,
    documents: [
      {
        id: docId,
        title: "order",
        activeTabId: tabId,
        createdAt: 1,
        updatedAt: 1,
        tabs: [{ id: tabId, title: "tab", content, createdAt: 1, updatedAt: 1 }],
      },
    ],
  };

  const saveId = host.nextId();
  const locationId = host.nextId();
  const saved = host.wait(saveId);
  const switched = host.wait(locationId);
  host.send({ id: saveId, op: "save", state, baseHashes: {}, baseDocIds: [] });
  host.send({ id: locationId, op: "setLocation", base: "custom", path: path.join(home, "elsewhere") });

  assert.equal((await saved).ok, true);
  assert.equal((await switched).ok, true);
  // Replies come back in the order sent
  assert.deepEqual(host.replies.map((message) => message.id), [saveId, locationId]);

  // The save was written to the original location
  // Folders and files are named after the document and tab titles
  const written = await fs.readFile(path.join(first, "docs", "order", "tab.yaml"), "utf8");
  assert.ok(written.includes("xxxxxxxxxx"));

  // The new location has nothing
  const loaded = await host.call("load");
  assert.equal(loaded.ok, true);
  assert.equal(loaded.data.state.documents.length, 0);
});

test("native messaging host saves, loads and watches the vault", { timeout: 30000 }, async (t) => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "yaml-native-test-"));
  const child = spawn(HOST_COMMAND, HOST_ARGS, {
    cwd: path.resolve(HERE, ".."),
    env: { ...process.env, SYMPL_VAULT: vault },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(async () => {
    child.kill();
    await fs.rm(vault, { recursive: true, force: true });
  });

  const pending = new Map();
  const chunks = new Map();
  const events = [];
  let input = Buffer.alloc(0);
  let nextId = 1;

  function resolveMessage(message) {
    const resolver = pending.get(message.id);
    if (!resolver) return;
    pending.delete(message.id);
    resolver(message);
  }

  child.stdout.on("data", (data) => {
    input = Buffer.concat([input, data]);
    while (input.length >= 4) {
      const length = input.readUInt32LE(0);
      if (input.length < 4 + length) break;
      const body = input.subarray(4, 4 + length).toString("utf8");
      input = input.subarray(4 + length);
      const message = JSON.parse(body);

      if (message.event) {
        events.push(message);
        continue;
      }
      if (message.chunk) {
        let entry = chunks.get(message.id);
        if (!entry) {
          entry = { total: message.total, parts: [] };
          chunks.set(message.id, entry);
        }
        entry.parts[message.index] = Buffer.from(message.b64, "base64");
        if (entry.parts.filter(Boolean).length === entry.total) {
          const full = JSON.parse(
            Buffer.concat(entry.parts).toString("utf8")
          );
          chunks.delete(message.id);
          resolveMessage(full);
        }
        continue;
      }
      resolveMessage(message);
    }
  });

  function call(op, extra = {}) {
    const id = nextId++;
    const payload = JSON.stringify({ id, op, ...extra });
    const body = Buffer.from(payload, "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([header, body]));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${op} timed out`));
      }, 15000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  const hello = await call("hello");
  assert.equal(hello.ok, true);
  assert.equal(hello.data.host, "sympl-host");

  const content = "x".repeat(700000) + "\n";
  const docId = "doc-native-test";
  const tabId = "tab-native-test";
  const state = {
    activeDocumentId: docId,
    documents: [
      {
        id: docId,
        title: "native",
        activeTabId: tabId,
        createdAt: 1,
        updatedAt: 1,
        tabs: [
          {
            id: tabId,
            title: "tab",
            content,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
    ],
  };

  const saved = await call("save", {
    state,
    baseHashes: {},
    baseDocIds: [],
  });
  assert.equal(saved.ok, true);
  assert.match(saved.data.hashes[tabId], /^sha256:/);

  const loaded = await call("load");
  assert.equal(loaded.ok, true);
  assert.equal(loaded.data.state.documents[0].tabs[0].content.length, content.length);

  const tab = await call("getTab", { tabId });
  assert.equal(tab.data.content.length, content.length);

  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==";
  const savedImage = await call("saveImage", {
    imageId: "img-native-test",
    data: png,
    mimeType: "image/png",
  });
  assert.equal(savedImage.ok, true);
  assert.equal(savedImage.data.type, "image/png");

  const readImage = await call("getImage", { imageId: "img-native-test" });
  assert.equal(readImage.ok, true);
  assert.equal(readImage.data.data, png);

  const watch = await call("watch");
  assert.equal(watch.ok, true);

  await sleep(1500);

  // Do not echo the editor's own save back as an "external change"
  const resaved = await call("save", {
    state: {
      ...state,
      documents: [
        {
          ...state.documents[0],
          tabs: [{ ...state.documents[0].tabs[0], content: "edited: true\n" }],
        },
      ],
    },
    baseHashes: saved.data.hashes,
    baseDocIds: [docId],
  });
  assert.equal(resaved.ok, true);
  assert.equal((await call("getNoteFileExtension")).data.extension, "yaml");
  const stale = await call("setNoteFileExtension", { root: "", extension: "md" });
  assert.equal(stale.error.code, "CONFLICT");
  const extension = await call("setNoteFileExtension", { root: hello.data.root, extension: "md" });
  assert.equal(extension.ok, true);
  assert.equal(extension.data.extension, "md");
  await sleep(3000);
  assert.deepEqual(events, [], "the host echoed its own save as a change");

  // Files switched to .md are watched for outside edits too
  await fs.writeFile(
    path.join(vault, "docs", "native", "tab.md"),
    "changed: true\n",
    "utf8"
  );

  for (let i = 0; i < 40 && events.length === 0; i += 1) {
    await sleep(100);
  }
  assert.ok(events.length > 0, "watch event was not received");
  assert.equal(events[0].event, "changed");
});
