// What the tests run. By default, the local source. Pass the npm package's
// sympl-host.mjs or an executable path in SYMPL_TEST_TARGET to check the distributed
// form with the same tests (used by scripts/build-dist.mjs).
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const target = process.env.SYMPL_TEST_TARGET || "";

/** sub: "native-host" | "serve". Returns [command, args]. */
export function launch(sub) {
  if (!target) {
    const file = sub === "serve" ? "server.js" : "native-host.js";
    return [process.execPath, [path.resolve(HERE, "..", file)]];
  }
  if (target.endsWith(".mjs") || target.endsWith(".js")) return [process.execPath, [target, sub]];
  return [target, [sub]];
}
