import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault, conflictCopyId, hashContent } from "../lib/vault.js";

async function makeVault() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-test-"));
  const vault = new Vault(root);
  await vault.ensure();
  return { vault, root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test("the optional .md extension migrates legacy notes and is used by subsequent saves", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "同期", tabs: [{ title: "メモ", content: "note: original\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const dir = path.join(root, "docs", "同期");
  const yaml = path.join(dir, "メモ.yaml");
  const foreign = path.join(dir, "メモ.md");
  const markdown = path.join(dir, "メモ_2.md");
  await fs.writeFile(foreign, "existing file\n");
  const index = await vault.readIndex();
  delete index.noteFileExtension;
  await vault.writeIndex(index);
  assert.equal(await vault.getNoteFileExtension(), "yaml");

  await vault.setNoteFileExtension("md");
  assert.equal(await fs.readFile(foreign, "utf8"), "existing file\n");
  assert.equal(await fs.readFile(markdown, "utf8"), "note: original\n");
  await assert.rejects(fs.access(yaml), { code: "ENOENT" });
  const reopened = new Vault(root);
  assert.equal(await reopened.getNoteFileExtension(), "md");
  const { data } = await reopened.loadState();
  data.state.documents[0].tabs[0].content = "note: modified\n";
  await reopened.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });
  assert.equal(await fs.readFile(markdown, "utf8"), "note: modified\n");
  assert.equal((await reopened.readTab(tabId)).data.content, "note: modified\n");

  await reopened.setNoteFileExtension("yaml");
  assert.equal(await fs.readFile(path.join(dir, "メモ_2.yaml"), "utf8"), "note: modified\n");
  await assert.rejects(fs.access(markdown), { code: "ENOENT" });
  assert.equal(await fs.readFile(foreign, "utf8"), "existing file\n");
});

test("changing extension preserves the basename assigned to each duplicate title", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  for (const content of ["id: first\n", "id: second\n"]) {
    await vault.createDocument({ title: "同名", tabs: [{ title: "メモ", content }] });
  }
  const dir = path.join(root, "docs", "同名");
  await vault.setNoteFileExtension("md");
  assert.equal(await fs.readFile(path.join(dir, "メモ.md"), "utf8"), "id: first\n");
  assert.equal(await fs.readFile(path.join(dir, "メモ_2.md"), "utf8"), "id: second\n");
});

test("an old ID-based path migrates without selecting a foreign Markdown file", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "同期", tabs: [{ title: "メモ", content: "owned: true\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const titleDir = path.join(root, "docs", "同期");
  const legacyDir = path.join(root, "docs", doc.id);
  await fs.mkdir(legacyDir);
  await fs.rename(path.join(titleDir, "メモ.yaml"), path.join(legacyDir, `${tabId}.yaml`));
  const index = await vault.readIndex();
  delete index.fileNames[tabId];
  await vault.writeIndex(index);
  const foreign = path.join(titleDir, `${tabId}.md`);
  await fs.writeFile(foreign, "foreign: true\n");

  await vault.setNoteFileExtension("md");
  assert.equal((await vault.readTab(tabId)).data.content, "owned: true\n");
  assert.equal(await fs.readFile(foreign, "utf8"), "foreign: true\n");
  assert.equal(await fs.readFile(path.join(titleDir, `${tabId}_2.md`), "utf8"), "owned: true\n");
});

test("a failed extension migration leaves the original file and index intact", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "同期", tabs: [{ title: "メモ", content: "keep: true\n" }],
  })).data.document;
  vault.writeIndex = async () => { throw new Error("index write failure"); };
  await assert.rejects(vault.setNoteFileExtension("md"), /index write failure/);
  assert.equal(await vault.getNoteFileExtension(), "yaml");
  assert.equal((await vault.readTab(doc.tabs[0].id)).data.content, "keep: true\n");
  assert.deepEqual(await fs.readdir(path.join(root, "docs", "同期")), ["メモ.yaml"]);
});

