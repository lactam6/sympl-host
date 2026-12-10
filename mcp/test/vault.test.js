import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault } from "../lib/vault.js";

async function makeVault() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-test-"));
  const vault = new Vault(root);
  await vault.ensure();
  return { vault, root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test("create, read, edit and search a note", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "買い物",
    tabs: [{ title: "メモ", content: "status: draft\nitems:\n  - milk\n" }],
  });
  assert.equal(created.ok, true);
  const doc = created.data.document;
  const tab = doc.tabs[0];

  const read = await vault.readTab(tab.id);
  assert.equal(read.data.title, "メモ");
  assert.match(read.data.content, /milk/);
  assert.match(read.data.hash, /^sha256:/);

  const edited = await vault.editTab({
    tabId: tab.id,
    baseHash: read.data.hash,
    mode: "replaceText",
    oldText: "status: draft",
    newText: "status: done",
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.data.validation.ok, true);
  assert.notEqual(edited.data.hash, read.data.hash);

  const after = await vault.readTab(tab.id);
  assert.match(after.data.content, /status: done/);

  const search = await vault.search("milk");
  assert.equal(search.data.matches.length, 1);
  assert.equal(search.data.matches[0].tabId, tab.id);

  const conflict = await vault.editTab({
    tabId: tab.id,
    baseHash: read.data.hash,
    mode: "replace",
    content: "overwritten\n",
  }).catch((error) => error);
  assert.equal(conflict.code, "CONFLICT");
});

test("editor save keeps per-tab hashes and applies local edits", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "a: 1\n" }],
  });
  const tabId = created.data.document.tabs[0].id;

  const loaded = await vault.loadState();
  const state = loaded.data.state;
  state.documents[0].tabs[0].content = "a: 2\n";

  const saved = await vault.saveState({
    state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.data.conflicts, []);
  assert.equal((await vault.readTab(tabId)).data.content, "a: 2\n");
  assert.match(saved.data.hashes[tabId], /^sha256:/);
});

test("external edit with no local change is returned as updated", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "value: old\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  const loaded = await vault.loadState();

  const current = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: current.data.hash,
    mode: "replace",
    content: "value: ai\n",
  });

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.equal(saved.data.conflicts.length, 0);
  assert.equal(saved.data.updated.length, 1);
  assert.equal(saved.data.updated[0].content, "value: ai\n");
  assert.equal((await vault.readTab(tabId)).data.content, "value: ai\n");
});

test("external edit with a local change becomes a conflict", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "value: old\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  const loaded = await vault.loadState();
  loaded.data.state.documents[0].tabs[0].content = "value: local\n";

  const current = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: current.data.hash,
    mode: "replace",
    content: "value: ai\n",
  });

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.equal(saved.data.conflicts.length, 1);
  assert.equal(saved.data.conflicts[0].content, "value: ai\n");
  assert.equal(saved.data.conflicts[0].deleted, false);
  assert.equal((await vault.readTab(tabId)).data.content, "value: ai\n");
});

test("editor deletion removes the file and index entry", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [
      { title: "A", content: "a: 1\n" },
      { title: "B", content: "b: 1\n" },
    ],
  });
  const [tabA, tabB] = created.data.document.tabs;
  const loaded = await vault.loadState();
  loaded.data.state.documents[0].tabs =
    loaded.data.state.documents[0].tabs.filter((tab) => tab.id !== tabB.id);

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.ok(saved.data.removed.includes(tabB.id));
  assert.ok(saved.data.hashes[tabA.id]);
  await assert.rejects(vault.readTab(tabB.id), /見つかりません/);
});

test("documents created while the editor is open are preserved", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  await vault.createDocument({
    title: "既存",
    tabs: [{ title: "タブ 1", content: "a: 1\n" }],
  });
  const loaded = await vault.loadState();

  const added = await vault.createDocument({
    title: "外部で追加",
    tabs: [{ title: "AI", content: "ai: true\n" }],
  });

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.ok(saved.data.hashes[added.data.document.tabs[0].id]);
  const list = await vault.listDocuments();
  assert.equal(list.data.documents.length, 2);
});

