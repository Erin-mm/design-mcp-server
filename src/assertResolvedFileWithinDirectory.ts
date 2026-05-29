import path from "node:path";

/**
 * Ensures {@link targetPath} resolves to a location inside {@link outputDir}
 * (after normalization). Blocks `..` segments smuggled via crafted filenames.
 */
export function assertResolvedFileWithinDirectory(outputDir: string, targetPath: string): void {
  const resolvedDir = path.resolve(outputDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedDir, resolvedTarget);
  if (path.isAbsolute(rel) || rel.split(path.sep).includes("..")) {
    throw new Error("Refusing to write outside the requested output directory.");
  }
}
