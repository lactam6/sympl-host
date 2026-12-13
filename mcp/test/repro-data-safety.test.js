// Reproduction tests for suspected data-safety bugs. Each test asserts the
// DESIRED behavior, so a failing test means the bug is real today.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Vault, hashContent } from "../lib/vault.js";
import { launch } from "./target.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [HOST_COMMAND, HOST_ARGS] = launch("native-host");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (file) => fs.access(file).then(() => true, () => false);

async function tmp(prefix = "sympl-repro-") {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function makeVault(options) {
  const root = await tmp();
  const vault = new Vault(root, options);
  await vault.ensure();
  return { vault, root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

// A document with the given tab contents, via the MCP-side API.
async function seed(vault, title, contents) {
  const created = await vault.createDocument({
    title,
    tabs: contents.map((content, i) => ({ title: `tab${i + 1}`, content })),
  });
  return created.data.document;
}

// The file a tab is saved in (folders and files are named after titles; see tabPath)
async function noteFile(vault, docId, tabId) {
  const index = await vault.readIndex();
  const doc = index.documents.find((candidate) => candidate.id === docId);
  const tab = doc?.tabs.find((candidate) => candidate.id === tabId) ?? { id: tabId, title: "" };
  return vault.tabPath(doc, tab, index.fileNames, index.noteFileExtension);
}

// ---------- native host helpers ----------
function startHost(t, env) {
  const child = spawn(HOST_COMMAND, HOST_ARGS, {
    cwd: path.resolve(HERE, ".."),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  const pending = new Map();
  let input = Buffer.alloc(0);
  let nextId = 1;
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  child.stdout.on("data", (chunk) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4) {
      const length = input.readUInt32LE(0);
      if (input.length < 4 + length) break;
      const message = JSON.parse(input.subarray(4, 4 + length).toString("utf8"));
      input = input.subarray(4 + length);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
  });
  function send(message) {
    const buffer = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(buffer.length, 0);
    child.stdin.write(Buffer.concat([header, buffer]));
  }
  return {
    child,
    exited,
    send,
    call(op, payload = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no reply for ${op}`)), 20000);
        pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
        send({ id, op, ...payload });
      });
    },
    post(op, payload = {}) { send({ id: nextId++, op, ...payload }); },
  };
}

function bigState(tabCount, bytes) {
  const tabs = Array.from({ length: tabCount }, (_, i) => ({
    id: `tab-${i}`, title: `t${i}`, content: `${i}:`.padEnd(bytes, "x") + "\n", createdAt: 1, updatedAt: 1,
  }));
  return { activeDocumentId: "doc-big", documents: [{ id: "doc-big", title: "big", activeTabId: "tab-0", createdAt: 1, updatedAt: 1, tabs }] };
}

async function vaultSummary(root) {
  let tabsInIndex = 0;
  try {
    const index = JSON.parse(await fs.readFile(path.join(root, "index.json"), "utf8"));
    tabsInIndex = index.documents.flatMap((doc) => doc.tabs).length;
  } catch { /* no index */ }
  // Folders are named after the document title ("big")
  const files = await fs.readdir(path.join(root, "docs", "big")).catch(() => []);
  return { tabsInIndex, files: files.length, lock: await exists(path.join(root, ".lock")) };
}

async function hostCloseScenario(t, how) {
  const root = await tmp("sympl-repro-host-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const host = startHost(t, { ...process.env, SYMPL_VAULT: root });
  // Make sure the host is up before the save is sent
  const hello = await host.call("hello");
  assert.equal(hello.ok, true);
  const TABS = 150;
  host.post("save", { state: bigState(TABS, 100000), baseHashes: {}, baseDocIds: [] });
  // Wait until the save is demonstrably running (its document folder appears), then close
  const deadline = Date.now() + 10000;
  while (!(await exists(path.join(root, "docs", "big"))) && Date.now() < deadline) await sleep(1);
  if (how === "end") host.child.stdin.end();
  else host.child.kill("SIGTERM");
  await host.exited;
  const summary = await vaultSummary(root);
  return { TABS, summary };
}

// F1 ------------------------------------------------------------------
test("F1a: closing stdin right after a save lets the save finish and leaves no .lock", { timeout: 40000 }, async (t) => {
  const { TABS, summary } = await hostCloseScenario(t, "end");
  assert.deepEqual(summary, { tabsInIndex: TABS, files: TABS, lock: false }, `after stdin end: ${JSON.stringify(summary)}`);
});

test("F1b: SIGTERM during a save lets the save finish and leaves no .lock", { timeout: 40000 }, async (t) => {
  const { TABS, summary } = await hostCloseScenario(t, "term");
  assert.deepEqual(summary, { tabsInIndex: TABS, files: TABS, lock: false }, `after SIGTERM: ${JSON.stringify(summary)}`);
});

// The structure the editor sends as baseStructure (same shape as NT.vaultSync.structureFromState)
function structureOf(state) {
  const docs = {};
  const tabs = {};
  for (const doc of state.documents) {
    docs[doc.id] = { title: doc.title, tabIds: doc.tabs.map((tab) => tab.id) };
    for (const tab of doc.tabs) tabs[tab.id] = { title: tab.title };
  }
  return { docs, tabs };
}

// F2 ------------------------------------------------------------------
test("F2 (documents current behavior): loadState on a nonexistent root returns 0 documents and creates index.json (the extension imports the browser copy into an empty folder)", async (t) => {
  const parent = await tmp();
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, "Sympl-not-mounted");
  const vault = new Vault(root);
  const result = await vault.loadState();
  assert.equal(result.data.state.documents.length, 0);
  assert.equal(await exists(path.join(root, "index.json")), true);
});

// F4 ------------------------------------------------------------------
test("F4a: a lock whose mtime is old cannot be taken while its holder is still running", { timeout: 20000 }, async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const other = new Vault(root);
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  let firstInside = false;
  const first = vault.withLock(async () => { firstInside = true; await gate; });
  while (!firstInside) await sleep(5);
  const old = new Date(Date.now() - 60000);
  await fs.utimes(path.join(root, ".lock"), old, old);

  let secondEntered = false;
  const second = other.withLock(async () => { secondEntered = true; });
  await sleep(300);
  const enteredWhileFirstRuns = secondEntered;
  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(enteredWhileFirstRuns, false, "second withLock entered while the first was still running");
});

test("F4b: a finished holder does not delete a lock file it does not own", { timeout: 20000 }, async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const other = new Vault(root);
  const lockPath = path.join(root, ".lock");
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  let firstInside = false;
  const first = vault.withLock(async () => { firstInside = true; await gate; });
  while (!firstInside) await sleep(5);
  // Someone breaks the lock as stale, and a second holder takes a new one
  await fs.unlink(lockPath);
  let secondInside = false;
  let releaseSecond;
  const gate2 = new Promise((resolve) => { releaseSecond = resolve; });
  const second = other.withLock(async () => { secondInside = true; await gate2; });
  while (!secondInside) await sleep(5);
  releaseFirst();
  await first;
  const stillThere = await exists(lockPath);
  releaseSecond();
  await second;
  assert.equal(stillThere, true, "the first holder's finally removed the second holder's .lock");
});

// F5 ------------------------------------------------------------------
async function staleEditorScenario() {
  const ctx = await makeVault();
  const doc = await seed(ctx.vault, "Original", ["a: 1\n", "b: 1\n"]);
  const loaded = (await ctx.vault.loadState()).data;
  const staleState = structuredClone(loaded.state);
  // The AI renames the document and a tab, and reorders tabs
  await ctx.vault.updateDocument(doc.id, { title: "AI title" });
  const [t1, t2] = doc.tabs;
  const read = await ctx.vault.readTab(t1.id);
  await ctx.vault.editTab({ tabId: t1.id, baseHash: read.data.hash, mode: "replace", content: read.data.content, title: "AI tab title" });
  await ctx.vault.moveTab(t2.id, 0);
  // The editor then saves its stale copy (the user typed nothing in the tabs)
  await ctx.vault.saveState({
    state: staleState,
    baseHashes: loaded.hashes,
    baseDocIds: loaded.baseDocIds,
    baseStructure: structureOf(loaded.state),
  });
  const after = (await ctx.vault.loadState()).data.state.documents[0];
  return { ctx, doc, after, t1, t2 };
}

test("F5a: a stale editor save does not revert a document title changed by the AI", async (t) => {
  const { ctx, after } = await staleEditorScenario();
  t.after(ctx.cleanup);
  assert.equal(after.title, "AI title");
});

test("F5b: a stale editor save does not revert a tab title changed by the AI", async (t) => {
  const { ctx, after, t1 } = await staleEditorScenario();
  t.after(ctx.cleanup);
  assert.equal(after.tabs.find((tab) => tab.id === t1.id).title, "AI tab title");
});

test("F5c: a stale editor save does not revert the tab order changed by the AI", async (t) => {
  const { ctx, after, t1, t2 } = await staleEditorScenario();
  t.after(ctx.cleanup);
  assert.deepEqual(after.tabs.map((tab) => tab.id), [t2.id, t1.id]);
});

// F6 ------------------------------------------------------------------
test("F6: deleting a tab in the editor that the AI edited meanwhile is kept (not trashed) and the editor is told through a hash for a tab it did not send", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = await seed(vault, "D", ["keep: 1\n", "x: 1\n"]);
  const [keep, x] = doc.tabs;
  const loaded = (await vault.loadState()).data;
  const read = await vault.readTab(x.id);
  await vault.editTab({ tabId: x.id, baseHash: read.data.hash, mode: "replace", content: "x: AI wrote this\n" });
  const editorState = structuredClone(loaded.state);
  editorState.documents[0].tabs = editorState.documents[0].tabs.filter((tab) => tab.id !== x.id);
  const saved = await vault.saveState({ state: editorState, baseHashes: loaded.hashes, baseDocIds: loaded.baseDocIds });
  const stillListed = (await vault.loadState()).data.state.documents[0].tabs.some((tab) => tab.id === x.id);
  assert.ok(stillListed, `removed=${JSON.stringify(saved.data.removed)}`);
  assert.equal(saved.data.removed.includes(x.id), false);
  assert.ok(saved.data.hashes[x.id], "the result carries a hash for the kept tab");
  assert.equal((await vault.readTab(x.id)).data.content, "x: AI wrote this\n");
  assert.ok(keep);
});

// F7 ------------------------------------------------------------------
test("F7 (host part): saving a tab over 2MB is answered with TOO_LARGE", { timeout: 30000 }, async (t) => {
  const root = await tmp("sympl-repro-big-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const host = startHost(t, { ...process.env, SYMPL_VAULT: root });
  const state = bigState(1, 2 * 1024 * 1024 + 10);
  const reply = await host.call("save", { state, baseHashes: {}, baseDocIds: [] });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, "TOO_LARGE");
});

// F8 ------------------------------------------------------------------
test("F8: typing more after a save whose reply never arrived does not produce a conflict", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = await seed(vault, "D", ["v: 0\n"]);
  const loaded = (await vault.loadState()).data;
  const withContent = (content) => {
    const state = structuredClone(loaded.state);
    state.documents[0].tabs[0].content = content;
    return state;
  };
  const first = await vault.saveState({ state: withContent("v: A\n"), baseHashes: loaded.hashes, baseDocIds: loaded.baseDocIds });
  assert.deepEqual(first.data.conflicts, []);
  // The client never received `first`, so it still has base H0
  // The editor remembers the hash of what it submitted in the save with no reply
  const tabId = loaded.state.documents[0].tabs[0].id;
  const altHashes = { [tabId]: [hashContent("v: A\n")] };
  const second = await vault.saveState({ state: withContent("v: A\nmore: 1\n"), baseHashes: loaded.hashes, baseDocIds: loaded.baseDocIds, altHashes });
  assert.deepEqual(second.data.conflicts.map((c) => c.tabId), [], `conflicts: ${JSON.stringify(second.data.conflicts)}`);
  assert.ok(doc);
});

// F11 -----------------------------------------------------------------
test("F11: replacing a tab with truncated notes_read_tab content and the full hash is rejected", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const full = Array.from({ length: 2500 }, (_, i) => `line${i + 1}: ${i}`).join("\n") + "\n";
  const doc = await seed(vault, "D", [full]);
  const tabId = doc.tabs[0].id;
  const read = await vault.readTab(tabId);
  assert.equal(read.data.truncated, true, "precondition: default read is truncated");
  let outcome = "accepted";
  try {
    await vault.editTab({ tabId, baseHash: read.data.hash, mode: "replace", content: read.data.content });
  } catch (error) {
    outcome = `rejected ${error.code}`;
  }
  const after = (await vault.readTab(tabId, { limit: 5000 })).data;
  assert.ok(outcome.startsWith("rejected"), `${outcome}; lines left in file: ${after.totalLines} (had 2501)`);
});

// F12 -----------------------------------------------------------------
test("F12 (documents current behavior): a listed tab with a missing file gets the newest trash copy written back", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = await seed(vault, "D", ["one: 1\n", "two: trashed content\n"]);
  const [, second] = doc.tabs;
  const indexBefore = await fs.readFile(path.join(root, "index.json"), "utf8");
  await vault.deleteTab(second.id); // content goes to .trash
  await fs.writeFile(path.join(root, "index.json"), indexBefore); // index lists the tab again (e.g. a stale cloud copy)
  const file = await noteFile(vault, doc.id, second.id);
  assert.equal(await exists(file), false, "precondition: file missing");
  const loaded = (await vault.loadState()).data;
  const restored = loaded.state.documents[0].tabs.find((tab) => tab.id === second.id);
  assert.equal(restored.content, "two: trashed content\n");
  assert.equal(await fs.readFile(file, "utf8"), "two: trashed content\n");
});

// F13 -----------------------------------------------------------------
test("F13: a tab deleted in the editor is removed even when it had no base hash (file was missing at load)", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = await seed(vault, "D", ["keep: 1\n", "gone: 1\n"]);
  const [keep, gone] = doc.tabs;
  await fs.unlink(await noteFile(vault, doc.id, gone.id));
  const loaded = (await vault.loadState()).data;
  assert.equal(gone.id in loaded.hashes, false, "precondition: no hash for the missing file");
  assert.ok(loaded.baseDocIds.includes(doc.id));
  const editorState = structuredClone(loaded.state);
  editorState.documents[0].tabs = editorState.documents[0].tabs.filter((tab) => tab.id !== gone.id);
  await vault.saveState({
    state: editorState,
    baseHashes: loaded.hashes,
    baseDocIds: loaded.baseDocIds,
    baseStructure: structureOf(loaded.state),
  });
  const index = JSON.parse(await fs.readFile(path.join(vault.root, "index.json"), "utf8"));
  const ids = index.documents.flatMap((d) => d.tabs.map((tab) => tab.id));
  assert.deepEqual(ids, [keep.id], `tabs in index after save: ${JSON.stringify(ids)}`);
});

// L2 ------------------------------------------------------------------
test("L2: a conflict copy of a tab with a 118-character title keeps the （競合コピー） suffix", async (t) => {
  let versions = {};
  const cloud = {
    list: async (files) => Object.fromEntries(Object.entries(versions).filter(([file]) => files.includes(file))),
    resolve: async () => {},
  };
  const { vault, cleanup } = await makeVault({ cloudConflicts: cloud, conflictScanIntervalMs: 0 });
  t.after(cleanup);
  const title = "あ".repeat(118);
  const created = await vault.createDocument({ title: "D", tabs: [{ title, content: "mac: 1\n" }] });
  const tab = created.data.document.tabs[0];
  versions = { [await noteFile(vault, created.data.document.id, tab.id)]: [{ id: "v1", content: "iphone: 1\n" }] };
  const tabs = (await vault.loadState()).data.state.documents[0].tabs;
  assert.equal(tabs.length, 2, "a conflict copy was made");
  assert.ok(tabs[1].title.endsWith("（競合コピー）"), `copy title length ${tabs[1].title.length}, ends with: ${tabs[1].title.slice(-4)}`);
});

// L3 ------------------------------------------------------------------
test("L3: insert at the end of content that ends with a newline keeps a single trailing newline and adds no blank line", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = await seed(vault, "D", ["a: 1\nb: 2\n"]);
  const tabId = doc.tabs[0].id;
  const read = await vault.readTab(tabId);
  await vault.editTab({ tabId, baseHash: read.data.hash, mode: "insert", text: "c: 3" });
  const after = (await vault.readTab(tabId)).data.content;
  assert.equal(after, "a: 1\nb: 2\nc: 3\n");
});

// F5 (editor side wins) -------------------------------------------------
test("F5d: a title or order the editor changed itself wins over the folder, and structureKept is not set", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = await seed(vault, "Original", ["a: 1\n", "b: 1\n"]);
  const loaded = (await vault.loadState()).data;
  const editorState = structuredClone(loaded.state);
  editorState.documents[0].title = "Editor title";
  editorState.documents[0].tabs.reverse();
  const saved = await vault.saveState({
    state: editorState,
    baseHashes: loaded.hashes,
    baseDocIds: loaded.baseDocIds,
    baseStructure: structureOf(loaded.state),
  });
  const after = (await vault.loadState()).data.state.documents[0];
  assert.equal(after.title, "Editor title");
  assert.deepEqual(after.tabs.map((tab) => tab.id), [doc.tabs[1].id, doc.tabs[0].id]);
  assert.equal(saved.data.structureKept, undefined);
});