test("titles produce readable paths across collisions, reserved names and long Unicode", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const first = (await vault.createDocument({
    title: "同名", tabs: [{ title: "タブ", content: "first: true\n" }],
  })).data.document;
  const second = (await vault.createDocument({
    title: "同名", tabs: [{ title: "タブ", content: "second: true\n" }],
  })).data.document;
  assert.equal(await fs.readFile(path.join(root, "docs", "同名", "タブ.yaml"), "utf8"), "first: true\n");
  assert.equal(await fs.readFile(path.join(root, "docs", "同名", "タブ_2.yaml"), "utf8"), "second: true\n");
  assert.equal((await vault.readTab(first.tabs[0].id)).data.content, "first: true\n");
  assert.equal((await vault.readTab(second.tabs[0].id)).data.content, "second: true\n");

  await vault.updateDocument(first.id, { title: ".." });
  assert.deepEqual(await fs.readdir(path.join(root, "docs", first.id)), ["タブ.yaml"]);
  await vault.updateDocument(first.id, { title: "CON.notes" });
  await fs.access(path.join(root, "docs", "_CON.notes", "タブ.yaml"));

  const long = "資料📝".repeat(35);
  await vault.updateDocument(first.id, { title: long });
  const read = (await vault.readTab(first.tabs[0].id)).data;
  await vault.editTab({ tabId: read.tabId, baseHash: read.hash, mode: "replace", content: "long: true\n", title: long });
  assert.equal((await vault.readTab(read.tabId)).data.content, "long: true\n");
  assert.equal((await vault.readTab(second.tabs[0].id)).data.content, "second: true\n");
});

test("editor rename preserves old ID files and foreign destination files", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const doc = (await vault.createDocument({
    title: "旧名", tabs: [{ title: "タブ", content: "owned: true\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const index = await vault.readIndex();
  const legacyDir = path.join(root, "docs", doc.id);
  await fs.mkdir(legacyDir);
  const legacyFile = path.join(legacyDir, `${tabId}.yaml`);
  await fs.rename(path.join(root, "docs", "旧名", "タブ.yaml"), legacyFile);
  delete index.fileNames[tabId];
  await vault.writeIndex(index);

  const otherDir = path.join(root, "docs", "新名");
  const otherFile = path.join(otherDir, "タブ.yaml");
  await fs.mkdir(otherDir);
  await fs.writeFile(otherFile, "foreign: true\n");
  const { data } = await vault.loadState();
  data.state.documents[0].title = "新名";
  await vault.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });
  assert.equal(await fs.readFile(otherFile, "utf8"), "foreign: true\n");
  assert.equal(await fs.readFile(path.join(otherDir, "タブ_2.yaml"), "utf8"), "owned: true\n");
  assert.equal((await vault.readTab(tabId)).data.content, "owned: true\n");
  await assert.rejects(fs.access(legacyFile), { code: "ENOENT" });
});

test("recovers a legacy filename shortened in the index", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const title = "A".repeat(65);
  const tabTitle = "B".repeat(65);
  const doc = (await vault.createDocument({
    title, tabs: [{ title: tabTitle, content: "legacy: true\n" }],
  })).data.document;
  const tabId = doc.tabs[0].id;
  const index = await vault.readIndex();
  const legacyName = `${title} - ${tabTitle}`;
  const dir = path.join(root, "docs", title);
  const newPath = path.join(dir, `${tabTitle}.yaml`);
  const oldPath = path.join(dir, `${legacyName}.yaml`);
  await fs.rename(newPath, oldPath);
  index.fileNames[tabId] = legacyName.slice(0, 80);
  await vault.writeIndex(index);
  assert.equal((await vault.readTab(tabId)).data.content, "legacy: true\n");
  const { data } = await vault.loadState();
  await vault.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });
  assert.equal(await fs.readFile(newPath, "utf8"), "legacy: true\n");
  await assert.rejects(fs.access(oldPath), { code: "ENOENT" });
});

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

