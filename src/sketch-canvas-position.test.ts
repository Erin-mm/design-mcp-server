import assert from "node:assert/strict";
import test from "node:test";
import { canvasXYFromParentRelativeChain } from "./sketch-canvas-position.js";

test("canvasXYFromParentRelativeChain sums parent-relative frames along the chain", () => {
  const artboard = { frame: { x: 100, y: 200 } };
  const group = { frame: { x: 50, y: 10 } };
  const leaf = { frame: { x: 5, y: 5 } };
  assert.deepEqual(canvasXYFromParentRelativeChain([], leaf), { x: 5, y: 5 });
  assert.deepEqual(canvasXYFromParentRelativeChain([artboard], group), { x: 150, y: 210 });
  assert.deepEqual(canvasXYFromParentRelativeChain([artboard, group], leaf), { x: 155, y: 215 });
});
