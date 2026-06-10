type SketchFrame = { x?: number; y?: number; width?: number; height?: number };

type SketchLayerNode = {
  frame?: SketchFrame;
};

type CompactFrame = {
  x: number;
  y: number;
  width: number;
  height: number;
} | null;

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function compactFrame(frame: SketchFrame | null | undefined): CompactFrame {
  if (!frame) {
    return null;
  }
  return {
    x: round(frame.x ?? 0),
    y: round(frame.y ?? 0),
    width: round(frame.width ?? 0),
    height: round(frame.height ?? 0)
  };
}

/** Sum ancestor frames to produce canvas-absolute coordinates for a node. */
export function absoluteFrameForChain(
  chain: SketchLayerNode[],
  node: SketchLayerNode
): CompactFrame {
  let x = 0;
  let y = 0;
  for (const item of [...chain, node]) {
    x += item.frame?.x ?? 0;
    y += item.frame?.y ?? 0;
  }
  const frame = compactFrame(node.frame);
  return frame ? { ...frame, x: round(x), y: round(y) } : null;
}
