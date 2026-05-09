import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  assertResolvedPathUnderDirectory,
  safePreviewFilenameNodePart
} from "./safe-output-path.js";

test("safePreviewFilenameNodePart strips path separators and dots", () => {
  assert.equal(safePreviewFilenameNodePart("foo/../../../pwned"), "foo__________pwned");
  assert.equal(safePreviewFilenameNodePart(undefined), "document-preview");
  assert.equal(safePreviewFilenameNodePart(""), "document-preview");
});

test("assertResolvedPathUnderDirectory rejects traversal from outputDir", () => {
  const out = "/workspace/tmp/previews";
  const evil = path.resolve(out, "doc-foo/../../../tmp/pwned-1.png");
  assert.throws(
    () => assertResolvedPathUnderDirectory(out, evil),
    /Refusing to write outside/
  );
});

test("assertResolvedPathUnderDirectory allows normal child file", () => {
  const out = "/workspace/tmp/previews";
  const ok = path.resolve(out, "doc-abc-1.png");
  assert.equal(assertResolvedPathUnderDirectory(out, ok), ok);
});
