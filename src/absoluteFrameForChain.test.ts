import assert from "node:assert/strict";
import test from "node:test";
import { absoluteFrameForChain } from "./absoluteFrameForChain.js";

test("returns canvas-absolute coordinates through nested parents", () => {
  const artboard = { frame: { x: 100, y: 50, width: 800, height: 600 } };
  const group = { frame: { x: 5, y: 5, width: 200, height: 100 } };
  const target = { frame: { x: 10, y: 20, width: 80, height: 32 } };

  const result = absoluteFrameForChain([artboard, group], target);

  assert.deepEqual(result, { x: 115, y: 75, width: 80, height: 32 });
});

test("does not subtract the artboard offset for top-level nodes", () => {
  const artboard = { frame: { x: 400, y: 300, width: 1440, height: 900 } };

  const result = absoluteFrameForChain([], artboard);

  assert.deepEqual(result, { x: 400, y: 300, width: 1440, height: 900 });
});
