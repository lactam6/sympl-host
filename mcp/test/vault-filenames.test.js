import assert from "node:assert/strict";
import test from "node:test";

import {
  cleanFileNamePart,
  filenameKey,
  isRecordedName,
  limitNameBytes,
  noteFileExtension,
  tabFileName,
} from "../lib/vault-filenames.js";

test("a title becomes a safe file name", () => {
  assert.equal(cleanFileNamePart("  会議/メモ: 3?  "), "会議_メモ_ 3_");
  assert.equal(cleanFileNamePart("...隠し"), "隠し");
  assert.equal(cleanFileNamePart("con"), "_con");
  assert.equal(cleanFileNamePart("CON.txt"), "_CON.txt");
  assert.equal(cleanFileNamePart(""), "");
  assert.equal(cleanFileNamePart(null), "");
});

test("a long title is cut by bytes without splitting a character", () => {
  const name = cleanFileNamePart("あ".repeat(100));
  assert.ok(Buffer.byteLength(name) <= 115);
  assert.equal(name, "あ".repeat(38));
  assert.equal(limitNameBytes("abc. . ", 10), "abc");
});

test("a tab without a usable title is named after its id", () => {
  assert.equal(tabFileName({ id: "tab-1", title: "メモ" }), "メモ");
  assert.equal(tabFileName({ id: "tab-1", title: "   " }), "tab-1");
});

test("only safe recorded names are accepted", () => {
  assert.equal(isRecordedName("メモ_2"), true);
  assert.equal(isRecordedName(""), false);
  assert.equal(isRecordedName(".."), false);
  assert.equal(isRecordedName("a/b"), false);
  assert.equal(isRecordedName(42), false);
  assert.equal(isRecordedName("a".repeat(251)), false);
});

test("names that macOS treats as one file get the same key", () => {
  assert.equal(filenameKey("Ｇａ".normalize("NFD")), filenameKey("ｇａ"));
  assert.equal(filenameKey("が".normalize("NFD")), filenameKey("が"));
});

test("the note extension is md only when chosen", () => {
  assert.equal(noteFileExtension("md"), "md");
  assert.equal(noteFileExtension("yaml"), "yaml");
  assert.equal(noteFileExtension(undefined), "yaml");
  assert.equal(noteFileExtension("txt"), "yaml");
});
