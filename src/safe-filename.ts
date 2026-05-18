/**
 * Sketch node IDs are typically UUID-like strings. For filesystem paths we
 * only allow unambiguous filename characters so path segments cannot escape
 * the intended output directory after path.resolve().
 */
export function safeFilenameSegment(input: string, maxLen = 128): string {
  const cleaned = input
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : "node";
}
