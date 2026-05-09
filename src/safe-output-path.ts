import path from "node:path";

/**
 * Sketch node IDs are typically UUIDs; anything else is normalized so it
 * cannot introduce path segments when embedded in a preview filename.
 */
export function safePreviewFilenameNodePart(nodeId: string | undefined): string {
  if (nodeId === undefined || nodeId.length === 0) {
    return "document-preview";
  }
  const slug = nodeId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
  return slug.length > 0 ? slug : "node";
}

/**
 * Ensures {@link candidatePath} resolves to the same directory as
 * {@link directory} or to a file under it. Mitigates path traversal when
 * filenames are partially user-controlled.
 */
export function assertResolvedPathUnderDirectory(
  directory: string,
  candidatePath: string
): string {
  const resolvedDir = path.resolve(directory);
  const resolved = path.resolve(candidatePath);
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  if (resolved !== resolvedDir && !resolved.startsWith(prefix)) {
    throw new Error("Refusing to write outside the requested output directory");
  }
  return resolved;
}