test("tabs added externally while the editor is open are preserved on the next save", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "既存",
    tabs: [{ title: "A", content: "a: 1\n" }],
  });
  const docId = created.data.document.id;
  const tabA = created.data.document.tabs[0];
  const loaded = await vault.loadState();

  const added = await vault.createTab(docId, {
    title: "AI",
    content: "ai: true\n",
  });
  const tabB = added.data.tab;

  const first = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.ok(first.data.hashes[tabB.id]);

  // The editor puts only the hashes of tabs it knows into base
  const second = await vault.saveState({
    state: loaded.data.state,
    baseHashes: { [tabA.id]: loaded.data.hashes[tabA.id] },
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.ok(second.data.hashes[tabB.id]);
  const reloaded = await vault.loadState();
  assert.equal(reloaded.data.state.documents[0].tabs.length, 2);
});

test("externally deleted tab with local edits becomes a deletion conflict", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [
      { title: "A", content: "a: 1\n" },
      { title: "B", content: "b: 1\n" },
    ],
  });
  const [tabA, tabB] = created.data.document.tabs;
  const loaded = await vault.loadState();
  loaded.data.state.documents[0].tabs.find(
    (tab) => tab.id === tabB.id
  ).content = "b: local\n";

  await vault.deleteTab(tabB.id);

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });

  assert.equal(saved.data.conflicts.length, 1);
  assert.equal(saved.data.conflicts[0].tabId, tabB.id);
  assert.equal(saved.data.conflicts[0].deleted, true);
  assert.ok(saved.data.hashes[tabA.id]);
});

test("import only works into an empty vault", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const state = {
    activeDocumentId: "doc-import",
    documents: [
      {
        id: "doc-import",
        title: "取り込み",
        activeTabId: "tab-import",
        tabs: [
          {
            id: "tab-import",
            title: "タブ 1",
            content: "imported: true\n",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };

  const imported = await vault.importState(state);
  assert.equal(imported.data.state.documents.length, 1);
  assert.equal(imported.data.state.documents[0].tabs[0].content, "imported: true\n");

  await assert.rejects(vault.importState(state), /既にノートがあります/);
});

test("a tab can contain multiple YAML documents separated by ---", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const result = vault.validateContent("単元: A\na: 1\n---\n単元: B\nb: 2\n");
  assert.equal(result.ok, true);
});

test("images are stored in the vault and can be read back", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);

  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==";
  const saved = await vault.putImage({
    id: "img-test",
    data: `data:image/png;base64,${png}`,
    mimeType: "image/png",
    width: 1,
    height: 1,
  });
  assert.equal(saved.id, "img-test");
  assert.equal(saved.type, "image/png");
  assert.equal(saved.size > 0, true);

  const file = path.join(root, "images", "img-test.png");
  const stat = await fs.stat(file);
  assert.equal(stat.size, saved.size);

  const read = await vault.getImage("img-test");
  assert.equal(read.type, "image/png");
  assert.equal(read.data, png);
  assert.equal(read.width, 1);

  const listed = await vault.listImages();
  assert.equal(listed.count, 1);
  assert.equal(listed.images[0].id, "img-test");

  const bad = await vault.putImage({ id: "../escape", data: png }).catch((error) => error);
  assert.equal(bad.code, "INVALID_ARGUMENT");
});

test("history keeps previous versions", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "v: 1\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  const first = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: first.data.hash,
    mode: "replace",
    content: "v: 2\n",
  });
  const second = await vault.readTab(tabId);
  await vault.editTab({
    tabId,
    baseHash: second.data.hash,
    mode: "replace",
    content: "v: 3\n",
  });

  const dir = path.join(vault.historyDir, tabId);
  const entries = await fs.readdir(dir);
  assert.ok(entries.length >= 2);
  const contents = await Promise.all(
    entries.map((name) => fs.readFile(path.join(dir, name), "utf8"))
  );
  assert.ok(contents.includes("v: 1\n"));
  assert.ok(contents.includes("v: 2\n"));
});

/* ---------- Fewer index.json writes, missing files, moves, iCloud conflicts ---------- */

async function loadForSave(vault) {
  const { data } = await vault.loadState();
  return { state: structuredClone(data.state), hashes: data.hashes, baseDocIds: data.baseDocIds };
}

