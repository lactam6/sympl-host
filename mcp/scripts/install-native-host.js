#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  defaultVaultPath,
  nativeHostManifestPath,
  writeConfig,
} from "../lib/config.js";

const HOST_NAME = "io.github.lactam6.sympl";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

function parseArgs(argv) {
  const out = { extensionId: "", vault: "", uninstall: false, userDataDir: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--extension-id") out.extensionId = argv[++i] || "";
    else if (arg === "--vault") out.vault = argv[++i] || "";
    else if (arg === "--user-data-dir") out.userDataDir = argv[++i] || "";
    else if (arg === "--uninstall") out.uninstall = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (!arg.startsWith("-") && !out.extensionId) out.extensionId = arg;
    else {
      console.error(`不明な引数です: ${arg}`);
      process.exit(2);
    }
  }
  return out;
}

function chromeProfileRoots() {
  const home = os.homedir();
  const roots = [];
  if (process.platform === "darwin") {
    const base = path.join(home, "Library", "Application Support");
    for (const name of [
      "Google/Chrome",
      "Google/Chrome Beta",
      "Google/Chrome Canary",
      "Chromium",
      "BraveSoftware/Brave-Browser",
      "Microsoft Edge",
    ]) {
      roots.push(path.join(base, name));
    }
  } else if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || "";
    for (const name of [
      "Google/Chrome/User Data",
      "Chromium/User Data",
      "BraveSoftware/Brave-Browser/User Data",
      "Microsoft/Edge/User Data",
    ]) {
      roots.push(path.join(base, name));
    }
  } else {
    for (const name of [
      "google-chrome",
      "google-chrome-beta",
      "chromium",
      "BraveSoftware/Brave-Browser",
      "microsoft-edge",
    ]) {
      roots.push(
        path.join(process.env.XDG_CONFIG_HOME || path.join(home, ".config"), name)
      );
    }
  }
  return roots;
}

function realpathOrSelf(value) {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

function findExtensionId() {
  const target = realpathOrSelf(REPO_ROOT);
  let best = null;

  for (const root of chromeProfileRoots()) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name !== "Default" && !entry.name.startsWith("Profile ")) {
        continue;
      }
      const prefsFile = path.join(root, entry.name, "Preferences");
      let prefs;
      try {
        prefs = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
      } catch {
        continue;
      }
      const settings = prefs?.extensions?.settings;
      if (!settings || typeof settings !== "object") continue;

      for (const [id, setting] of Object.entries(settings)) {
        if (!setting || typeof setting !== "object") continue;
        if (!setting.path) continue;
        const resolved = realpathOrSelf(setting.path);
        if (resolved !== target) continue;
        const last = Number(setting.last_install_time || 0);
        if (!best || last > best.last) best = { id, last };
      }
    }
  }

  return best?.id || "";
}

function stableNodePath() {
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate
    }
  }
  return process.execPath;
}

function writeWrapper() {
  const binDir = path.join(REPO_ROOT, "mcp", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const wrapper = path.join(binDir, "native-host");
  const nodePath = stableNodePath();
  const script = path.join(REPO_ROOT, "mcp", "native-host.js");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${nodePath}" "${script}" "$@"\n`,
    "utf8"
  );
  fs.chmodSync(wrapper, 0o755);
  return wrapper;
}

function readAllowedOrigins(manifestPath) {
  let text;
  try {
    text = fs.readFileSync(manifestPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  try {
    const origins = JSON.parse(text).allowed_origins;
    return Array.isArray(origins) ? origins : [];
  } catch (error) {
    console.warn(`既存のホスト登録が読めないため、作り直します: ${manifestPath}（${error.message}）`);
    return [];
  }
}

function mergeOrigins(existing, origin) {
  const valid = existing.filter((value) =>
    /^chrome-extension:\/\/[a-p]{32}\/$/.test(value)
  );
  return [...new Set([...valid, origin])];
}

function uninstall() {
  const dir = nativeHostManifestPath();
  const manifest = dir ? path.join(dir, `${HOST_NAME}.json`) : "";
  if (manifest) fs.rmSync(manifest, { force: true });
  fs.rmSync(path.join(REPO_ROOT, "mcp", "bin", "native-host"), {
    force: true,
  });
  console.log("ネイティブホストを削除しました。Vault と設定は残しています。");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`使い方:
  ./scripts/install-native-host.sh [--extension-id ID] [--vault PATH]
  ./scripts/install-native-host.sh --user-data-dir "/path/to/User Data"
  ./scripts/install-native-host.sh --uninstall

--user-data-dir は、Chrome を独自のユーザーデータディレクトリで起動している場合に
<user-data-dir>/NativeMessagingHosts へもホストを登録します。
`);
    return;
  }
  if (args.uninstall) {
    uninstall();
    return;
  }

  if (process.platform === "win32") {
    console.error(
      "Windows のネイティブホスト登録は未対応です。README の手順を参照してください。"
    );
    process.exit(1);
  }

  if (!fs.existsSync(path.join(REPO_ROOT, "mcp", "node_modules", "js-yaml"))) {
    console.error(`mcp の依存関係がありません。先に次を実行してください:

  npm --prefix "${REPO_ROOT}/mcp" install
`);
    process.exit(1);
  }

  const extensionId = args.extensionId || findExtensionId();
  if (!extensionId) {
    console.error(`拡張 ID が見つかりませんでした。

1. chrome://extensions を開く
2. ストアから入れた場合は Sympl の「詳細」を開く（このフォルダを読み込んだ場合はカードを見る）
3. 表示された ID を次のように指定して再実行する

  ./scripts/install-native-host.sh --extension-id <拡張ID>
`);
    process.exit(1);
  }

  if (!/^[a-p]{32}$/.test(extensionId)) {
    console.error(`拡張 ID の形式が不正です: ${extensionId}`);
    process.exit(1);
  }

  const vaultPath = path.resolve(args.vault || defaultVaultPath());
  fs.mkdirSync(vaultPath, { recursive: true });

  const wrapper = writeWrapper();
  const manifestDir = nativeHostManifestPath();
  if (!manifestDir) {
    console.error("このプラットフォームではホストマニフェストの場所が不明です。");
    process.exit(1);
  }
  fs.mkdirSync(manifestDir, { recursive: true });

  const manifestPath = path.join(manifestDir, `${HOST_NAME}.json`);
  const manifest = {
    name: HOST_NAME,
    description: "Sympl native messaging host",
    path: wrapper,
    type: "stdio",
    // Keep already-registered extensions (dev and store builds, etc.) so they can keep using the Vault
    allowed_origins: mergeOrigins(
      readAllowedOrigins(manifestPath),
      `chrome-extension://${extensionId}/`
    ),
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.chmodSync(manifestPath, 0o644);

  const manifestPaths = [manifestPath];
  if (args.userDataDir) {
    const customDir = path.join(
      path.resolve(args.userDataDir),
      "NativeMessagingHosts"
    );
    fs.mkdirSync(customDir, { recursive: true });
    const customPath = path.join(customDir, `${HOST_NAME}.json`);
    fs.writeFileSync(customPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    fs.chmodSync(customPath, 0o644);
    manifestPaths.push(customPath);
  }

  writeConfig({ vaultPath });

  console.log(`ネイティブホストを登録しました。
  拡張 ID: ${manifest.allowed_origins.map((o) => o.slice(19, -1)).join(", ")}
  ホスト:   ${manifestPaths.join("\n            ")}
  ラッパー: ${wrapper}
  Vault:    ${vaultPath}

chrome://extensions で拡張を再読み込みし、エディタを開き直してください。
`);
}

main();
