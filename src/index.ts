import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult
} from "@modelcontextprotocol/sdk/types.js";
import AdmZip from "adm-zip";
import { readPsd } from "ag-psd";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { access } from "node:fs/promises";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const parseSketchArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required")
});

const getNodesSummaryArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  pageName: z.string().optional(),
  maxSampleNodes: z.number().int().min(10).max(500).default(120)
});

const renderNodePreviewArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  nodeId: z.string().optional(),
  outputDir: z.string().default(path.resolve(process.cwd(), "tmp", "previews"))
});

const parsePsdArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required")
});

const getDesignIrArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  format: z.enum(["auto", "sketch", "psd"]).default("auto"),
  maxSampleNodes: z.number().int().min(10).max(500).default(120)
});

const exportCodegenContextArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  format: z.enum(["auto", "sketch", "psd"]).default("auto"),
  framework: z.enum(["react", "vue", "html"]).default("react"),
  maxSampleNodes: z.number().int().min(10).max(500).default(120)
});

const listPagesAndNodesArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  pageName: z.string().optional(),
  query: z.string().optional(),
  maxItems: z.number().int().min(20).max(2000).default(300)
});

const getNodeContextArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  nodeId: z.string().min(1, "nodeId is required"),
  depth: z.number().int().min(1).max(5).default(2),
  includeSiblings: z.boolean().default(true)
});

function textResult(text: string): CallToolResult {
  return {
    content: [{ type: "text", text }]
  };
}

type SketchPageSummary = {
  id: string;
  name: string;
  directLayerCount: number;
  descendantLayerCount: number;
};

type SketchSummary = {
  filePath: string;
  fileName: string;
  sketchFormatVersion: number | null;
  compatibleVersion: number | null;
  pageCount: number;
  pages: SketchPageSummary[];
  layerStyleCount: number;
  textStyleCount: number;
  hasImagesFolder: boolean;
};

type PsdSummary = {
  filePath: string;
  fileName: string;
  width: number | null;
  height: number | null;
  totalNodes: number;
  classTop: Array<{ nodeClass: string; count: number }>;
  sampleNodes: Array<{ class: string; name: string }>;
  colorTokens: Array<{ color: string; count: number }>;
  fontTokens: Array<{ font: string; count: number }>;
};

type DesignIrV1 = {
  irVersion: "1.0";
  sourceFormat: "sketch" | "psd";
  filePath: string;
  fileName: string;
  canvas: {
    width: number | null;
    height: number | null;
    pageCount: number;
  };
  tokens: {
    colorCount: number | null;
    textStyleCount: number | null;
    layerStyleCount: number | null;
    colorTokens: Array<{ color: string; count: number }>;
    fontTokens: Array<{ font: string; count: number }>;
  };
  structure: {
    totalNodes: number;
    classTop: Array<{ nodeClass: string; count: number }>;
    sampleNodes: Array<{ page?: string; class: string; name: string }>;
  };
  notes: string[];
};

type CodegenContext = {
  contextVersion: "1.0";
  targetFramework: "react" | "vue" | "html";
  sourceFormat: "sketch" | "psd";
  fileName: string;
  promptHints: {
    objective: string;
    constraints: string[];
    implementationHints: string[];
  };
  design: {
    canvas: DesignIrV1["canvas"];
    tokens: DesignIrV1["tokens"];
    structure: {
      totalNodes: number;
      classTop: Array<{ nodeClass: string; count: number }>;
      sampleNodes: Array<{ page?: string; class: string; name: string }>;
    };
    layoutHints: {
      primaryDirection: "vertical" | "horizontal" | "mixed";
      confidence: number;
      reasoning: string;
    };
  };
  recommendedToolSequence: string[];
};

type SketchLayerNode = {
  _class?: string;
  name?: string;
  do_objectID?: string;
  frame?: { x?: number; y?: number; width?: number; height?: number };
  style?: Record<string, unknown>;
  layers?: SketchLayerNode[];
};

type SketchPageJson = {
  layers?: SketchLayerNode[];
};

type LoadedSketch = {
  zip: AdmZip;
  documentJson: {
    pages?: Array<{ _ref?: string }>;
    layerStyles?: { objects?: unknown[] };
    layerTextStyles?: { objects?: unknown[] };
  };
  metaJson: {
    version?: number;
    compatibilityVersion?: number;
    pagesAndArtboards?: Record<string, { name?: string }>;
  };
};

type SketchCacheEntry = {
  mtimeMs: number;
  size: number;
  loaded: LoadedSketch;
};

type NodeCatalogItem = {
  page: string;
  id: string;
  name: string;
  nodeClass: string;
  path: string;
};

const sketchCache = new Map<string, SketchCacheEntry>();