test("moving the last tab out of a removed document preserves its content", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  await vault.setNoteFileExtension("md");
  const content = "note: moved\n";
  const source = (await vault.createDocument({
    title: "移動元",
    tabs: [{ title: "メモ", content }],
  })).data.document;
  const target = (await vault.createDocument({
    title: "移動先",
    tabs: [{ title: "メモ", content: "note: existing\n" }],
  })).data.document;
  const { data } = await vault.loadState();
  const [from, to] = [source, target].map(({ id }) =>
    data.state.documents.find((doc) => doc.id === id)
  );
  const [moved] = from.tabs;
  to.tabs.push(moved);
  data.state.documents = [to];
  data.state.activeDocumentId = to.id;

  const saved = await vault.saveState({
    state: data.state,
    baseHashes: data.hashes,
    baseDocIds: data.baseDocIds,
  });

  assert.deepEqual(saved.data.removed, []);
  assert.deepEqual(saved.data.removedDocuments, [from.id]);
  assert.deepEqual(await fs.readdir(vault.trashDir), []);
  const reloaded = (await vault.loadState()).data.state.documents;
  assert.deepEqual(reloaded.map(({ id }) => id), [to.id]);
  assert.deepEqual(reloaded[0].tabs.map((tab) => tab.content), ["note: existing\n", content]);
  assert.equal(reloaded[0].tabs[1].id, moved.id);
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

test("a tab whose file is briefly missing stays in the index and is found again", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [
      { title: "A", content: "a: 1\n" },
      { title: "B", content: "b: 1\n" },
    ],
  });
  const tabB = created.data.document.tabs[1];
  const loaded = await vault.loadState();
  // While iCloud is still delivering, or another device is renaming, only the file is briefly missing
  const fileB = path.join(root, "docs", "ノート", "B.yaml");
  await fs.unlink(fileB);

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.deepEqual(saved.data.removed, []);
  assert.deepEqual(saved.data.conflicts, []);
  // A tab nobody touched is not rewritten; it keeps its base and waits
  assert.equal(saved.data.hashes[tabB.id], loaded.data.hashes[tabB.id]);
  assert.deepEqual(await fs.readdir(vault.trashDir), []);
  const again = await vault.saveState({
    state: loaded.data.state,
    baseHashes: saved.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.deepEqual(again.data.removed, []);
  await assert.rejects(fs.access(fileB));

  // The file that arrives late is found by its recorded name
  await fs.writeFile(fileB, "b: 2\n");
  const reloaded = await vault.loadState();
  assert.deepEqual(
    reloaded.data.state.documents[0].tabs.map((tab) => tab.content),
    ["a: 1\n", "b: 2\n"]
  );
});

test("a tab file still in the other extension is read until it is migrated", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);

  const doc = (await vault.createDocument({
    title: "同期", tabs: [{ title: "メモ", content: "note: yaml\n" }],
  })).data.document;
  // Another device switched to .md, and only index.json has arrived so far
  const index = await vault.readIndex();
  await vault.writeIndex({ ...index, noteFileExtension: "md" });

  const loaded = await vault.loadState();
  const tabId = doc.tabs[0].id;
  assert.equal(loaded.data.state.documents[0].tabs[0].content, "note: yaml\n");
  assert.equal(loaded.data.hashes[tabId], hashContent("note: yaml\n"));

  // The next save moves it to the chosen extension
  loaded.data.state.documents[0].tabs[0].content = "note: md\n";
  await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.deepEqual(await fs.readdir(path.join(root, "docs", "同期")), ["メモ.md"]);
  assert.equal((await vault.readTab(tabId)).data.content, "note: md\n");
});

