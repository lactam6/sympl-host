// Run sympl-host setup / status / uninstall with a temp folder as home.
// Nothing real in Chrome or Claude is touched (claude is a fake that only records arguments).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { browsers, findUnpackedSymplIds, mergeOrigins, STORE_EXTENSION_ID } from "../lib/setup/chrome.js";
import { claudeDesktopConfigPath } from "../lib/setup/clients.js";
import { createContext } from "../lib/setup/context.js";
import { stableBinPath } from "../lib/setup/runtime.js";
import { VERSION } from "../lib/version.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "cli.js");
const TARGET = process.env.SYMPL_TEST_TARGET || "";

// The local source or the distributed form (same decision as test/target.js)
function cli(args) {
  if (!TARGET) return [process.execPath, [CLI, ...args]];
  if (TARGET.endsWith(".mjs")) return [process.execPath, [TARGET, ...args]];
  return [TARGET, args];
}

const pkg = JSON.parse(fs.readFileSync(path.resolve(HERE, "..", "package.json"), "utf8"));

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sympl-setup-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, "fakebin");
  fs.mkdirSync(bin);
  const log = path.join(home, "claude.log");
  // Fake claude: record the arguments one line at a time. mcp get returns the recorded add content
  fs.writeFileSync(
    path.join(bin, "claude"),
    `#!/bin/sh
echo "$*" >> "${log}"
if [ "$1 $2" = "mcp get" ]; then grep '^mcp add' "${log}" | tail -1; fi
exit 0
`,
    { mode: 0o755 }
  );
  const env = {
    HOME: home,
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: "C",
  };
  const ctx = createContext({ home, env });
  const run = (...args) => spawnSync(...cli(args), { env, encoding: "utf8" });
  return { home, env, ctx, log, run };
}

test("package.json and the code agree on the version", () => {
  assert.equal(pkg.version, VERSION);
});

test("stableBinPath turns a Homebrew Cellar path into the prefix bin path", () => {
  const exists = (p) => p === "/opt/homebrew/bin/node";
  assert.equal(stableBinPath("/opt/homebrew/Cellar/node/25.9.0/bin/node", exists), "/opt/homebrew/bin/node");
  assert.equal(stableBinPath("/Users/a/.nvm/versions/node/v20/bin/node", exists), "/Users/a/.nvm/versions/node/v20/bin/node");
});

test("mergeOrigins keeps the existing extensions", () => {
  assert.deepEqual(mergeOrigins([`chrome-extension://${"a".repeat(32)}/`], [STORE_EXTENSION_ID]), [
    `chrome-extension://${"a".repeat(32)}/`,
    `chrome-extension://${STORE_EXTENSION_ID}/`,
  ]);
});

test("findUnpackedSymplIds finds a Sympl folder loaded unpacked, and nothing else", (t) => {
  const { ctx } = sandbox(t);
  const profile = path.join(browsers(ctx)[0].profile, "Default");
  fs.mkdirSync(profile, { recursive: true });
  const sympl = path.join(ctx.home, "src", "sympl");
  const other = path.join(ctx.home, "src", "other");
  fs.mkdirSync(sympl, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(sympl, "vault-client.js"), "");
  fs.writeFileSync(path.join(sympl, "manifest.json"), JSON.stringify({ permissions: ["nativeMessaging"] }));
  fs.writeFileSync(path.join(other, "manifest.json"), JSON.stringify({ permissions: ["nativeMessaging"] }));
  const symplId = "b".repeat(32);
  fs.writeFileSync(
    path.join(profile, "Secure Preferences"),
    JSON.stringify({
      extensions: {
        settings: {
          [symplId]: { path: sympl },
          ["c".repeat(32)]: { path: other },
          [STORE_EXTENSION_ID]: { path: `${STORE_EXTENSION_ID}/1.1.0_0` },
        },
      },
    })
  );
  assert.deepEqual(findUnpackedSymplIds(ctx), [symplId]);
});

