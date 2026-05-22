import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cumulativeSketchFrameXY } from "./sketch-cumulative-position.js";

const id = (n: number) => n;

describe("cumulativeSketchFrameXY", () => {
  it("sums offsets along the ancestor chain (nested group with non-zero top offset)", () => {
    const groupA = { frame: { x: 100, y: 0, width: 200, height: 200 } };
    const groupB = { frame: { x: 50, y: 10, width: 100, height: 100 } };
    const leaf = { frame: { x: 5, y: 2, width: 40, height: 20 } };
    const pos = cumulativeSketchFrameXY([groupA, groupB], leaf, id);
    assert.equal(pos.x, 155);
    assert.equal(pos.y, 12);
  });

  it("top-level node: empty chain uses only the node frame", () => {
    const leaf = { frame: { x: 12, y: 34, width: 1, height: 1 } };
    const pos = cumulativeSketchFrameXY([], leaf, id);
    assert.equal(pos.x, 12);
    assert.equal(pos.y, 34);
  });
});