async function onlyNoteFile(vault) {
  const [folder] = await fs.readdir(vault.docsDir);
  const dir = path.join(vault.docsDir, folder);
  const name = (await fs.readdir(dir)).find(
    (entry) => entry.endsWith(".yaml") || entry.endsWith(".md")
  );
  return path.join(dir, name);
}

test("a tab file that went missing is not rewritten as empty", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "a: 1\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  await fs.unlink(await onlyNoteFile(vault));

  // A tab whose file alone is gone is read with no content and no hash
  const loaded = await vault.loadState();
  assert.equal(loaded.data.state.documents[0].tabs[0].content, "");
  assert.equal(loaded.data.hashes[tabId], undefined);
  assert.deepEqual(loaded.data.recovered, []);

  // Saving it as it is must not create an empty file again
  await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  const folder = (await fs.readdir(vault.docsDir))[0];
  const left = (await fs.readdir(path.join(vault.docsDir, folder))).filter(
    (entry) => entry.endsWith(".yaml") || entry.endsWith(".md")
  );
  assert.deepEqual(left, []);

  // The tab stays in the index
  const reloaded = await vault.loadState();
  assert.equal(reloaded.data.state.documents[0].tabs.length, 1);
});

test("a tab whose file is missing is restored from the newest copy and written back", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "a: 1\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  await fs.unlink(await onlyNoteFile(vault));
  // The trash copy made at deletion is newer than the history copy made before the last overwrite
  const historyDir = path.join(vault.historyDir, tabId);
  await fs.mkdir(historyDir, { recursive: true });
  await fs.writeFile(
    path.join(historyDir, "2026-01-01T00-00-00-000Z-abcdef.yaml"),
    "a: 0\n"
  );
  await fs.writeFile(
    path.join(vault.trashDir, `2026-02-01T00-00-00-000Z-tab-${tabId}.yaml`),
    "a: 1\n"
  );

  const loaded = await vault.loadState();
  assert.deepEqual(loaded.data.recovered, [tabId]);
  assert.equal(loaded.data.state.documents[0].tabs[0].content, "a: 1\n");
  // Written back on load (as upstream does), so the load returns its hash
  assert.equal(loaded.data.hashes[tabId], hashContent("a: 1\n"));
  assert.equal((await vault.readTab(tabId)).data.content, "a: 1\n");

  const saved = await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  assert.deepEqual(saved.data.conflicts, []);
  assert.equal((await vault.readTab(tabId)).data.content, "a: 1\n");
  assert.match(saved.data.hashes[tabId], /^sha256:/);
});

test("a missing tab file is not restored from an overwrite copy, which is one version old", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);

  const created = await vault.createDocument({
    title: "ノート",
    tabs: [{ title: "タブ 1", content: "a: 1\n" }],
  });
  const tabId = created.data.document.tabs[0].id;
  const historyDir = path.join(vault.historyDir, tabId);
  await fs.mkdir(historyDir, { recursive: true });
  await fs.writeFile(
    path.join(vault.trashDir, `2026-01-01T00-00-00-000Z-tab-${tabId}.yaml`),
    "a: 0\n"
  );
  await fs.writeFile(
    path.join(historyDir, "2026-02-01T00-00-00-000Z-abcdef.yaml"),
    "a: 1\n"
  );
  // It may only be on its way over iCloud
  await fs.unlink(await onlyNoteFile(vault));

  const loaded = await vault.loadState();
  assert.deepEqual(loaded.data.recovered, []);
  assert.equal(loaded.data.state.documents[0].tabs[0].content, "");

  await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  // An older version is not written back
  const [folder] = await fs.readdir(vault.docsDir);
  assert.deepEqual(await fs.readdir(path.join(vault.docsDir, folder)), []);
});


/* ---------- index.json の書き込みを減らす・iCloud の競合 ---------- */

