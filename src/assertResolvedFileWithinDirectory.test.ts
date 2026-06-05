import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { assertResolvedFileWithinDirectory } from "./assertResolvedFileWithinDirectory.js";

test("allows a normal file under outputDir", () => {
  const out = "/tmp/design-previews";
  const target = path.join(out, "doc-node-123.png");
  assert.doesNotThrow(() => assertResolvedFileWithinDirectory(out, target));
});

test("rejects traversal via crafted filename (nodeId-style)", () => {
  const out = path.resolve("/workspace/tmp/previews");
  const target = path.resolve(out, "design-../../../tmp/pwned-999.png");
  assert.throws(
    () => assertResolvedFileWithinDirectory(out, target),
    /Refusing to write outside/
  );
});

test("does not reject a segment named ..foo", () => {
  const out = "/tmp/out";
  const target = path.join(out, "..foo", "ok.png");
  assert.doesNotThrow(() => assertResolvedFileWithinDirectory(out, target));
});
