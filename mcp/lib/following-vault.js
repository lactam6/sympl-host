/*
 * A Vault that follows config.json: every property access resolves the vault
 * path again, so when the editor switches the 保存先 (save location), a
 * running MCP server uses the new folder from its next call without a
 * restart. Reading config.json is one small file read per call.
 */
import path from "node:path";

import { resolveVaultPath } from "./config.js";
import { Vault } from "./vault.js";

export function followingVault({ resolve = resolveVaultPath, options = {} } = {}) {
  let current = null;

  function vault() {
    const root = path.resolve(resolve());
    if (!current || current.root !== root) current = new Vault(root, options);
    return current;
  }

  return new Proxy(
    {},
    {
      get(_target, property) {
        const target = vault();
        const value = target[property];
        return typeof value === "function" ? value.bind(target) : value;
      },
    }
  );
}