test("setup registers Chrome, the AI clients and the skills; uninstall takes them back", async (t) => {
  const { home, ctx, env, log, run } = sandbox(t);

  // Installed clients and the user's existing config
  const desktopConfig = claudeDesktopConfigPath(ctx);
  fs.mkdirSync(path.dirname(desktopConfig), { recursive: true });
  fs.writeFileSync(desktopConfig, JSON.stringify({ mcpServers: { other: { command: "x" } }, theme: "dark" }));
  fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
  const ownSkill = path.join(home, ".claude", "skills", "writing-sympl-notes");
  fs.mkdirSync(ownSkill, { recursive: true });
  fs.writeFileSync(path.join(ownSkill, "SKILL.md"), "mine");

  const vault = path.join(home, "Notes");
  const extraId = "d".repeat(32);
  const result = run("setup", "--yes", "--vault", vault, "--extension-id", extraId);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Google Chrome/);

  // Chrome: allow the store build and the given ID, and call native-host through the wrapper
  const hostFile = path.join(browsers(ctx)[0].hostDir, "io.github.lactam6.sympl.json");
  const host = JSON.parse(fs.readFileSync(hostFile, "utf8"));
  assert.ok(host.allowed_origins.includes(`chrome-extension://${STORE_EXTENSION_ID}/`));
  assert.ok(host.allowed_origins.includes(`chrome-extension://${extraId}/`));
  assert.equal(host.path, path.join(home, ".sympl-host", "native-host"));
  const launcher = fs.readFileSync(host.path, "utf8");
  assert.match(launcher, /'native-host' "\$@"/);
  if (!TARGET) assert.match(launcher, /cli\.js'/);
  if (TARGET.endsWith(".mjs")) {
    // The npm package is copied from npx's temp folder to ~/.sympl-host and used from there
    const copied = path.join(home, ".sympl-host", "sympl-host.mjs");
    assert.ok(fs.existsSync(copied));
    assert.match(launcher, new RegExp(copied.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  // Claude Code: register with user scope
  const calls = fs.readFileSync(log, "utf8");
  assert.match(calls, /mcp add --scope user sympl -- .* serve/);

  // Claude Desktop: add while keeping the existing config. Back up the original file
  const desktop = JSON.parse(fs.readFileSync(desktopConfig, "utf8"));
  assert.deepEqual(desktop.mcpServers.other, { command: "x" });
  assert.equal(desktop.theme, "dark");
  assert.deepEqual(desktop.mcpServers.sympl.args.slice(-1), ["serve"]);
  assert.ok(fs.existsSync(`${desktopConfig}.before-sympl-host`));

  // opencode: create the config file
  const opencode = JSON.parse(fs.readFileSync(path.join(home, ".config", "opencode", "opencode.json"), "utf8"));
  assert.equal(opencode.mcp.sympl.type, "local");
  assert.equal(opencode.mcp.sympl.command.at(-1), "serve");

  // Skills: do not touch the user's folder; install only the missing ones
  assert.equal(fs.readFileSync(path.join(ownSkill, "SKILL.md"), "utf8"), "mine");
  assert.ok(fs.existsSync(path.join(home, ".claude", "skills", "importing-notes-into-sympl", "SKILL.md")));
  assert.ok(fs.existsSync(path.join(home, ".config", "opencode", "skills", "writing-sympl-notes", "SKILL.md")));
  assert.ok(!fs.existsSync(path.join(home, ".claude", "skills", "material-design-3-ui")));

  // Save location
  assert.ok(fs.statSync(vault).isDirectory());
  const status = run("status");
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`ノートの保存先: ${vault}`));
  assert.match(status.stdout, new RegExp(STORE_EXTENSION_ID));

  // A second setup does not break anything (it takes over the existing registration)
  assert.equal(run("setup", "--yes").status, 0);
  const again = JSON.parse(fs.readFileSync(hostFile, "utf8"));
  assert.ok(again.allowed_origins.includes(`chrome-extension://${extraId}/`));
  assert.match(run("status").stdout, new RegExp(`ノートの保存先: ${vault}`));

  // The native host answers through the wrapper
  // Run with the same environment as setup (so XDG_CONFIG_HOME etc. do not point at the real config)
  const hello = await nativeHello(host.path, env);
  assert.equal(hello.ok, true);
  assert.equal(hello.data.version, VERSION);
  assert.equal(hello.data.root, vault);

  const removed = run("uninstall", "--yes");
  assert.equal(removed.status, 0, removed.stderr);
  assert.ok(!fs.existsSync(hostFile));
  assert.ok(!fs.existsSync(path.join(home, ".sympl-host")));
  assert.match(fs.readFileSync(log, "utf8"), /mcp remove sympl --scope user\n?$/);
  const desktopAfter = JSON.parse(fs.readFileSync(desktopConfig, "utf8"));
  assert.equal(desktopAfter.mcpServers.sympl, undefined);
  assert.deepEqual(desktopAfter.mcpServers.other, { command: "x" });
  assert.ok(!fs.existsSync(path.join(home, ".claude", "skills", "importing-notes-into-sympl")));
  assert.equal(fs.readFileSync(path.join(ownSkill, "SKILL.md"), "utf8"), "mine");
  assert.ok(fs.statSync(vault).isDirectory(), "ノートのフォルダは残す");
});

test("setup without --yes and without a terminal does not install skills", (t) => {
  const { home, run } = sandbox(t);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  const result = run("setup");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!fs.existsSync(path.join(home, ".claude", "skills", "writing-sympl-notes")));
});

test("an unknown option and a malformed extension ID are refused", (t) => {
  const { run } = sandbox(t);
  assert.equal(run("setup", "--nope").status, 2);
  const bad = run("setup", "--extension-id", "XYZ");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /ID の形が違います/);
});

function nativeHello(launcher, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, [`chrome-extension://${STORE_EXTENSION_ID}/`], { env, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("native host did not answer"));
    }, 10000);
    child.stdout.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (buffer.length < 4 + length) return;
      clearTimeout(timer);
      child.kill();
      resolve(JSON.parse(buffer.subarray(4, 4 + length).toString("utf8")));
    });
    child.on("error", reject);
    const body = Buffer.from(JSON.stringify({ id: 1, op: "hello" }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([header, body]));
  });
}

test("serve with SYMPL_AUTO_SETUP registers Chrome by itself (Claude Desktop .mcpb)", { timeout: 20000 }, async (t) => {
  const { home, ctx, env } = sandbox(t);
  const [command, args] = cli(["serve"]);
  const child = spawn(command, args, { env: { ...env, SYMPL_AUTO_SETUP: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());
  let stderr = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${stderr}`)), 15000);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.includes("MCP server ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  assert.match(stderr, /Chrome に登録しました/);
  const host = JSON.parse(fs.readFileSync(path.join(browsers(ctx)[0].hostDir, "io.github.lactam6.sympl.json"), "utf8"));
  assert.ok(host.allowed_origins.includes(`chrome-extension://${STORE_EXTENSION_ID}/`));
  if (TARGET && !TARGET.endsWith(".mjs")) {
    // Copy the executable to ~/.sympl-host/bin so it does not depend on where Claude's extension lives
    assert.match(fs.readFileSync(host.path, "utf8"), new RegExp(path.join(home, ".sympl-host", "bin", "sympl-host")));
  }
});