test("a body-only save leaves index.json alone and the file time becomes updatedAt", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  await vault.createDocument({ title: "A", tabs: [{ title: "メモ", content: "a: 1\n" }, { title: "別", content: "b: 1\n" }] });
  const before = await fs.readFile(vault.indexPath, "utf8");
  const { data } = await vault.loadState();
  const doc = data.state.documents[0];
  doc.tabs[0].content = "a: 2\n";
  doc.tabs[0].updatedAt = doc.updatedAt = Date.now() + 5000;
  data.state.activeDocumentId = doc.id;
  doc.activeTabId = doc.tabs[1].id; // Switching the open tab is not a structural change either
  await vault.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });

  assert.equal(await fs.readFile(vault.indexPath, "utf8"), before);
  assert.equal(await fs.readFile(path.join(root, "docs", "A", "メモ.yaml"), "utf8"), "a: 2\n");
  // Whole seconds: a time with milliseconds can come back 1ms off from fs.stat
  const future = new Date(Math.floor(Date.now() / 1000) * 1000 + 60_000);
  await fs.utimes(path.join(root, "docs", "A", "メモ.yaml"), future, future);
  const reloaded = (await vault.loadState()).data.state.documents[0];
  assert.equal(reloaded.tabs[0].updatedAt, future.getTime());
  assert.equal(reloaded.updatedAt, future.getTime());
  assert.equal((await vault.listDocuments()).data.documents[0].updatedAt, future.getTime());
});

test("a structural change such as a tab rename still writes index.json", async (t) => {
  const { vault, cleanup } = await makeVault();
  t.after(cleanup);
  await vault.createDocument({ title: "A", tabs: [{ title: "メモ", content: "a: 1\n" }] });
  const { data } = await vault.loadState();
  data.state.documents[0].tabs[0].title = "改名";
  await vault.saveState({ state: data.state, baseHashes: data.hashes, baseDocIds: data.baseDocIds });
  assert.equal((await vault.readIndex()).documents[0].tabs[0].title, "改名");
});

function fakeConflicts() {
  const fake = { versions: {}, resolved: {} };
  fake.list = async (files) => Object.fromEntries(
    files.filter((file) => fake.versions[file]?.length).map((file) => [file, fake.versions[file]])
  );
  fake.resolve = async (ids) => {
    for (const [file, list] of Object.entries(ids)) {
      fake.resolved[file] = [...(fake.resolved[file] ?? []), ...list];
      fake.versions[file] = (fake.versions[file] ?? []).filter((version) => !list.includes(version.id));
    }
  };
  return fake;
}

test("tabs and documents only in an iCloud conflict version of index.json come back", async (t) => {
  const { root, cleanup } = await makeVault();
  t.after(cleanup);
  const conflicts = fakeConflicts();
  const vault = new Vault(root, { cloudConflicts: conflicts, conflictScanIntervalMs: 0 });
  const doc = (await vault.createDocument({ title: "A", tabs: [{ title: "メモ", content: "a: 1\n" }] })).data.document;
  const winner = await vault.readIndex();

  // The losing version: tab "別" in A, a new document B, and the deleted tab "消した"
  const lost = structuredClone(winner);
  lost.documents[0].tabs.push({ id: "tab-lost", title: "別", createdAt: 1, updatedAt: 1 });
  lost.documents[0].tabs.push({ id: "tab-deleted", title: "消した", createdAt: 1, updatedAt: 1 });
  lost.fileNames["tab-lost"] = "別";
  lost.fileNames["tab-deleted"] = "消した";
  lost.documents.push({ id: "doc-lost", title: "B", activeTabId: "tab-b", createdAt: 1, updatedAt: 1,
    tabs: [{ id: "tab-b", title: "B1", createdAt: 1, updatedAt: 1 }] });
  lost.fileNames["tab-b"] = "B1";
  await fs.writeFile(path.join(root, "docs", "A", "別.yaml"), "lost: 1\n");
  await fs.writeFile(path.join(root, "docs", "A", "消した.yaml"), "deleted: 1\n");
  await fs.mkdir(path.join(root, "docs", "B"), { recursive: true });
  await fs.writeFile(path.join(root, "docs", "B", "B1.yaml"), "b: 1\n");
  await fs.writeFile(path.join(root, ".trash", "2026-12-08T00-00-00-000Z-tab-tab-deleted.yaml"), "deleted: 1\n");
  conflicts.versions[vault.indexPath] = [{ id: "v1", content: JSON.stringify(lost), savedBy: "iPhone" }];

  const { data } = await vault.loadState();
  assert.deepEqual(data.state.documents.map((entry) => entry.id), [doc.id, "doc-lost"]);
  assert.deepEqual(data.state.documents[0].tabs.map((tab) => tab.content), ["a: 1\n", "lost: 1\n"]);
  assert.equal(data.state.documents[1].tabs[0].content, "b: 1\n");
  assert.deepEqual(conflicts.resolved[vault.indexPath], ["v1"]);
});

