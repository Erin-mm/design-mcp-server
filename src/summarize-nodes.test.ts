import AdmZip from "adm-zip";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { summarizeNodes } from "./index.js";

function writeMinimalSketch(dir: string): string {
  const zip = new AdmZip();
  zip.addFile(
    "document.json",
    Buffer.from(
      JSON.stringify({
        pages: [{ _ref: "pages/Page1.json" }],
        layerStyles: { objects: [] },
        layerTextStyles: { objects: [] }
      })
    )
  );
  zip.addFile(
    "meta.json",
    Buffer.from(
      JSON.stringify({
        version: 121,
        compatibilityVersion: 99,
        pagesAndArtboards: {
          Page1: { name: "Page" }
        }
      })
    )
  );
  zip.addFile(
    "pages/Page1.json",
    Buffer.from(
      JSON.stringify({
        layers: [
          {
            _class: "group",
            name: "Root",
            do_objectID: "root-aabb",
            layers: [
              {
                _class: "text",
                name: "Hello",
                do_objectID: "child-ccdd"
              }
            ]
          }
        ]
      })
    )
  );
  const filePath = path.join(dir, "minimal.sketch");
  zip.writeZip(filePath);
  return filePath;
}

test("summarizeNodes full document counts all layers", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "design-mcp-"));
  try {
    const sketchPath = writeMinimalSketch(dir);
    const summary = summarizeNodes(sketchPath, undefined, 120) as {
      totalNodes: number;
      scope?: string;
    };
    assert.equal(summary.totalNodes, 2);
    assert.equal(summary.scope, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summarizeNodes with nodeId scopes counts to subtree only", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "design-mcp-"));
  try {
    const sketchPath = writeMinimalSketch(dir);
    const summary = summarizeNodes(sketchPath, undefined, 120, "child-ccdd") as {
      totalNodes: number;
      scope: string;
      rootNodeId: string;
    };
    assert.equal(summary.scope, "subtree");
    assert.equal(summary.rootNodeId, "child-ccdd");
    assert.equal(summary.totalNodes, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
