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

function startHost(t, env) {
  const child = spawn(HOST_COMMAND, HOST_ARGS, {
    cwd: path.resolve(HERE, ".."),
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());

  const pending = new Map();
  let input = Buffer.alloc(0);
  let nextId = 1;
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

  return function request(op, payload = {}) {
    const id = nextId++;
    const body = Buffer.from(JSON.stringify({ id, op, ...payload }), "utf8");
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([header, body]));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${op} timed out`)), 10000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  };
}

const STATE = {
  documents: [
    {
      id: "doc-1",
      title: "ノート",
      createdAt: 1,
      updatedAt: 1,
      activeTabId: "tab-1",
      tabs: [{ id: "tab-1", title: "タブ", content: "a: 1\n", createdAt: 1, updatedAt: 1 }],
    },
  ],
  activeDocumentId: "doc-1",
};

test("the host reports and switches its vault folder", { timeout: 30000 }, async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "sympl-host-location-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const configDir = path.join(home, "config");
  const first = path.join(home, "Documents", "Sympl");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({ vaultPath: first }));

  const env = { ...process.env, HOME: home, SYMPL_CONFIG_DIR: configDir };
  delete env.SYMPL_VAULT;
  delete env.YAML_NOTES_VAULT;
  const request = startHost(t, env);

  const located = await request("getLocation");
  assert.equal(located.ok, true);
  assert.equal(located.data.root, first);
  assert.equal(located.data.base, "documents");
  assert.equal(located.data.envOverride, false);

  assert.equal((await request("save", { state: STATE, baseHashes: {}, baseDocIds: [] })).ok, true);

  const second = path.join(home, "elsewhere", "notes");
  const switched = await request("setLocation", { base: "custom", path: second });
  assert.equal(switched.ok, true);
  assert.equal(switched.data.root, second);
  assert.equal((await request("hello")).data.root, second);
  assert.equal((await request("load")).data.state.documents.length, 0);

  const config = JSON.parse(await fs.readFile(path.join(configDir, "config.json"), "utf8"));
  assert.equal(config.vaultPath, second);

  // The original location still has notes, so switching back without confirmation is not allowed
  const back = await request("setLocation", { base: "documents", rootName: "Sympl" });
  assert.equal(back.ok, false);
  assert.equal(back.error.code, "CONFLICT");
  const confirmed = await request("setLocation", { base: "documents", rootName: "Sympl", confirm: true });
  assert.equal(confirmed.ok, true);
  assert.equal((await request("load")).data.state.documents.length, 1);
});