async function ensureReadableFile(filePath: string): Promise<void> {
  await access(filePath);
}

function resolveSourceFormat(
  filePath: string,
  format: "auto" | "sketch" | "psd"
): "sketch" | "psd" {
  if (format !== "auto") {
    return format;
  }
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".sketch") {
    return "sketch";
  }
  if (ext === ".psd") {
    return "psd";
  }
  throw new Error(`Unsupported design file extension: ${ext || "(none)"}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compactColor(value: unknown): unknown {
  if (!isRecord(value)) {
    return value;
  }
  const red = value.red;
  const green = value.green;
  const blue = value.blue;
  const alpha = value.alpha;
  if (
    typeof red === "number" &&
    typeof green === "number" &&
    typeof blue === "number"
  ) {
    return {
      red,
      green,
      blue,
      alpha: typeof alpha === "number" ? alpha : 1
    };
  }
  return value;
}

function compactStyle(style: unknown): unknown {
  if (!isRecord(style)) {
    return null;
  }
  const compactArray = (value: unknown, mapper: (item: Record<string, unknown>) => unknown) =>
    Array.isArray(value) ? value.filter(isRecord).map(mapper).slice(0, 12) : [];

  return {
    fills: compactArray(style.fills, (fill) => ({
      fillType: fill.fillType,
      isEnabled: fill.isEnabled,
      color: compactColor(fill.color)
    })),
    borders: compactArray(style.borders, (border) => ({
      thickness: border.thickness,
      position: border.position,
      isEnabled: border.isEnabled,
      color: compactColor(border.color)
    })),
    shadows: compactArray(style.shadows, (shadow) => ({
      isEnabled: shadow.isEnabled,
      offsetX: shadow.offsetX,
      offsetY: shadow.offsetY,
      blurRadius: shadow.blurRadius,
      spread: shadow.spread,
      color: compactColor(shadow.color)
    })),
    innerShadows: compactArray(style.innerShadows, (shadow) => ({
      isEnabled: shadow.isEnabled,
      offsetX: shadow.offsetX,
      offsetY: shadow.offsetY,
      blurRadius: shadow.blurRadius,
      spread: shadow.spread,
      color: compactColor(shadow.color)
    })),
    blur: isRecord(style.blur)
      ? {
          isEnabled: style.blur.isEnabled,
          radius: style.blur.radius,
          type: style.blur.type
        }
      : null,
    contextSettings: isRecord(style.contextSettings)
      ? {
          opacity: style.contextSettings.opacity,
          blendMode: style.contextSettings.blendMode
        }
      : null
  };
}

function parseJsonEntry(zip: AdmZip, entryName: string): unknown {
  const resolvedEntryName = entryName.endsWith(".json") ? entryName : `${entryName}.json`;
  const entry = zip.getEntry(entryName) ?? zip.getEntry(resolvedEntryName);
  if (!entry) {
    throw new Error(`Missing required entry in .sketch: ${entryName}`);
  }
  const raw = entry.getData().toString("utf8");
  return JSON.parse(raw);
}

async function renderSketchPreview(
  filePath: string,
  outputDir: string,
  nodeId?: string
): Promise<{
  outputPath: string;
  sourceEntry: string;
  note: string;
}> {
  await mkdir(outputDir, { recursive: true });
  let nodeExportFailureNote: string | null = null;

  if (nodeId) {
    const sketchtoolPath = await resolveSketchtoolPath();
    if (sketchtoolPath) {
      const before = new Set(await readdir(outputDir));
      try {
        await execFileAsync(sketchtoolPath, [
          "export",
          "layers",
          filePath,
          `--item=${nodeId}`,
          `--output=${outputDir}`,
          "--formats=png",
          "--scales=1"
        ]);
        const after = await readdir(outputDir);
        const created = after.find((name) => !before.has(name));
        if (created) {
          return {
            outputPath: path.resolve(outputDir, created),
            sourceEntry: `sketchtool:${nodeId}`,
            note: "Exported node preview with sketchtool."
          };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        nodeExportFailureNote = `sketchtool node export failed: ${message}`;
      }
    } else {
      nodeExportFailureNote =
        "sketchtool was not found; set SKETCHTOOL_PATH or install Sketch outside the Mac App Store.";
    }
  }

  const zip = new AdmZip(filePath);
  const previewEntries = zip
    .getEntries()
    .filter(
      (entry: AdmZip.IZipEntry) =>
        !entry.isDirectory && entry.entryName.startsWith("previews/")
    );

  if (previewEntries.length === 0) {
    throw new Error("No preview image found under previews/ in this .sketch file");
  }

  const preferred =
    previewEntries.find((e) => e.entryName.toLowerCase().endsWith(".png")) ??
    previewEntries[0];
  const ext = path.extname(preferred.entryName) || ".png";
  const stamp = Date.now();
  const baseName = path.basename(filePath, ".sketch");
  const fileName = `${baseName}-${nodeId ?? "document-preview"}-${stamp}${ext}`;

  const targetPath = path.resolve(outputDir, fileName);
  const data = preferred.getData();
  await writeFile(targetPath, data);

  return {
    outputPath: targetPath,
    sourceEntry: preferred.entryName,
    note:
      nodeExportFailureNote ??
      (nodeId
        ? "Node-level rasterization did not produce a file; exported document preview as fallback."
        : "Exported document preview from .sketch archive.")
  };
}

async function resolveSketchtoolPath(): Promise<string | null> {
  const candidates = [
    process.env.SKETCHTOOL_PATH,
    "/Applications/Sketch.app/Contents/MacOS/sketchtool"
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next known location.
    }
  }

  return null;
}

function loadSketch(filePath: string): LoadedSketch {
  const fileStat = statSync(filePath);
  const cached = sketchCache.get(filePath);
  if (
    cached &&
    cached.mtimeMs === fileStat.mtimeMs &&
    cached.size === fileStat.size
  ) {
    return cached.loaded;
  }

  const zip = new AdmZip(filePath);
  const documentJson = parseJsonEntry(zip, "document.json") as LoadedSketch["documentJson"];
  const metaJson = parseJsonEntry(zip, "meta.json") as LoadedSketch["metaJson"];
  const loaded = { zip, documentJson, metaJson };
  sketchCache.set(filePath, {
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    loaded
  });
  return loaded;
}

function countDescendantLayers(layers: unknown): number {
  if (!Array.isArray(layers)) {
    return 0;
  }
  let total = 0;
  for (const layer of layers) {
    total += 1;
    if (layer && typeof layer === "object" && "layers" in layer) {
      total += countDescendantLayers((layer as { layers?: unknown }).layers);
    }
  }
  return total;
}

function extractPageName(meta: unknown, pageId: string): string {
  if (
    meta &&
    typeof meta === "object" &&
    "pagesAndArtboards" in meta &&
    (meta as { pagesAndArtboards?: unknown }).pagesAndArtboards &&
    typeof (meta as { pagesAndArtboards?: unknown }).pagesAndArtboards === "object"
  ) {
    const pageInfo = (
      meta as { pagesAndArtboards: Record<string, { name?: string }> }
    ).pagesAndArtboards[pageId];
    if (pageInfo?.name) {
      return pageInfo.name;
    }
  }
  return pageId;
}

function createSketchSummary(filePath: string): SketchSummary {
  const { zip, documentJson, metaJson } = loadSketch(filePath);

  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];
  const pages: SketchPageSummary[] = [];

  for (const pageRef of pageRefs) {
    if (!pageRef?._ref) {
      continue;
    }
    const pageId = pageRef._ref.replace("pages/", "").replace(".json", "");
    const pageJson = parseJsonEntry(zip, pageRef._ref) as SketchPageJson;
    const directLayerCount = Array.isArray(pageJson.layers) ? pageJson.layers.length : 0;
    pages.push({
      id: pageId,
      name: extractPageName(metaJson, pageId),
      directLayerCount,
      descendantLayerCount: countDescendantLayers(pageJson.layers)
    });
  }

  const layerStyleCount = Array.isArray(documentJson.layerStyles?.objects)
    ? documentJson.layerStyles.objects.length
    : 0;
  const textStyleCount = Array.isArray(documentJson.layerTextStyles?.objects)
    ? documentJson.layerTextStyles.objects.length
    : 0;
  const hasImagesFolder = zip
    .getEntries()
    .some((entry: AdmZip.IZipEntry) => entry.entryName.startsWith("images/"));

  return {
    filePath,
    fileName: path.basename(filePath),
    sketchFormatVersion: typeof metaJson.version === "number" ? metaJson.version : null,
    compatibleVersion:
      typeof metaJson.compatibilityVersion === "number"
        ? metaJson.compatibilityVersion
        : null,
    pageCount: pages.length,
    pages,
    layerStyleCount,
    textStyleCount,
    hasImagesFolder
  };
}

function summarizeNodes(filePath: string, pageName?: string, maxSampleNodes = 120): unknown {
  const { zip, documentJson, metaJson } = loadSketch(filePath);
  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];
  const classHistogram: Record<string, number> = {};
  const sampleNodes: Array<{ page: string; class: string; name: string }> = [];
  let totalNodes = 0;
  let includedPages = 0;

  function walk(nodes: SketchLayerNode[] | undefined, pageLabel: string): void {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const node of nodes) {
      const nodeClass = node._class ?? "unknown";
      const nodeName = node.name ?? "";
      totalNodes += 1;
      classHistogram[nodeClass] = (classHistogram[nodeClass] ?? 0) + 1;
      if (sampleNodes.length < maxSampleNodes && nodeName.trim().length > 0) {
        sampleNodes.push({ page: pageLabel, class: nodeClass, name: nodeName });
      }
      walk(node.layers, pageLabel);
    }
  }

  for (const pageRef of pageRefs) {
    if (!pageRef?._ref) {
      continue;
    }
    const pageId = pageRef._ref.replace("pages/", "").replace(".json", "");
    const pageLabel = extractPageName(metaJson, pageId);
    if (pageName && pageLabel !== pageName) {
      continue;
    }
    const pageJson = parseJsonEntry(zip, pageRef._ref) as SketchPageJson;
    includedPages += 1;
    walk(pageJson.layers, pageLabel);
  }

  const classTop = Object.entries(classHistogram)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([nodeClass, count]) => ({ nodeClass, count }));

  return {
    fileName: path.basename(filePath),
    pageFilter: pageName ?? null,
    includedPages,
    totalNodes,
    classTop,
    sampleNodes
  };
}

function listPagesAndNodes(
  filePath: string,
  pageName?: string,
  query?: string,
  maxItems = 300
): {
  fileName: string;
  pageFilter: string | null;
  query: string | null;
  totalScanned: number;
  totalMatched: number;
  returned: number;
  hasMore: boolean;
  items: NodeCatalogItem[];
} {
  const { zip, documentJson, metaJson } = loadSketch(filePath);
  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];
  const items: NodeCatalogItem[] = [];
  const q = query?.trim().toLowerCase();
  let totalScanned = 0;
  let totalMatched = 0;

  function walk(nodes: SketchLayerNode[] | undefined, page: string, pathPrefix: string): void {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const node of nodes) {
      const id = node.do_objectID ?? "";
      const name = node.name ?? "";
      const nodeClass = node._class ?? "unknown";
      const nodePath = pathPrefix ? `${pathPrefix} / ${name || nodeClass}` : name || nodeClass;
      totalScanned += 1;
      const matched =
        !q ||
        id.toLowerCase().includes(q) ||
        name.toLowerCase().includes(q) ||
        nodeClass.toLowerCase().includes(q) ||
        nodePath.toLowerCase().includes(q);
      if (matched && id) {
        totalMatched += 1;
        if (items.length < maxItems) {
          items.push({ page, id, name, nodeClass, path: nodePath });
        }
      }
      walk(node.layers, page, nodePath);
    }
  }

  for (const pageRef of pageRefs) {
    if (!pageRef?._ref) continue;
    const pageId = pageRef._ref.replace("pages/", "").replace(".json", "");
    const pageLabel = extractPageName(metaJson, pageId);
    if (pageName && pageLabel !== pageName) continue;
    const pageJson = parseJsonEntry(zip, pageRef._ref) as SketchPageJson;
    walk(pageJson.layers, pageLabel, "");
  }

  return {
    fileName: path.basename(filePath),
    pageFilter: pageName ?? null,
    query: query ?? null,
    totalScanned,
    totalMatched,
    returned: items.length,
    hasMore: totalMatched > items.length,
    items
  };
}

function getNodeContext(
  filePath: string,
  nodeId: string,
  depth = 2,
  includeSiblings = true
): unknown {
  const { zip, documentJson, metaJson } = loadSketch(filePath);
  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];
  const parentChain: SketchLayerNode[] = [];
  let page = "";
  let foundNode: SketchLayerNode | null = null;
  let siblingNodes: SketchLayerNode[] = [];
  const maxChildrenPerNode = 80;

  function prune(node: SketchLayerNode, remainDepth: number): unknown {
    const children = Array.isArray(node.layers) ? node.layers : [];
    return {
      id: node.do_objectID ?? null,
      name: node.name ?? "",
      class: node._class ?? "unknown",
      frame: node.frame ?? null,
      style: compactStyle(node.style),
      childCount: children.length,
      childrenTruncated: children.length > maxChildrenPerNode,
      children:
        remainDepth > 0
          ? children.slice(0, maxChildrenPerNode).map((child) => prune(child, remainDepth - 1))
          : []
    };
  }

  function dfs(nodes: SketchLayerNode[] | undefined, chain: SketchLayerNode[]): boolean {
    if (!Array.isArray(nodes)) return false;
    for (const node of nodes) {
      if (node.do_objectID === nodeId) {
        foundNode = node;
        parentChain.push(...chain);
        siblingNodes = nodes;
        return true;
      }
      if (dfs(node.layers, [...chain, node])) {
        return true;
      }
    }
    return false;
  }

  for (const pageRef of pageRefs) {
    if (!pageRef?._ref) continue;
    const pageId = pageRef._ref.replace("pages/", "").replace(".json", "");
    const pageLabel = extractPageName(metaJson, pageId);
    const pageJson = parseJsonEntry(zip, pageRef._ref) as SketchPageJson;
    if (dfs(pageJson.layers, [])) {
      page = pageLabel;
      break;
    }
  }

  if (!foundNode) {
    throw new Error(`Node not found: ${nodeId}`);
  }

  const parentPath = parentChain.map((n) => n.name ?? n._class ?? "unknown");
  const siblings = includeSiblings
    ? siblingNodes
        .filter((n) => n.do_objectID && n.do_objectID !== nodeId)
        .slice(0, 20)
        .map((n) => ({
          id: n.do_objectID ?? "",
          name: n.name ?? "",
          class: n._class ?? "unknown"
        }))
    : [];

  return {
    fileName: path.basename(filePath),
    page,
    targetNodeId: nodeId,
    parentPath,
    parentChain: parentChain.slice(-5).map((n) => ({
      id: n.do_objectID ?? "",
      name: n.name ?? "",
      class: n._class ?? "unknown"
    })),
    siblings,
    node: prune(foundNode, depth)
  };
}

function summarizePsdNodeClass(layer: Record<string, unknown>): string {
  const section = typeof layer.sectionDividerType === "number" ? layer.sectionDividerType : null;
  if (section === 1 || section === 2 || section === 3) {
    return "group";
  }
  if (typeof layer.text === "object" && layer.text !== null) {
    return "text";
  }
  if (typeof layer.vectorFill === "object" || typeof layer.vectorStroke === "object") {
    return "shape";
  }
  if (layer.canvas) {
    return "bitmap";
  }
  return "layer";
}

function normalizeRgbaToHex(r?: number, g?: number, b?: number, a?: number): string | null {
  if (
    typeof r !== "number" ||
    typeof g !== "number" ||
    typeof b !== "number" ||
    Number.isNaN(r) ||
    Number.isNaN(g) ||
    Number.isNaN(b)
  ) {
    return null;
  }
  const rr = Math.max(0, Math.min(255, Math.round(r)));
  const gg = Math.max(0, Math.min(255, Math.round(g)));
  const bb = Math.max(0, Math.min(255, Math.round(b)));
  const alpha = typeof a === "number" && !Number.isNaN(a) ? Math.max(0, Math.min(1, a)) : 1;
  const aa = Math.round(alpha * 255);
  const toHex = (n: number) => n.toString(16).padStart(2, "0");
  return aa < 255
    ? `#${toHex(rr)}${toHex(gg)}${toHex(bb)}${toHex(aa)}`
    : `#${toHex(rr)}${toHex(gg)}${toHex(bb)}`;
}

