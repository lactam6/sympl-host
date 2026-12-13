// File names in the Vault. Since schemaVersion 2 a tab's file is named after
// its title (docs/<document title>/<tab title>.yaml|.md), and index.json records
// the name each tab got (fileNames) so a rename or a clash never loses a file.

export const DEFAULT_NOTE_FILE_EXTENSION = "yaml";
export const NOTE_FILE_EXTENSIONS = ["yaml", "md"];

// Characters that no file system here accepts in a name
const UNSAFE_CHARACTER = /[\\/:*?"<>|\u0000-\u001f]/;
const UNSAFE_CHARACTERS = new RegExp(UNSAFE_CHARACTER.source, "g");
// Names Windows keeps for devices (the Vault may be opened there through iCloud)
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
// Room for a "_2" style suffix and the extension within the 255-byte limit
export const MAX_NAME_BYTES = 240;
const MAX_RECORDED_NAME_BYTES = 250;
const MAX_TITLE_PART_BYTES = 115;
// Older versions cut title-based names at 80 characters
const LEGACY_NAME_LENGTH = 80;

// The extension used for notes: "md" when chosen, "yaml" otherwise
export function noteFileExtension(value) {
  return value === "md" ? "md" : DEFAULT_NOTE_FILE_EXTENSION;
}

export function isNoteFileExtension(value) {
  return NOTE_FILE_EXTENSIONS.includes(value);
}

// Cut a name to at most `maximum` UTF-8 bytes without splitting a character,
// and drop trailing dots and spaces (not allowed at the end of a name on Windows)
export function limitNameBytes(name, maximum) {
  let result = "";
  let bytes = 0;
  for (const character of name) {
    bytes += Buffer.byteLength(character);
    if (bytes > maximum) break;
    result += character;
  }
  return result.replace(/[. ]+$/, "");
}

// A title made safe for a file or folder name. Empty when nothing usable is left
export function cleanFileNamePart(value) {
  const text = typeof value === "string" ? value.replace(UNSAFE_CHARACTERS, "_").trim() : "";
  const name = limitNameBytes(text.replace(/^\.+/, ""), MAX_TITLE_PART_BYTES);
  return RESERVED_NAMES.test(name) ? `_${name}` : name;
}

// How older versions turned a title into a name; used only to find their files
export function legacyNamePart(title) {
  return title.replace(UNSAFE_CHARACTERS, "_").trim().slice(0, LEGACY_NAME_LENGTH);
}

// macOS treats names that differ only in case or Unicode normalization as one file
export function filenameKey(name) {
  return name.normalize("NFC").toLowerCase();
}

// Whether a name read from index.json (fileNames) is safe to use as a file name
export function isRecordedName(name) {
  return typeof name === "string" && name.length > 0 && name !== "." && name !== ".." &&
    !UNSAFE_CHARACTER.test(name) && Buffer.byteLength(name, "utf8") <= MAX_RECORDED_NAME_BYTES;
}

// The name a tab's file gets when nothing is recorded yet: its title, or its id
export function tabFileName(tab) {
  return cleanFileNamePart(tab.title) || tab.id;
}
