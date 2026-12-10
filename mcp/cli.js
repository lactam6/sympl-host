#!/usr/bin/env node
// Commands for sympl-host. Entry point for the npm package and executable.
//   sympl-host setup        … register with Chrome and AI (npx sympl-host setup)
//   sympl-host status / uninstall
//   sympl-host serve        … MCP server (called by AI)
//   sympl-host native-host  … called by Chrome
import readline from "node:readline/promises";

import { createContext } from "./lib/setup/context.js";
import { currentRuntime } from "./lib/setup/runtime.js";
import { VERSION } from "./lib/version.js";

const HELP = `sympl-host ${VERSION} — Sympl のノートを PC のフォルダに保存し、AI から読み書きできるようにします

使い方:
  sympl-host setup        Chrome と AI（Claude Code・Claude Desktop・opencode）に登録する
  sympl-host status       登録の状態を表示する
  sympl-host uninstall    登録を消す（フォルダのノートは消えません）

setup のオプション:
  --vault <フォルダ>       ノートを保存するフォルダ（既定: ~/Documents/Sympl）
  --extension-id <ID>     手元で読み込んだ Sympl の ID を足す（何度でも指定可）
  --user-data-dir <フォルダ>  Chrome を --user-data-dir で起動している場合のそのフォルダ
  --skills / --no-skills  AI のスキルを入れる・入れない（指定がなければ尋ねる）
  --no-ai                 AI のクライアントに登録しない
  -y, --yes               何も尋ねない（スキルも入れる）

AI と Chrome が使うもの:
  sympl-host serve        MCP サーバー（stdio）
  sympl-host native-host  Chrome の native messaging host
`;

function parse(argv) {
  const out = { command: "", extensionIds: [], userDataDirs: [], vault: "", yes: false, skills: undefined, clients: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw new Error(`${arg} の値がありません`);
      return next;
    };
    if (arg === "--help" || arg === "-h") out.command = "help";
    else if (arg === "--version" || arg === "-v") out.command = "version";
    else if (arg === "--extension-id") out.extensionIds.push(value());
    else if (arg === "--vault") out.vault = value();
    else if (arg === "--user-data-dir") out.userDataDirs.push(value());
    else if (arg === "--yes" || arg === "-y") out.yes = true;
    else if (arg === "--skills") out.skills = true;
    else if (arg === "--no-skills") out.skills = false;
    else if (arg === "--no-ai") out.clients = false;
    // Chrome calls this with the extension origin (and the window number on Windows) as arguments
    else if (arg.startsWith("chrome-extension://") || arg.startsWith("--parent-window=")) {
      if (!out.command) out.command = "native-host";
    } else if (!arg.startsWith("-") && !out.command) out.command = arg;
    else if (!arg.startsWith("-") && out.command === "native-host") continue;
    else throw new Error(`知らない引数です: ${arg}`);
  }
  if (out.yes && out.skills === undefined) out.skills = true;
  return out;
}

const say = (text = "") => process.stdout.write(`${text}\n`);