function topTokens(tokenMap: Record<string, number>, limit = 12): Array<{ token: string; count: number }> {
  return Object.entries(tokenMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([token, count]) => ({ token, count }));
}

function inferLayoutHintsFromClasses(
  classTop: Array<{ nodeClass: string; count: number }>
): {
  primaryDirection: "vertical" | "horizontal" | "mixed";
  confidence: number;
  reasoning: string;
} {
  const map = Object.fromEntries(classTop.map((i) => [i.nodeClass, i.count]));
  const text = map.text ?? 0;
  const group = map.group ?? 0;
  const shapeGroupLike = group + (map.shapeGroup ?? 0);
  const symbolLike = (map.symbolInstance ?? 0) + (map.symbolMaster ?? 0);
  const total = classTop.reduce((sum, i) => sum + i.count, 0) || 1;

  const containerRatio = (shapeGroupLike + symbolLike) / total;
  const textRatio = text / total;

  if (containerRatio > 0.45 && textRatio > 0.2) {
    return {
      primaryDirection: "vertical",
      confidence: 0.66,
      reasoning: "Container and text nodes dominate, which often maps to stacked UI sections."
    };
  }
  if (containerRatio > 0.45 && textRatio <= 0.2) {
    return {
      primaryDirection: "horizontal",
      confidence: 0.55,
      reasoning: "Container-heavy structure with less text often indicates row-based compositions."
    };
  }
  return {
    primaryDirection: "mixed",
    confidence: 0.42,
    reasoning: "Class distribution is balanced; preserve source hierarchy first, then refine layout."
  };
}

