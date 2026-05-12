/**
 * Sketch JSON stores each layer's frame relative to its parent. Canvas (page) position of a
 * node's origin is the sum of frame.x / frame.y along the ancestor chain including the node.
 */
export function canvasXYFromParentRelativeChain(
  parentChain: ReadonlyArray<{ frame?: { x?: number; y?: number } }>,
  node: { frame?: { x?: number; y?: number } }
): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const item of [...parentChain, node]) {
    x += item.frame?.x ?? 0;
    y += item.frame?.y ?? 0;
  }
  return { x, y };
}