function saveWith(vault, loaded) {
  return vault.saveState({ state: loaded.state, baseHashes: loaded.hashes, baseDocIds: loaded.baseDocIds });
}

test("a save that only edits text does not write index.json; a new title does", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  await vault.createDocument({ title: "A", tabs: [{ title: "tab", content: "a: 1\n" }] });
  const before = await fs.readFile(vault.indexPath, "utf8");

  const loaded = await loadForSave(vault);
  const doc = loaded.state.documents[0];
  doc.tabs[0].content = "a: 2\n";
  doc.tabs[0].updatedAt = Date.now() + 1000;
  doc.updatedAt = Date.now() + 1000;
  loaded.state.activeDocumentId = doc.id;
  await saveWith(vault, loaded);
  assert.equal(await fs.readFile(vault.indexPath, "utf8"), before, "text and times alone rewrote index.json");

  const again = await loadForSave(vault);
  again.state.documents[0].tabs[0].title = "renamed";
  await saveWith(vault, again);
  assert.match(await fs.readFile(vault.indexPath, "utf8"), /renamed/);
});

test("update times come from the tab files", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const created = await vault.createDocument({ title: "A", tabs: [{ title: "tab", content: "a: 1\n" }] });
  const { document } = created.data;
  // Whole seconds: file systems keep less than a millisecond's precision differently
  const later = new Date(Math.floor(Date.now() / 1000) * 1000 + 60_000);
  await fs.utimes(vault.tabPath(document.id, document.tabs[0].id), later, later);

  const { data } = await vault.loadState();
  assert.equal(data.state.documents[0].tabs[0].updatedAt, Math.floor(later.getTime()));
  assert.equal(data.state.documents[0].updatedAt, Math.floor(later.getTime()));
  const listed = await vault.listDocuments();
  assert.equal(listed.data.documents[0].updatedAt, Math.floor(later.getTime()));
});

test("a tab whose file has not arrived yet stays, and nothing is written for it", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  const created = await vault.createDocument({ title: "A", tabs: [{ title: "tab", content: "a: 1\n" }] });
  const { document } = created.data;
  const file = vault.tabPath(document.id, document.tabs[0].id);
  const loaded = await loadForSave(vault);
  await fs.rm(file); // iCloud has not delivered it yet

  const result = await saveWith(vault, loaded);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.removed, []);
  assert.equal(result.data.hashes[document.tabs[0].id], loaded.hashes[document.tabs[0].id]);
  assert.equal(await fs.access(file).then(() => true, () => false), false, "wrote the old content over a late file");
  const index = JSON.parse(await fs.readFile(vault.indexPath, "utf8"));
  assert.equal(index.documents[0].tabs.length, 1);
});

test("a tab moved to another document keeps its content", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  await vault.createDocument({ title: "A", tabs: [{ title: "t", content: "moved: 1\n" }] });
  await vault.createDocument({ title: "B", tabs: [{ title: "u", content: "b: 1\n" }] });
  const loaded = await loadForSave(vault);
  const a = loaded.state.documents.find((doc) => doc.title === "A");
  const b = loaded.state.documents.find((doc) => doc.title === "B");
  const [tab] = a.tabs;
  b.tabs.push(tab);
  loaded.state.documents = [b];

  const result = await saveWith(vault, loaded);
  assert.deepEqual(result.data.removed, []);
  const { data } = await vault.loadState();
  const moved = data.state.documents.find((doc) => doc.id === b.id).tabs.find((candidate) => candidate.id === tab.id);
  assert.equal(moved.content, "moved: 1\n");
  assert.equal(await fs.access(vault.tabPath(a.id, tab.id)).then(() => true, () => false), false);
});

test("a listed tab with no file comes back from its trash copy", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const created = await vault.createDocument({ title: "A", tabs: [{ title: "tab", content: "keep: me\n" }] });
  const { document } = created.data;
  const tabId = document.tabs[0].id;
  // What an older version left after moving a tab between documents
  await fs.rm(vault.tabPath(document.id, tabId));
  await fs.mkdir(path.join(root, ".trash"), { recursive: true });
  await fs.writeFile(path.join(root, ".trash", `2026-12-01T00-00-00-000Z-tab-${tabId}.yaml`), "keep: me\n");

  const { data } = await vault.loadState();
  assert.equal(data.state.documents[0].tabs[0].content, "keep: me\n");
  assert.deepEqual(data.recovered, [tabId]);
  assert.equal(await fs.readFile(vault.tabPath(document.id, tabId), "utf8"), "keep: me\n");
  assert.ok(data.hashes[tabId]);
});