function extractSketchTokens(filePath: string): {
  colorTokens: Array<{ color: string; count: number }>;
  fontTokens: Array<{ font: string; count: number }>;
} {
  const { documentJson } = loadSketch(filePath);
  const colorMap: Record<string, number> = {};
  const fontMap: Record<string, number> = {};

  const layerStyleObjects = Array.isArray(documentJson.layerStyles?.objects)
    ? documentJson.layerStyles.objects
    : [];
  const textStyleObjects = Array.isArray(documentJson.layerTextStyles?.objects)
    ? documentJson.layerTextStyles.objects
    : [];

  for (const styleObj of layerStyleObjects) {
    const style = (styleObj as { value?: { fills?: unknown[] } }).value;
    const fills = Array.isArray(style?.fills) ? style.fills : [];
    for (const fill of fills) {
      const color = (fill as { color?: string }).color;
      if (typeof color === "string" && color.trim().length > 0) {
        colorMap[color] = (colorMap[color] ?? 0) + 1;
      }
    }
  }

  for (const styleObj of textStyleObjects) {
    const value = (styleObj as { value?: { encodedAttributes?: Record<string, unknown> } }).value;
    const attrs = value?.encodedAttributes ?? {};
    const color = (attrs.MSAttributedStringColorAttribute as { value?: string })?.value;
    const fontName = (attrs.MSAttributedStringFontAttribute as { attributes?: { name?: string } })
      ?.attributes?.name;
    if (typeof color === "string" && color.trim().length > 0) {
      colorMap[color] = (colorMap[color] ?? 0) + 1;
    }
    if (typeof fontName === "string" && fontName.trim().length > 0) {
      fontMap[fontName] = (fontMap[fontName] ?? 0) + 1;
    }
  }

  return {
    colorTokens: topTokens(colorMap).map((t) => ({ color: t.token, count: t.count })),
    fontTokens: topTokens(fontMap).map((t) => ({ font: t.token, count: t.count }))
  };
}