async function askYesNo(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [Y/n] `)).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes" || answer === "はい";
  } finally {
    rl.close();
  }
}

async function runSetup(args) {
  const { setup } = await import("./lib/setup/setup.js");
  const ctx = createContext();
  const runtime = currentRuntime(ctx);

  const result = await setup(ctx, runtime, args, () =>
    askYesNo("AI にノートの書き方と資料の取り込み方を教えるスキルも入れますか？")
  );

  say("Sympl と AI をつなぎました。\n");
  say(`  ノートの保存先: ${result.vaultPath}`);
  if (result.plan.copies.length) say(`  本体:           ${result.plan.target}`);
  say("\nChrome:");
  for (const host of result.hosts) say(`  ✓ ${host.browser}`);
  if (result.hosts.length === 0) say("  ✗ 登録できませんでした");

  if (args.clients) {
    say("\nAI:");
    let any = false;
    for (const client of result.clients) {
      if (client.status === "registered") {
        any = true;
        say(`  ✓ ${client.name}  ${client.detail}`);
      } else if (client.status === "failed") {
        any = true;
        say(`  ✗ ${client.name}  ${client.detail}\n    手で登録する場合:\n${indent(client.manual, 6)}`);
      }
    }
    if (!any) {
      say("  Claude Code・Claude Desktop・opencode が見つかりませんでした。入れたあと、もう一度 setup を実行してください。");
    }
  }

  if (result.skills) {
    say("\nスキル:");
    for (const target of result.skills) {
      say(`  ✓ ${target.name}  ${target.dir}`);
      if (target.skipped.length) {
        say(`    同じ名前のフォルダがあるので触りませんでした: ${target.skipped.join(", ")}`);
      }
    }
    if (result.skills.length === 0) say("  スキルを置ける AI が見つかりませんでした。");
  }

  say(`\n最後に、Sympl の左の「設定」を開き、「AI と連携する」の「接続を確かめる」を押してください。
Claude Desktop を使う場合は、いったん終了して開き直すと sympl が使えるようになります。`);
}

function indent(text, n) {
  return String(text)
    .split("\n")
    .map((line) => " ".repeat(n) + line)
    .join("\n");
}

async function runStatus() {
  const { status } = await import("./lib/setup/setup.js");
  const result = status(createContext());
  say(`sympl-host ${VERSION}`);
  say(`ノートの保存先: ${result.vaultPath}`);
  say(`本体の置き場所: ${result.dir}${result.installed ? "" : "（まだありません）"}`);
  if (result.hosts.length === 0) {
    say("Chrome: 登録されていません。sympl-host setup を実行してください。");
    return;
  }
  for (const host of result.hosts) {
    say(`Chrome（${host.browser}）: ${host.path}`);
    for (const origin of host.origins) say(`  許可した拡張: ${origin.slice(19, -1)}`);
  }
}

async function runUninstall(args) {
  if (!args.yes && process.stdin.isTTY) {
    const ok = await askYesNo("Chrome と AI から sympl-host の登録を消します。フォルダのノートは残ります。よろしいですか？");
    if (!ok) return;
  }
  const { uninstall } = await import("./lib/setup/setup.js");
  const result = uninstall(createContext());
  for (const file of result.hosts) say(`消しました: ${file}`);
  for (const client of result.clients) if (client.removed) say(`消しました: ${client.name} の sympl`);
  for (const dir of result.skills) say(`消しました: ${dir}`);
  if (result.dir) say(`消しました: ${result.dir}`);
  say("ノートのフォルダは残しています。");
}

async function runServe() {
  // When started from Claude Desktop's .mcpb, also set up the connection to Chrome
  if (process.env.SYMPL_AUTO_SETUP === "1") {
    try {
      const { ensureNativeHost } = await import("./lib/setup/setup.js");
      const ctx = createContext();
      const result = ensureNativeHost(ctx, currentRuntime(ctx));
      console.error(`[sympl-host] Chrome に登録しました（${result.hosts.length} 件）。vault=${result.vaultPath}`);
    } catch (error) {
      console.error(`[sympl-host] Chrome への登録に失敗しました: ${error.message}`);
    }
  }
  const { runServer } = await import("./lib/server-main.js");
  await runServer();
}

async function main() {
  let args;
  try {
    args = parse(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${HELP}`);
    process.exit(2);
  }

  switch (args.command) {
    case "setup":
      return runSetup(args);
    case "status":
      return runStatus();
    case "uninstall":
      return runUninstall(args);
    case "serve":
      return runServe();
    case "native-host": {
      const { runNativeHost } = await import("./lib/native-host-main.js");
      return runNativeHost();
    }
    case "version":
      return say(VERSION);
    case "help":
    case "":
      return say(HELP);
    default:
      console.error(`知らないコマンドです: ${args.command}\n\n${HELP}`);
      process.exit(2);
  }
}

main().catch((error) => {
  console.error(`sympl-host: ${error.message}`);
  process.exit(1);
});