function fakeConflicts(versions, { onList } = {}) {
  const calls = { list: 0, resolved: [] };
  return {
    calls,
    list: async (files) => {
      calls.list += 1;
      await onList?.();
      return Object.fromEntries(Object.entries(versions()).filter(([file]) => files.includes(file)));
    },
    resolve: async (ids) => {
      calls.resolved.push(ids);
    },
  };
}

async function makeCloudVault(versions, options) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-cloud-"));
  const cloud = fakeConflicts(versions, options);
  const vault = new Vault(root, { cloudConflicts: cloud, conflictScanIntervalMs: 0 });
  await vault.ensure();
  return { vault, root, cloud, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test("a tab file's conflict version with new content becomes a conflict copy, once", async (t) => {
  let versions = {};
  const { vault, cloud, cleanup } = await makeCloudVault(() => versions);
  t.after(cleanup);
  const created = await vault.createDocument({ title: "A", tabs: [{ title: "memo", content: "mac: 1\n" }] });
  const { document } = created.data;
  const tabId = document.tabs[0].id;
  const file = vault.tabPath(document.id, tabId);
  versions = { [file]: [{ id: "v1", content: "iphone: 1\n" }] };

  const { data } = await vault.loadState();
  const tabs = data.state.documents[0].tabs;
  assert.deepEqual(tabs.map((tab) => tab.title), ["memo", "memo（競合コピー）"]);
  assert.equal(tabs[1].content, "iphone: 1\n");
  assert.deepEqual(cloud.calls.resolved, [{ [file]: ["v1"] }]);

  // Seen again (say, resolving failed): no second copy
  await vault.loadState();
  const again = await vault.loadState();
  assert.equal(again.data.state.documents[0].tabs.length, 2);
});

test("a conflict version the tab already had (.history or now) adds no copy", async (t) => {
  let versions = {};
  const { vault, cloud, cleanup } = await makeCloudVault(() => versions);
  t.after(cleanup);
  const created = await vault.createDocument({ title: "A", tabs: [{ title: "memo", content: "v: 1\n" }] });
  const { document } = created.data;
  const tabId = document.tabs[0].id;
  const loaded = await loadForSave(vault);
  loaded.state.documents[0].tabs[0].content = "v: 2\n";
  await saveWith(vault, loaded); // "v: 1" goes to .history
  const file = vault.tabPath(document.id, tabId);
  versions = { [file]: [{ id: "old", content: "v: 1\n" }, { id: "same", content: "v: 2\n" }] };

  const { data } = await vault.loadState();
  assert.equal(data.state.documents[0].tabs.length, 1);
  assert.deepEqual(cloud.calls.resolved.at(-1), { [file]: ["old", "same"] });
});

test("index.json conflict versions bring back tabs; a version whose file is missing waits", async (t) => {
  let versions = {};
  const { vault, root, cloud, cleanup } = await makeCloudVault(() => versions);
  t.after(cleanup);
  const created = await vault.createDocument({ title: "A", tabs: [{ title: "one", content: "a: 1\n" }] });
  const { document } = created.data;
  const index = JSON.parse(await fs.readFile(vault.indexPath, "utf8"));
  const withTab = (id, title) => {
    const copy = structuredClone(index);
    copy.documents[0].tabs.push({ id, title, createdAt: 1, updatedAt: 1 });
    return JSON.stringify(copy);
  };
  await fs.writeFile(vault.tabPath(document.id, "tab-arrived"), "b: 1\n");
  versions = {
    [vault.indexPath]: [
      { id: "has-file", content: withTab("tab-arrived", "from iPhone") },
      { id: "no-file", content: withTab("tab-late", "not here yet") },
    ],
  };

  const { data } = await vault.loadState();
  assert.deepEqual(data.state.documents[0].tabs.map((tab) => tab.title), ["one", "from iPhone"]);
  assert.deepEqual(cloud.calls.resolved.at(-1), { [vault.indexPath]: ["has-file"] });
  assert.ok(root);
});

test("a conflict version of a tab deleted meanwhile is kept as a copy", async (t) => {
  let versions = {};
  let deleteDuringScan = null;
  const { vault, cleanup } = await makeCloudVault(() => versions, {
    onList: () => deleteDuringScan?.(),
  });
  t.after(cleanup);
  const created = await vault.createDocument({
    title: "A",
    tabs: [{ title: "keep", content: "k: 1\n" }, { title: "gone", content: "g: 1\n" }],
  });
  const { document } = created.data;
  const gone = document.tabs[1];
  const file = vault.tabPath(document.id, gone.id);
  versions = { [file]: [{ id: "v", content: "g: from iPhone\n" }] };
  // The tab is deleted on the Mac between the scan and taking the versions in
  deleteDuringScan = () => {
    deleteDuringScan = null;
    return vault.deleteTab(gone.id);
  };

  const { data } = await vault.loadState();
  const titles = data.state.documents[0].tabs.map((tab) => tab.title);
  assert.deepEqual(titles, ["keep", "gone（競合コピー）"]);
});

test("the conflict scan runs outside the lock and is spaced out", async (t) => {
  let lockedDuringList = null;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-cloud-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cloud = {
    lists: 0,
    list: async () => {
      cloud.lists += 1;
      lockedDuringList = await fs.access(path.join(root, ".lock")).then(() => true, () => false);
      return {};
    },
    resolve: async () => {},
  };
  const vault = new Vault(root, { cloudConflicts: cloud, conflictScanIntervalMs: 60_000 });
  await vault.createDocument({ title: "A", tabs: [{ title: "t", content: "" }] });
  const loaded = await loadForSave(vault);
  await saveWith(vault, loaded);
  await vault.loadState();
  assert.equal(lockedDuringList, false, "osascript ran while holding the lock");
  assert.equal(cloud.lists, 1);
});

test("editTab insert keeps the trailing-newline state and places blocks correctly", async () => {
  const { vault } = await makeVault();
  const created = await vault.createDocument({
    title: "D",
    tabs: [{ title: "a", content: "a\nb\n" }, { title: "b", content: "a\nb" }],
  });
  const [withNl, withoutNl] = created.data.document.tabs;
  const insert = async (tab, args) => {
    const read = await vault.readTab(tab.id);
    await vault.editTab({ tabId: tab.id, baseHash: read.data.hash, mode: "insert", ...args });
    return (await vault.readTab(tab.id)).data.content;
  };
  assert.equal(await insert(withNl, { text: "x" }), "a\nb\nx\n");
  assert.equal(await insert(withNl, { text: "m", afterLine: 1 }), "a\nm\nb\nx\n");
  assert.equal(await insert(withNl, { text: "top", afterLine: 0 }), "top\na\nm\nb\nx\n");
  assert.equal(await insert(withoutNl, { text: "x" }), "a\nb\nx");
  assert.equal(await insert(withoutNl, { text: "m", afterLine: 1 }), "a\nm\nb\nx");
});

test("editTab replaceText accepts a partial hash from a truncated read but replace rejects it", async () => {
  const { vault } = await makeVault();
  const full = Array.from({ length: 2500 }, (_, i) => `k${i}: ${i}`).join("\n") + "\n";
  const created = await vault.createDocument({ title: "D", tabs: [{ title: "a", content: full }] });
  const tabId = created.data.document.tabs[0].id;
  const read = await vault.readTab(tabId);
  assert.equal(read.data.truncated, true);
  assert.ok(read.data.hash.startsWith("partial:"));
  await assert.rejects(
    vault.editTab({ tabId, baseHash: read.data.hash, mode: "replace", content: read.data.content }),
    { code: "INVALID_ARGUMENT" }
  );
  await vault.editTab({ tabId, baseHash: read.data.hash, mode: "replaceText", oldText: "k5: 5\n", newText: "k5: five\n" });
  const after = (await vault.readTab(tabId, { limit: 5000 })).data;
  assert.equal(after.totalLines, 2501);
  assert.ok(after.content.includes("k5: five\n"));
  assert.ok(!after.hash.startsWith("partial:"));
});