async function createPsdSummary(filePath: string, maxSampleNodes = 120): Promise<PsdSummary> {
  const buffer = await readFile(filePath);
  const psd = readPsd(buffer, {
    skipLayerImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true
  });

  const classHistogram: Record<string, number> = {};
  const colorHistogram: Record<string, number> = {};
  const fontHistogram: Record<string, number> = {};
  const sampleNodes: Array<{ class: string; name: string }> = [];
  let totalNodes = 0;

  function walk(layers: Array<Record<string, unknown>> | undefined): void {
    if (!Array.isArray(layers)) {
      return;
    }
    for (const layer of layers) {
      const nodeClass = summarizePsdNodeClass(layer);
      const nodeName = typeof layer.name === "string" ? layer.name : "";
      totalNodes += 1;
      classHistogram[nodeClass] = (classHistogram[nodeClass] ?? 0) + 1;
      if (sampleNodes.length < maxSampleNodes && nodeName.trim().length > 0) {
        sampleNodes.push({ class: nodeClass, name: nodeName });
      }
      const textObj = layer.text as
        | { style?: { font?: { name?: string }; fillColor?: { r?: number; g?: number; b?: number; a?: number } } }
        | undefined;
      const fontName = textObj?.style?.font?.name;
      if (typeof fontName === "string" && fontName.trim().length > 0) {
        fontHistogram[fontName] = (fontHistogram[fontName] ?? 0) + 1;
      }
      const fill = textObj?.style?.fillColor;
      const textColor = normalizeRgbaToHex(fill?.r, fill?.g, fill?.b, fill?.a);
      if (textColor) {
        colorHistogram[textColor] = (colorHistogram[textColor] ?? 0) + 1;
      }
      const children = Array.isArray(layer.children)
        ? (layer.children as Array<Record<string, unknown>>)
        : undefined;
      walk(children);
    }
  }

  walk(Array.isArray(psd.children) ? (psd.children as Array<Record<string, unknown>>) : undefined);

  const classTop = Object.entries(classHistogram)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([nodeClass, count]) => ({ nodeClass, count }));

  return {
    filePath,
    fileName: path.basename(filePath),
    width: typeof psd.width === "number" ? psd.width : null,
    height: typeof psd.height === "number" ? psd.height : null,
    totalNodes,
    classTop,
    sampleNodes,
    colorTokens: topTokens(colorHistogram).map((t) => ({ color: t.token, count: t.count })),
    fontTokens: topTokens(fontHistogram).map((t) => ({ font: t.token, count: t.count }))
  };
}

