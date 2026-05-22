/**
 * Sketch layer `frame.x` / `frame.y` are relative to the parent layer.
 * Canvas-absolute position of `node` is the sum of offsets along `chain` (ancestors
 * from page root to parent, excluding `node`) plus `node`'s own offset.
 *
 * Note: Do not subtract the first ancestor's frame — that would drop the outer offset
 * and break nested nodes whenever the top-level group is not at (0, 0).
 */
export type SketchFrameLike = { x?: number; y?: number; width?: number; height?: number };

export type SketchNodeFrameLike = { frame?: SketchFrameLike };

export function cumulativeSketchFrameXY(
  chain: SketchNodeFrameLike[],
  node: SketchNodeFrameLike,
  roundFn: (n: number) => number
): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const item of [...chain, node]) {
    x += item.frame?.x ?? 0;
    y += item.frame?.y ?? 0;
  }
  return { x: roundFn(x), y: roundFn(y) };
}
