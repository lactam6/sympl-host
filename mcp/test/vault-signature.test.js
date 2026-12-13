import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Vault } from "../lib/vault.js";
import { acknowledge, collectEntries, entryKey, sameEntries } from "../lib/vault-signature.js";

test("own writes become known, while a change from another device during the save stays visible", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-signature-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const written = new Set();
  const vault = new Vault(root, {
    onWrite: (file) => {
      const key = entryKey(vault, file);
      if (key) written.add(key);
    },
  });
  await vault.ensure();
  await vault.createDocument({ title: "A", tabs: [{ title: "tab", content: "a: 1\n" }] });
  await vault.createDocument({ title: "B", tabs: [{ title: "tab", content: "b: 1\n" }] });
  const loaded = await vault.loadState();
  const known = await collectEntries(vault);
  assert.ok(known.has("index") && known.has("A/tab.yaml") && known.has("B/tab.yaml"));
  written.clear();

  // A change from iOS arrives, then the editor saves the other document
  await fs.writeFile(path.join(root, "docs", "B", "tab.yaml"), "b: from another device\n");
  loaded.data.state.documents.find((doc) => doc.title === "A").tabs[0].content = "a: 2\n";
  await vault.saveState({
    state: loaded.data.state,
    baseHashes: loaded.data.hashes,
    baseDocIds: loaded.data.baseDocIds,
  });
  // A text-only save leaves the index structure as it is, so index.json is not written
  assert.deepEqual([...written].sort(), ["A/tab.yaml"]);

  const current = await collectEntries(vault);
  const next = acknowledge(known, current, written);
  assert.equal(next.get("A/tab.yaml"), current.get("A/tab.yaml"));
  assert.equal(next.get("index"), current.get("index"));
  assert.equal(next.get("B/tab.yaml"), known.get("B/tab.yaml"));
  assert.equal(sameEntries(next, current), false, "the other device's change was absorbed");
});

test("entry keys cover the index and note files only", () => {
  const vault = new Vault(path.join(os.tmpdir(), "sympl-keys"));
  assert.equal(entryKey(vault, vault.indexPath), "index");
  assert.equal(entryKey(vault, path.join(vault.docsDir, "ノート", "タブ.md")), "ノート/タブ.md");
  assert.equal(entryKey(vault, path.join(vault.docsDir, "ノート", "タブ.yaml.tmp-1-x")), null);
  assert.equal(entryKey(vault, path.join(vault.historyDir, "tab-a", "x.yaml")), null);
});