async function createDesignIr(
  filePath: string,
  format: "auto" | "sketch" | "psd",
  maxSampleNodes = 120
): Promise<DesignIrV1> {
  const resolvedFormat = resolveSourceFormat(filePath, format);

  if (resolvedFormat === "sketch") {
    const baseSummary = createSketchSummary(filePath);
    const sketchTokens = extractSketchTokens(filePath);
    const nodeSummary = summarizeNodes(filePath, undefined, maxSampleNodes) as {
      totalNodes: number;
      classTop: Array<{ nodeClass: string; count: number }>;
      sampleNodes: Array<{ page: string; class: string; name: string }>;
    };
    return {
      irVersion: "1.0",
      sourceFormat: "sketch",
      filePath: baseSummary.filePath,
      fileName: baseSummary.fileName,
      canvas: {
        width: null,
        height: null,
        pageCount: baseSummary.pageCount
      },
      tokens: {
        colorCount: sketchTokens.colorTokens.length,
        textStyleCount: baseSummary.textStyleCount,
        layerStyleCount: baseSummary.layerStyleCount,
        colorTokens: sketchTokens.colorTokens,
        fontTokens: sketchTokens.fontTokens
      },
      structure: {
        totalNodes: nodeSummary.totalNodes,
        classTop: nodeSummary.classTop,
        sampleNodes: nodeSummary.sampleNodes
      },
      notes: [
        "Sketch IR currently focuses on structure/token hints; geometry normalization is next.",
        "Use render_node_preview to pair this IR with visual reference."
      ]
    };
  }

  const psdSummary = await createPsdSummary(filePath, maxSampleNodes);
  return {
    irVersion: "1.0",
    sourceFormat: "psd",
    filePath: psdSummary.filePath,
    fileName: psdSummary.fileName,
    canvas: {
      width: psdSummary.width,
      height: psdSummary.height,
      pageCount: 1
    },
    tokens: {
      colorCount: psdSummary.colorTokens.length,
      textStyleCount: null,
      layerStyleCount: null,
      colorTokens: psdSummary.colorTokens,
      fontTokens: psdSummary.fontTokens
    },
    structure: {
      totalNodes: psdSummary.totalNodes,
      classTop: psdSummary.classTop,
      sampleNodes: psdSummary.sampleNodes
    },
    notes: [
      "PSD IR currently uses parser-level layer semantics and names.",
      "Token extraction currently covers text colors and font names."
    ]
  };
}