test("a different body in an iCloud conflict version of a tab file becomes a conflict copy once", async (t) => {
  const { root, cleanup } = await makeVault();
  t.after(cleanup);
  const conflicts = fakeConflicts();
  const vault = new Vault(root, { cloudConflicts: conflicts, conflictScanIntervalMs: 0 });
  const doc = (await vault.createDocument({ title: "A", tabs: [{ title: "メモ", content: "mine: 1\n" }] })).data.document;
  const file = path.join(root, "docs", "A", "メモ.yaml");
  conflicts.versions[file] = [
    { id: "same", content: "mine: 1\n" },
    { id: "theirs", content: "theirs: 1\n" },
  ];

  const tabs = (await vault.loadState()).data.state.documents[0].tabs;
  assert.deepEqual(tabs.map((tab) => [tab.title, tab.content]), [
    ["メモ", "mine: 1\n"],
    ["メモ（競合コピー）", "theirs: 1\n"],
  ]);
  assert.equal(tabs[1].id, conflictCopyId(doc.tabs[0].id, "theirs: 1\n"));
  assert.deepEqual(conflicts.resolved[file], ["same", "theirs"]);

  // The same conflict arriving again (another device has not resolved it yet) adds no second copy
  conflicts.versions[file] = [{ id: "again", content: "theirs: 1\n" }];
  assert.equal((await vault.loadState()).data.state.documents[0].tabs.length, 2);
});

test("an index conflict version waits while one of its new tabs has no file yet", async (t) => {
  const { root, cleanup } = await makeVault();
  t.after(cleanup);
  const conflicts = fakeConflicts();
  const vault = new Vault(root, { cloudConflicts: conflicts, conflictScanIntervalMs: 0 });
  await vault.createDocument({ title: "A", tabs: [{ title: "メモ", content: "a: 1\n" }] });
  const lost = await vault.readIndex();
  lost.documents[0].tabs.push({ id: "tab-late", title: "遅れて", createdAt: 1, updatedAt: 1 });
  lost.fileNames["tab-late"] = "遅れて";
  conflicts.versions[vault.indexPath] = [{ id: "v1", content: JSON.stringify(lost) }];

  assert.equal((await vault.loadState()).data.state.documents[0].tabs.length, 1);
  assert.equal(conflicts.resolved[vault.indexPath], undefined, "kept for the next scan");

  await fs.writeFile(path.join(root, "docs", "A", "遅れて.yaml"), "late: 1\n");
  const tabs = (await vault.loadState()).data.state.documents[0].tabs;
  assert.deepEqual(tabs.map((tab) => tab.content), ["a: 1\n", "late: 1\n"]);
  assert.deepEqual(conflicts.resolved[vault.indexPath], ["v1"]);
});

