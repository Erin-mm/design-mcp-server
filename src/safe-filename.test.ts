import path from "node:path";
import { describe, expect, it } from "vitest";
import { safeFilenameSegment } from "./safe-filename.js";

describe("safeFilenameSegment", () => {
  it("removes characters that could participate in path traversal after resolve", () => {
    const raw = "../../../tmp/evil";
    const safe = safeFilenameSegment(raw);
    expect(safe).not.toMatch(/[./\\]/);
    expect(safe).toMatch(/^[a-zA-Z0-9_-]+$/);
  });

  it("preserves typical Sketch object id characters", () => {
    const id = "550E8400-E29B-41D4-A716-446655440000";
    expect(safeFilenameSegment(id)).toBe(id);
  });

  it("keeps resolved preview paths inside outputDir", () => {
    const outputDir = "/tmp/previews";
    const base = "design";
    const stamp = "123";
    const ext = ".png";
    const segment = safeFilenameSegment("../../../etc/passwd");
    const fileName = `${base}-${segment}-${stamp}${ext}`;
    const target = path.resolve(outputDir, fileName);
    const root = path.resolve(outputDir) + path.sep;
    expect(target.startsWith(root)).toBe(true);
  });

  it("falls back when input becomes empty after sanitization", () => {
    expect(safeFilenameSegment("...")).toBe("node");
  });
});