async function createCodegenContext(
  filePath: string,
  format: "auto" | "sketch" | "psd",
  framework: "react" | "vue" | "html",
  maxSampleNodes = 120
): Promise<CodegenContext> {
  const ir = await createDesignIr(filePath, format, maxSampleNodes);
  const layoutHints = inferLayoutHintsFromClasses(ir.structure.classTop);

  const baseConstraints = [
    "Prefer semantic structure over absolute positioning when possible.",
    "Keep typography and color tokens consistent with design tokens.",
    "Use visual preview for final pixel-level verification."
  ];

  const frameworkHints: Record<"react" | "vue" | "html", string[]> = {
    react: [
      "Use composable components and props for repeated patterns.",
      "Prefer CSS modules or Tailwind utilities consistently within the file."
    ],
    vue: [
      "Use SFC structure with template-first hierarchy mapping.",
      "Extract repeated UI blocks into reusable child components."
    ],
    html: [
      "Output clean semantic HTML sections and BEM-like class naming.",
      "Separate structure and style clearly for maintainability."
    ]
  };

  return {
    contextVersion: "1.0",
    targetFramework: framework,
    sourceFormat: ir.sourceFormat,
    fileName: ir.fileName,
    promptHints: {
      objective: "Generate high-fidelity UI code from normalized design context.",
      constraints: baseConstraints,
      implementationHints: frameworkHints[framework]
    },
    design: {
      canvas: ir.canvas,
      tokens: ir.tokens,
      structure: {
        totalNodes: ir.structure.totalNodes,
        classTop: ir.structure.classTop,
        sampleNodes: ir.structure.sampleNodes
      },
      layoutHints
    },
    recommendedToolSequence: [
      "1) get_design_ir",
      "2) render_node_preview",
      "3) generate implementation from context",
      "4) visual diff and fix spacing/typography"
    ]
  };
}