test("a deleted conflict copy is not made again from the same conflict version", async (t) => {
  const { root, cleanup } = await makeVault();
  t.after(cleanup);
  const conflicts = fakeConflicts();
  const vault = new Vault(root, { cloudConflicts: conflicts, conflictScanIntervalMs: 0 });
  const doc = (await vault.createDocument({ title: "A", tabs: [{ title: "メモ", content: "mine: 1\n" }] })).data.document;
  const copyId = conflictCopyId(doc.tabs[0].id, "theirs: 1\n");
  await fs.writeFile(path.join(root, ".trash", `2026-12-08T00-00-00-000Z-tab-${copyId}.yaml`), "theirs: 1\n");
  const file = path.join(root, "docs", "A", "メモ.yaml");
  conflicts.versions[file] = [{ id: "theirs", content: "theirs: 1\n" }];

  assert.equal((await vault.loadState()).data.state.documents[0].tabs.length, 1);
  assert.deepEqual(conflicts.resolved[file], ["theirs"]);
});

/* ---------- Fewer index.json writes, missing files, moves, iCloud conflicts ---------- */

async function loadForSave(vault) {
  const { data } = await vault.loadState();
  return { state: structuredClone(data.state), hashes: data.hashes, baseDocIds: data.baseDocIds };
}

function saveWith(vault, loaded) {
  return vault.saveState({ state: loaded.state, baseHashes: loaded.hashes, baseDocIds: loaded.baseDocIds });
}

// The file a tab is saved in (folders and files are named after titles; see tabPath).
// A tab the index does not list gets its id as the file name
async function noteFile(vault, docId, tabId) {
  const index = await vault.readIndex();
  const doc = index.documents.find((candidate) => candidate.id === docId);
  const tab = doc?.tabs.find((candidate) => candidate.id === tabId) ?? { id: tabId, title: "" };
  return vault.tabPath(doc, tab, index.fileNames, index.noteFileExtension);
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
  await fs.utimes(await noteFile(vault, document.id, document.tabs[0].id), later, later);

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
  const file = await noteFile(vault, document.id, document.tabs[0].id);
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
  const oldFile = await noteFile(vault, a.id, tab.id);
  b.tabs.push(tab);
  loaded.state.documents = [b];

  const result = await saveWith(vault, loaded);
  assert.deepEqual(result.data.removed, []);
  const { data } = await vault.loadState();
  const moved = data.state.documents.find((doc) => doc.id === b.id).tabs.find((candidate) => candidate.id === tab.id);
  assert.equal(moved.content, "moved: 1\n");
  assert.equal(await fs.access(oldFile).then(() => true, () => false), false);
});

test("a listed tab with no file comes back from its trash copy", async (t) => {
  const { vault, root, cleanup } = await makeVault();
  t.after(cleanup);
  const created = await vault.createDocument({ title: "A", tabs: [{ title: "tab", content: "keep: me\n" }] });
  const { document } = created.data;
  const tabId = document.tabs[0].id;
  // What an older version left after moving a tab between documents
  const file = await noteFile(vault, document.id, tabId);
  await fs.rm(file);
  await fs.mkdir(path.join(root, ".trash"), { recursive: true });
  await fs.writeFile(path.join(root, ".trash", `2026-12-01T00-00-00-000Z-tab-${tabId}.yaml`), "keep: me\n");

  const { data } = await vault.loadState();
  assert.equal(data.state.documents[0].tabs[0].content, "keep: me\n");
  assert.deepEqual(data.recovered, [tabId]);
  assert.equal(await fs.readFile(file, "utf8"), "keep: me\n");
  assert.ok(data.hashes[tabId]);
});

function fakeCloud(versions, { onList } = {}) {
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
  const cloud = fakeCloud(versions, options);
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
  const file = await noteFile(vault, document.id, tabId);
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
  const file = await noteFile(vault, document.id, tabId);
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
  await fs.writeFile(await noteFile(vault, document.id, "tab-arrived"), "b: 1\n");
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
  const file = await noteFile(vault, document.id, gone.id);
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
