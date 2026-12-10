// Read iCloud Drive's conflict versions (NSFileVersion's unresolved conflicts) and
// mark them resolved.
//
// When two devices write the same file at about the same time (or before the
// other's write arrives), iCloud keeps one as the file and sets the other aside
// as a conflict version. Its change is no longer visible in the file, so the
// Vault reads it out and takes it in. Node cannot call NSFileVersion, so this
// uses macOS's osascript (JXA).
import { execFile } from "node:child_process";

const SCRIPT = `ObjC.import("Foundation");
function versionsOf(url) {
  const versions = $.NSFileVersion.unresolvedConflictVersionsOfItemAtURL(url);
  if (!versions || (versions.isNil && versions.isNil())) return [];
  const list = [];
  for (let i = 0; i < versions.count; i += 1) list.push(versions.objectAtIndex(i));
  return list;
}
function run(argv) {
  const request = JSON.parse(argv[0]);
  const out = {};
  if (request.op === "list") {
    for (const file of request.files) {
      const items = [];
      for (const version of versionsOf($.NSURL.fileURLWithPath(file))) {
        const text = $.NSString.stringWithContentsOfURLEncodingError(version.URL, $.NSUTF8StringEncoding, null);
        items.push({
          id: version.URL.path.js,
          content: !text || (text.isNil && text.isNil()) ? null : text.js,
          savedBy: ObjC.unwrap(version.localizedNameOfSavingComputer) || null,
        });
      }
      if (items.length > 0) out[file] = items;
    }
  } else if (request.op === "resolve") {
    for (const file of Object.keys(request.ids)) {
      const url = $.NSURL.fileURLWithPath(file);
      let remaining = 0;
      for (const version of versionsOf(url)) {
        if (request.ids[file].includes(version.URL.path.js)) version.resolved = true;
        else remaining += 1;
      }
      // A version that arrived after the read stays for the next scan
      if (remaining === 0) $.NSFileVersion.removeOtherVersionsOfItemAtURLError(url, null);
    }
  }
  return JSON.stringify(out);
}`;

function runScript(request) {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", SCRIPT, JSON.stringify(request)],
      // Runs outside the Vault lock; cut off so a stuck osascript does not hold up a load or save
      { maxBuffer: 64 * 1024 * 1024, timeout: 4000 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve(JSON.parse(stdout || "{}"));
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });
}

/**
 * The NSFileVersion implementation for a folder in macOS's iCloud Drive; null otherwise.
 *   list(files)  → { [file]: [{ id, content, savedBy }] } (only files with conflict versions)
 *   resolve(ids) → marks the versions ids = { [file]: [id, …] } resolved
 */
export function cloudConflictsFor(root, platform = process.platform) {
  if (platform !== "darwin" || !String(root).includes("/Library/Mobile Documents/")) return null;
  return {
    list: (files) => runScript({ op: "list", files }),
    resolve: async (ids) => {
      if (Object.keys(ids).length > 0) await runScript({ op: "resolve", ids });
    },
  };
}