async function main(): Promise<void> {
  const server = new Server(
    {
      name: "design-mcp-server",
      version: "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "health_check",
          description: "Check MCP server is running",
          inputSchema: {
            type: "object",
            properties: {}
          }
        },
        {
          name: "parse_sketch",
          description: "Parse a Sketch file and return structured summary for LLM input",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .sketch file"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "get_nodes_summary",
          description: "Return token-optimized node summary for one/all pages",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .sketch file"
              },
              pageName: {
                type: "string",
                description: "Optional exact page name filter"
              },
              maxSampleNodes: {
                type: "number",
                description: "Cap sample named nodes in response (10-500)"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "render_node_preview",
          description:
            "Export preview image from a Sketch file for visual alignment in LLM workflows",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .sketch file"
              },
              nodeId: {
                type: "string",
                description:
                  "Optional node id (currently placeholder; falls back to document preview)"
              },
              outputDir: {
                type: "string",
                description: "Output directory for exported image"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "parse_psd",
          description: "Parse a PSD file and return structured summary for LLM input",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .psd file"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "get_design_ir",
          description: "Return normalized Design IR v1 from Sketch or PSD",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to .sketch or .psd file"
              },
              format: {
                type: "string",
                enum: ["auto", "sketch", "psd"],
                description: "Source format override; default auto by extension"
              },
              maxSampleNodes: {
                type: "number",
                description: "Cap sample named nodes in response (10-500)"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "export_codegen_context",
          description: "Build LLM-ready codegen context from Sketch/PSD IR",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to .sketch or .psd file"
              },
              format: {
                type: "string",
                enum: ["auto", "sketch", "psd"],
                description: "Source format override; default auto by extension"
              },
              framework: {
                type: "string",
                enum: ["react", "vue", "html"],
                description: "Target code framework"
              },
              maxSampleNodes: {
                type: "number",
                description: "Cap sample named nodes in response (10-500)"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "list_pages_and_nodes",
          description: "List lightweight Sketch node catalog for node-id based retrieval",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .sketch file"
              },
              pageName: {
                type: "string",
                description: "Optional exact page name filter"
              },
              query: {
                type: "string",
                description: "Optional fuzzy query on id/name/class/path"
              },
              maxItems: {
                type: "number",
                description: "Max returned items (20-2000)"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "get_node_context",
          description: "Get target Sketch node subtree and neighborhood by nodeId",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .sketch file"
              },
              nodeId: {
                type: "string",
                description: "Target node do_objectID"
              },
              depth: {
                type: "number",
                description: "Child subtree depth (1-5)"
              },
              includeSiblings: {
                type: "boolean",
                description: "Whether to include sibling list for context"
              }
            },
            required: ["filePath", "nodeId"]
          }
        }
      ]
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (name === "health_check") {
      return textResult("design-mcp-server is running");
    }

    if (name === "parse_sketch") {
      const parsed = parseSketchArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }

      const { filePath } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }

      try {
        await ensureReadableFile(filePath);
        const summary = createSketchSummary(filePath);
        return textResult(JSON.stringify(summary, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`parse_sketch failed: ${message}`);
      }
    }

    if (name === "get_nodes_summary") {
      const parsed = getNodesSummaryArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, pageName, maxSampleNodes } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }

      try {
        await ensureReadableFile(filePath);
        const summary = summarizeNodes(filePath, pageName, maxSampleNodes);
        return textResult(JSON.stringify(summary, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`get_nodes_summary failed: ${message}`);
      }
    }

    if (name === "render_node_preview") {
      const parsed = renderNodePreviewArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, outputDir, nodeId } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }

      try {
        await ensureReadableFile(filePath);
        const result = await renderSketchPreview(filePath, outputDir, nodeId);
        return textResult(JSON.stringify(result, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`render_node_preview failed: ${message}`);
      }
    }

    if (name === "parse_psd") {
      const parsed = parsePsdArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".psd")) {
        return textResult("filePath must point to a .psd file");
      }

      try {
        await ensureReadableFile(filePath);
        const summary = await createPsdSummary(filePath);
        return textResult(JSON.stringify(summary, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`parse_psd failed: ${message}`);
      }
    }

    if (name === "get_design_ir") {
      const parsed = getDesignIrArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, format, maxSampleNodes } = parsed.data;

      try {
        await ensureReadableFile(filePath);
        const ir = await createDesignIr(filePath, format, maxSampleNodes);
        return textResult(JSON.stringify(ir, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`get_design_ir failed: ${message}`);
      }
    }

    if (name === "export_codegen_context") {
      const parsed = exportCodegenContextArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, format, framework, maxSampleNodes } = parsed.data;

      try {
        await ensureReadableFile(filePath);
        const context = await createCodegenContext(filePath, format, framework, maxSampleNodes);
        return textResult(JSON.stringify(context, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`export_codegen_context failed: ${message}`);
      }
    }

    if (name === "list_pages_and_nodes") {
      const parsed = listPagesAndNodesArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, pageName, query, maxItems } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }
      try {
        await ensureReadableFile(filePath);
        const result = listPagesAndNodes(filePath, pageName, query, maxItems);
        return textResult(JSON.stringify(result, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`list_pages_and_nodes failed: ${message}`);
      }
    }

    if (name === "get_node_context") {
      const parsed = getNodeContextArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, nodeId, depth, includeSiblings } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }
      try {
        await ensureReadableFile(filePath);
        const result = getNodeContext(filePath, nodeId, depth, includeSiblings);
        return textResult(JSON.stringify(result, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`get_node_context failed: ${message}`);
      }
    }

    return textResult(`Unknown tool: ${name}`);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("[design-mcp-server] fatal:", error);
  process.exit(1);
});
