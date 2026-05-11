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
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const parseSketchArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required")
});

const getNodesSummaryArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  pageName: z.string().optional(),
  maxSampleNodes: z.number().int().min(10).max(500).default(120),
  nodeId: z.string().optional(),
  detailLevel: z.enum(["summary", "raw"]).default("summary")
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
  maxSampleNodes: z.number().int().min(10).max(500).default(120),
  nodeId: z.string().optional(),
  detailLevel: z.enum(["summary", "raw"]).default("summary")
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
  includeSiblings: z.boolean().default(true),
  detailLevel: z.enum(["summary", "raw"]).default("summary")
});

const listVisibleTopLevelNodesArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  pageName: z.string().optional(),
  rootNodeId: z.string().optional(),
  reverseForLayerPanel: z.boolean().default(true)
});

const prepareNodeSelectionArgsSchema = z.object({
  filePath: z.string().min(1, "filePath is required"),
  pageName: z.string().optional(),
  rootNodeId: z.string().optional()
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
    targetNodeContext?: unknown;
  };
  recommendedToolSequence: string[];
};

type SketchLayerNode = {
  _class?: string;
  name?: string;
  do_objectID?: string;
  isVisible?: boolean;
  frame?: { x?: number; y?: number; width?: number; height?: number };
  style?: Record<string, unknown>;
  layers?: SketchLayerNode[];
  attributedString?: {
    string?: string;
    attributes?: Array<{ attributes?: Record<string, unknown> }>;
  };
  fixedRadius?: number;
  cornerRadius?: number;
  rotation?: number;
  resizingConstraint?: number;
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

type VisibleTopLevelNode = {
  id: string;
  name: string;
  nodeClass: string;
  frame: SketchLayerNode["frame"] | null;
  childCount: number;
  sourceIndex: number;
};

type VisibleTopLevelNodesResult = {
  fileName: string;
  page: {
    id: string;
    name: string;
  };
  scope: string;
  root: {
    id: string | null;
    name: string;
    nodeClass: string;
    frame: SketchLayerNode["frame"] | null;
    childCount: number;
  } | null;
  hiddenTopLevelCount: number;
  returned: number;
  order: string;
  nodes: VisibleTopLevelNode[];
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

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function compactFrame(frame: SketchLayerNode["frame"] | null | undefined): {
  x: number;
  y: number;
  width: number;
  height: number;
} | null {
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

function offsetFrame(
  frame: ReturnType<typeof compactFrame>,
  offsetX: number,
  offsetY: number
): ReturnType<typeof compactFrame> {
  if (!frame) {
    return null;
  }
  return {
    ...frame,
    x: round(frame.x + offsetX),
    y: round(frame.y + offsetY)
  };
}

function relativeFrame(
  frame: ReturnType<typeof compactFrame>,
  rootFrame: ReturnType<typeof compactFrame>
): ReturnType<typeof compactFrame> {
  if (!frame || !rootFrame) {
    return frame;
  }
  return {
    ...frame,
    x: round(frame.x - rootFrame.x),
    y: round(frame.y - rootFrame.y)
  };
}

function normalizeSketchColor(value: unknown): {
  red: number;
  green: number;
  blue: number;
  alpha: number;
  hex: string;
  rgba: string;
} | unknown {
  if (!isRecord(value)) {
    return value;
  }
  const red = numberOrNull(value.red);
  const green = numberOrNull(value.green);
  const blue = numberOrNull(value.blue);
  const alpha = numberOrNull(value.alpha) ?? 1;
  if (red === null || green === null || blue === null) {
    return value;
  }
  const to255 = (channel: number) => Math.max(0, Math.min(255, Math.round(channel * 255)));
  const r = to255(red);
  const g = to255(green);
  const b = to255(blue);
  const a = Math.max(0, Math.min(1, alpha));
  const toHex = (channel: number) => channel.toString(16).padStart(2, "0");
  return {
    red: round(red),
    green: round(green),
    blue: round(blue),
    alpha: round(a),
    hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`,
    rgba: `rgba(${r}, ${g}, ${b}, ${round(a)})`
  };
}

function compactColor(value: unknown): unknown {
  return normalizeSketchColor(value);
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

function extractTextContent(node: SketchLayerNode): string | null {
  if (typeof node.attributedString?.string === "string") {
    return node.attributedString.string;
  }
  return node._class === "text" && typeof node.name === "string" ? node.name : null;
}

function extractTypography(node: SketchLayerNode): unknown {
  const firstRun = node.attributedString?.attributes?.[0]?.attributes;
  if (!firstRun) {
    return null;
  }
  const font = firstRun.MSAttributedStringFontAttribute;
  const color = firstRun.MSAttributedStringColorAttribute;
  const paragraphStyle = firstRun.paragraphStyle;
  const fontAttrs = isRecord(font) && isRecord(font.attributes) ? font.attributes : {};
  return {
    fontName: typeof fontAttrs.name === "string" ? fontAttrs.name : null,
    fontSize: numberOrNull(fontAttrs.size),
    color: compactColor(color),
    alignment: isRecord(paragraphStyle) ? paragraphStyle.alignment : null,
    lineHeight:
      isRecord(paragraphStyle) && typeof paragraphStyle.maximumLineHeight === "number"
        ? paragraphStyle.maximumLineHeight
        : null
  };
}

function extractCornerRadius(node: SketchLayerNode): number | null {
  return numberOrNull(node.fixedRadius) ?? numberOrNull(node.cornerRadius);
}

function fontWeightFromName(fontName: unknown): number | null {
  if (typeof fontName !== "string") {
    return null;
  }
  if (/semibold|medium/i.test(fontName)) {
    return 600;
  }
  if (/bold/i.test(fontName)) {
    return 700;
  }
  if (/regular/i.test(fontName)) {
    return 400;
  }
  return null;
}

function cssFromNode(node: SketchLayerNode): Record<string, string | number> {
  const css: Record<string, string | number> = {};
  const fill = firstEnabledFillHex(node.style);
  const radius = extractCornerRadius(node);
  const typography = extractTypography(node);

  if (fill) {
    css.backgroundColor = fill;
  }
  if (radius !== null) {
    css.borderRadius = radius;
  }
  if (isRecord(typography)) {
    const color = typography.color;
    if (isRecord(color) && typeof color.hex === "string") {
      css.color = color.hex;
    }
    if (typeof typography.fontSize === "number") {
      css.fontSize = typography.fontSize;
    }
    if (typeof typography.lineHeight === "number") {
      css.lineHeight = `${typography.lineHeight}px`;
    }
    const fontWeight = fontWeightFromName(typography.fontName);
    if (fontWeight) {
      css.fontWeight = fontWeight;
    }
  }
  return css;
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

function findSketchNodeById(nodes: SketchLayerNode[] | undefined, nodeId: string): SketchLayerNode | null {
  if (!Array.isArray(nodes)) {
    return null;
  }
  for (const node of nodes) {
    if (node.do_objectID === nodeId) {
      return node;
    }
    const child = findSketchNodeById(node.layers, nodeId);
    if (child) {
      return child;
    }
  }
  return null;
}

function findSketchNodeByIdInFile(
  filePath: string,
  nodeId: string,
  pageName?: string
): { pageLabel: string; node: SketchLayerNode } {
  const { zip, documentJson, metaJson } = loadSketch(filePath);
  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];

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
    const found = findSketchNodeById(pageJson.layers, nodeId);
    if (found) {
      return { pageLabel, node: found };
    }
  }

  throw new Error(`Node not found: ${nodeId}`);
}

function summarizeNodes(
  filePath: string,
  pageName?: string,
  maxSampleNodes = 120,
  nodeId?: string,
  detailLevel: "summary" | "raw" = "summary"
): unknown {
  if (nodeId) {
    const { pageLabel, node } = findSketchNodeByIdInFile(filePath, nodeId, pageName);
    const classHistogram: Record<string, number> = {};
    const sampleNodes: Array<{ page: string; class: string; name: string }> = [];
    let totalNodes = 0;

    function walk(nodes: SketchLayerNode[] | undefined, pageLbl: string): void {
      if (!Array.isArray(nodes)) {
        return;
      }
      for (const n of nodes) {
        const nc = n._class ?? "unknown";
        const nn = n.name ?? "";
        totalNodes += 1;
        classHistogram[nc] = (classHistogram[nc] ?? 0) + 1;
        if (sampleNodes.length < maxSampleNodes && nn.trim().length > 0) {
          sampleNodes.push({ page: pageLbl, class: nc, name: nn });
        }
        walk(n.layers, pageLbl);
      }
    }

    const rootClass = node._class ?? "unknown";
    const rootName = node.name ?? "";
    totalNodes += 1;
    classHistogram[rootClass] = (classHistogram[rootClass] ?? 0) + 1;
    if (sampleNodes.length < maxSampleNodes && rootName.trim().length > 0) {
      sampleNodes.push({ page: pageLabel, class: rootClass, name: rootName });
    }
    walk(node.layers, pageLabel);

    const classTop = Object.entries(classHistogram)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([nClass, count]) => ({ nodeClass: nClass, count }));

    const base = {
      fileName: path.basename(filePath),
      pageFilter: pageName ?? pageLabel,
      scope: "subtree" as const,
      rootNodeId: node.do_objectID ?? null,
      includedPages: 1,
      totalNodes,
      classTop,
      sampleNodes
    };

    if (detailLevel === "raw") {
      return { ...base, rawNode: node };
    }
    return base;
  }

  const { zip, documentJson, metaJson } = loadSketch(filePath);
  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];
  const classHistogram: Record<string, number> = {};
  const sampleNodes: Array<{ page: string; class: string; name: string }> = [];
  let totalNodes = 0;
  let includedPages = 0;

  function walk(nodes: SketchLayerNode[] | undefined, pageLbl: string): void {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const node of nodes) {
      const nodeClass = node._class ?? "unknown";
      const nodeName = node.name ?? "";
      totalNodes += 1;
      classHistogram[nodeClass] = (classHistogram[nodeClass] ?? 0) + 1;
      if (sampleNodes.length < maxSampleNodes && nodeName.trim().length > 0) {
        sampleNodes.push({ page: pageLbl, class: nodeClass, name: nodeName });
      }
      walk(node.layers, pageLbl);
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
    .map(([nClass, count]) => ({ nodeClass: nClass, count }));

  return {
    fileName: path.basename(filePath),
    pageFilter: pageName ?? null,
    includedPages,
    totalNodes,
    classTop,
    sampleNodes
  };
}

function nodeToVisibleTopLevelItem(node: SketchLayerNode, sourceIndex: number): VisibleTopLevelNode {
  return {
    id: node.do_objectID ?? "",
    name: node.name ?? "",
    nodeClass: node._class ?? "unknown",
    frame: node.frame ?? null,
    childCount: Array.isArray(node.layers) ? node.layers.length : 0,
    sourceIndex
  };
}

function listVisibleTopLevelNodes(
  filePath: string,
  pageName?: string,
  rootNodeId?: string,
  reverseForLayerPanel = true
): VisibleTopLevelNodesResult {
  const { zip, documentJson, metaJson } = loadSketch(filePath);
  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];
  const pages = pageRefs.map((pageRef) => {
    const pageId = pageRef._ref?.replace("pages/", "").replace(".json", "") ?? "";
    return {
      pageRef,
      pageId,
      pageLabel: extractPageName(metaJson, pageId)
    };
  });

  const selectedPage = pageName
    ? pages.find((page) => page.pageLabel === pageName)
    : pages[0];
  if (!selectedPage?.pageRef._ref) {
    throw new Error(pageName ? `Page not found: ${pageName}` : "No page found in Sketch file");
  }

  const pageJson = parseJsonEntry(zip, selectedPage.pageRef._ref) as SketchPageJson;
  const pageLayers = Array.isArray(pageJson.layers) ? pageJson.layers : [];
  let rootNode: SketchLayerNode | null = null;
  let scope = "page";
  let candidates = pageLayers;

  if (rootNodeId) {
    rootNode = findSketchNodeById(pageLayers, rootNodeId);
    if (!rootNode) {
      throw new Error(`Root node not found: ${rootNodeId}`);
    }
    candidates = Array.isArray(rootNode.layers) ? rootNode.layers : [];
    scope = "rootNode";
  } else {
    const visiblePageLayers = pageLayers.filter((node) => node.isVisible !== false);
    if (visiblePageLayers.length === 1 && Array.isArray(visiblePageLayers[0].layers)) {
      rootNode = visiblePageLayers[0];
      candidates = visiblePageLayers[0].layers ?? [];
      scope = "singleVisiblePageRoot";
    }
  }

  const sourceOrderNodes = candidates
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => node.isVisible !== false && node.do_objectID)
    .map(({ node, index }) => nodeToVisibleTopLevelItem(node, index));
  const nodes = reverseForLayerPanel ? [...sourceOrderNodes].reverse() : sourceOrderNodes;

  return {
    fileName: path.basename(filePath),
    page: {
      id: selectedPage.pageId,
      name: selectedPage.pageLabel
    },
    scope,
    root: rootNode
      ? {
          id: rootNode.do_objectID ?? null,
          name: rootNode.name ?? "",
          nodeClass: rootNode._class ?? "unknown",
          frame: rootNode.frame ?? null,
          childCount: Array.isArray(rootNode.layers) ? rootNode.layers.length : 0
        }
      : null,
    hiddenTopLevelCount: candidates.filter((node) => node.isVisible === false).length,
    returned: nodes.length,
    order: reverseForLayerPanel ? "layer-panel" : "source",
    nodes
  };
}

function prepareNodeSelection(
  filePath: string,
  pageName?: string,
  rootNodeId?: string
): unknown {
  const result = listVisibleTopLevelNodes(filePath, pageName, rootNodeId, true);
  return {
    ...result,
    selectionPrompt: "请选择一个第一层可见节点作为本次要实现的区域。",
    selectionOptions: result.nodes.map((node) => ({
      id: node.id,
      label: node.name || node.nodeClass,
      description: `${node.nodeClass} · children=${node.childCount}` +
        (node.frame
          ? ` · ${node.frame.width}x${node.frame.height} @ (${node.frame.x}, ${node.frame.y})`
          : "")
    })),
    nextStepAfterUserSelection: {
      tool: "render_node_preview",
      reason: "导出用户选择节点的截图，必须让用户二次确认选区正确后再读取深层上下文。",
      argumentsTemplate: {
        filePath,
        nodeId: "<selected selectionOptions.id>",
        outputDir: path.resolve(process.cwd(), "tmp", "previews")
      }
    },
    nextStepAfterPreviewConfirmed: {
      tool: "get_node_context",
      reason: "用户确认截图无误后，再读取该节点局部结构用于生成代码。",
      argumentsTemplate: {
        filePath,
        nodeId: "<selected selectionOptions.id>",
        depth: 2,
        includeSiblings: true
      }
    }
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

function summarizeLayout(
  node: SketchLayerNode,
  targetAbsoluteFrame: ReturnType<typeof compactFrame>
): unknown {
  const children = Array.isArray(node.layers)
    ? node.layers.filter((child) => child.isVisible !== false && child.do_objectID)
    : [];
  const items = children
    .map((child) => {
      const childFrame = compactFrame(child.frame);
      const absoluteFrame = targetAbsoluteFrame
        ? offsetFrame(childFrame, targetAbsoluteFrame.x, targetAbsoluteFrame.y)
        : childFrame;
      return {
        id: child.do_objectID ?? "",
        name: child.name ?? "",
        class: child._class ?? "unknown",
        frame: childFrame,
        absoluteFrame,
        primaryFill: firstEnabledFillHex(child.style),
        childCount: Array.isArray(child.layers) ? child.layers.length : 0
      };
    })
    .filter((item) => item.frame);

  const sortedByX = [...items].sort((a, b) => (a.frame?.x ?? 0) - (b.frame?.x ?? 0));
  const sortedByY = [...items].sort((a, b) => (a.frame?.y ?? 0) - (b.frame?.y ?? 0));
  const sameRow =
    sortedByY.length > 1 &&
    Math.max(...sortedByY.map((item) => item.frame?.y ?? 0)) -
      Math.min(...sortedByY.map((item) => item.frame?.y ?? 0)) <=
      4;
  const sameColumn =
    sortedByX.length > 1 &&
    Math.max(...sortedByX.map((item) => item.frame?.x ?? 0)) -
      Math.min(...sortedByX.map((item) => item.frame?.x ?? 0)) <=
      4;

  const direction = sameRow ? "row" : sameColumn ? "column" : "mixed";
  const ordered = direction === "row" ? sortedByX : sortedByY;
  const gaps = ordered.slice(1).map((item, index) => {
    const prev = ordered[index];
    if (direction === "row") {
      return round((item.frame?.x ?? 0) - ((prev.frame?.x ?? 0) + (prev.frame?.width ?? 0)));
    }
    return round((item.frame?.y ?? 0) - ((prev.frame?.y ?? 0) + (prev.frame?.height ?? 0)));
  });

  return {
    directVisibleChildCount: items.length,
    inferredDirection: direction,
    gaps,
    children: ordered.slice(0, 24)
  };
}

function firstEnabledFillHex(style: unknown): string | null {
  if (!isRecord(style) || !Array.isArray(style.fills)) {
    return null;
  }
  const fill = style.fills.find((item) => isRecord(item) && item.isEnabled !== false);
  if (!isRecord(fill)) {
    return null;
  }
  const color = compactColor(fill.color);
  return isRecord(color) && typeof color.hex === "string" ? color.hex : null;
}

function getNodeContext(
  filePath: string,
  nodeId: string,
  depth = 2,
  includeSiblings = true,
  detailLevel: "summary" | "raw" = "summary"
): unknown {
  const { zip, documentJson, metaJson } = loadSketch(filePath);
  const pageRefs = Array.isArray(documentJson.pages) ? documentJson.pages : [];
  const parentChain: SketchLayerNode[] = [];
  let page = "";
  let foundNode: SketchLayerNode | null = null;
  let siblingNodes: SketchLayerNode[] = [];
  const maxChildrenPerNode = 80;

  function absoluteFrameForChain(chain: SketchLayerNode[], node: SketchLayerNode): ReturnType<typeof compactFrame> {
    let x = 0;
    let y = 0;
    for (const item of [...chain, node]) {
      x += item.frame?.x ?? 0;
      y += item.frame?.y ?? 0;
    }
    const pageRoot = chain[0]?.frame;
    x -= pageRoot?.x ?? 0;
    y -= pageRoot?.y ?? 0;
    const frame = compactFrame(node.frame);
    return frame ? { ...frame, x: round(x), y: round(y) } : null;
  }

  function prune(
    node: SketchLayerNode,
    remainDepth: number,
    absoluteParentX: number,
    absoluteParentY: number,
    targetAbsoluteFrame: ReturnType<typeof compactFrame>
  ): unknown {
    const children = Array.isArray(node.layers) ? node.layers : [];
    const frame = compactFrame(node.frame);
    const absoluteFrame = offsetFrame(frame, absoluteParentX, absoluteParentY);
    return {
      id: node.do_objectID ?? null,
      name: node.name ?? "",
      class: node._class ?? "unknown",
      frame,
      absoluteFrame,
      relativeFrame: relativeFrame(absoluteFrame, targetAbsoluteFrame),
      text: extractTextContent(node),
      typography: extractTypography(node),
      css: cssFromNode(node),
      cornerRadius: extractCornerRadius(node),
      rotation: numberOrNull(node.rotation),
      resizingConstraint: numberOrNull(node.resizingConstraint),
      style: compactStyle(node.style),
      childCount: children.length,
      childrenTruncated: children.length > maxChildrenPerNode,
      children:
        remainDepth > 0
          ? children
              .slice(0, maxChildrenPerNode)
              .map((child) =>
                prune(
                  child,
                  remainDepth - 1,
                  absoluteFrame?.x ?? absoluteParentX,
                  absoluteFrame?.y ?? absoluteParentY,
                  targetAbsoluteFrame
                )
              )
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

  const targetNode = foundNode as SketchLayerNode;
  const parentPath = parentChain.map((n) => n.name ?? n._class ?? "unknown");
  const targetAbsoluteFrame = absoluteFrameForChain(parentChain, targetNode);
  const siblings = includeSiblings
    ? siblingNodes
        .filter((n) => n.do_objectID && n.do_objectID !== nodeId)
        .slice(0, 20)
        .map((n) => ({
          id: n.do_objectID ?? "",
          name: n.name ?? "",
          class: n._class ?? "unknown",
          frame: compactFrame(n.frame),
          primaryFill: firstEnabledFillHex(n.style)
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
    layoutSummary: summarizeLayout(targetNode, targetAbsoluteFrame),
    node:
      detailLevel === "raw"
        ? targetNode
        : prune(
            targetNode,
            depth,
            (targetAbsoluteFrame?.x ?? 0) - (targetNode.frame?.x ?? 0),
            (targetAbsoluteFrame?.y ?? 0) - (targetNode.frame?.y ?? 0),
            targetAbsoluteFrame
          )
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
  maxSampleNodes = 120,
  nodeId?: string,
  detailLevel: "summary" | "raw" = "summary"
): Promise<CodegenContext> {
  const ir = await createDesignIr(filePath, format, maxSampleNodes);
  const layoutHints = inferLayoutHintsFromClasses(ir.structure.classTop);
  const targetNodeContext =
    nodeId && ir.sourceFormat === "sketch"
      ? getNodeContext(filePath, nodeId, detailLevel === "raw" ? 3 : 2, false, detailLevel)
      : undefined;

  const baseConstraints = [
    "Prefer semantic structure over absolute positioning when possible.",
    "Keep typography and color tokens consistent with design tokens.",
    "Use visual preview for final pixel-level verification.",
    "When targetNodeContext is present, use its absoluteFrame, layoutSummary, fills, borders, typography and spacing as the source of truth."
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
      layoutHints,
      targetNodeContext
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
              },
              nodeId: {
                type: "string",
                description:
                  "Optional Sketch node id; when set, class histogram and named samples cover only that node's subtree"
              },
              detailLevel: {
                type: "string",
                enum: ["summary", "raw"],
                description:
                  "summary returns subtree statistics; raw additionally includes rawNode (full Sketch JSON for the subtree root)"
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
              },
              nodeId: {
                type: "string",
                description:
                  "Optional Sketch node id; when set, design.targetNodeContext is populated for codegen (Sketch only)"
              },
              detailLevel: {
                type: "string",
                enum: ["summary", "raw"],
                description:
                  "summary vs raw Sketch node context embedded in design.targetNodeContext (Sketch + nodeId only)"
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
          name: "list_visible_top_level_nodes",
          description:
            "List first-level visible Sketch nodes for choosing what to implement first",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .sketch file"
              },
              pageName: {
                type: "string",
                description: "Optional exact page name; defaults to first page"
              },
              rootNodeId: {
                type: "string",
                description:
                  "Optional root node id; defaults to the single visible page root when available"
              },
              reverseForLayerPanel: {
                type: "boolean",
                description: "Return nodes in Sketch left layer panel order"
              }
            },
            required: ["filePath"]
          }
        },
        {
          name: "prepare_node_selection",
          description:
            "Prepare first-step node selection options and required screenshot confirmation workflow",
          inputSchema: {
            type: "object",
            properties: {
              filePath: {
                type: "string",
                description: "Absolute path to a .sketch file"
              },
              pageName: {
                type: "string",
                description: "Optional exact page name; defaults to first page"
              },
              rootNodeId: {
                type: "string",
                description:
                  "Optional root node id; defaults to the single visible page root when available"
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
              },
              detailLevel: {
                type: "string",
                enum: ["summary", "raw"],
                description: "summary returns agent-friendly normalized context; raw includes original node JSON"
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
      const { filePath, pageName, maxSampleNodes, nodeId, detailLevel } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }

      try {
        await ensureReadableFile(filePath);
        const summary = summarizeNodes(filePath, pageName, maxSampleNodes, nodeId, detailLevel);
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
      const { filePath, format, framework, maxSampleNodes, nodeId, detailLevel } = parsed.data;

      try {
        await ensureReadableFile(filePath);
        const context = await createCodegenContext(
          filePath,
          format,
          framework,
          maxSampleNodes,
          nodeId,
          detailLevel
        );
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

    if (name === "list_visible_top_level_nodes") {
      const parsed = listVisibleTopLevelNodesArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, pageName, rootNodeId, reverseForLayerPanel } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }
      try {
        await ensureReadableFile(filePath);
        const result = listVisibleTopLevelNodes(
          filePath,
          pageName,
          rootNodeId,
          reverseForLayerPanel
        );
        return textResult(JSON.stringify(result, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`list_visible_top_level_nodes failed: ${message}`);
      }
    }

    if (name === "prepare_node_selection") {
      const parsed = prepareNodeSelectionArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, pageName, rootNodeId } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }
      try {
        await ensureReadableFile(filePath);
        const result = prepareNodeSelection(filePath, pageName, rootNodeId);
        return textResult(JSON.stringify(result, null, 2));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return textResult(`prepare_node_selection failed: ${message}`);
      }
    }

    if (name === "get_node_context") {
      const parsed = getNodeContextArgsSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return textResult(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join(", ")}`
        );
      }
      const { filePath, nodeId, depth, includeSiblings, detailLevel } = parsed.data;
      if (!filePath.toLowerCase().endsWith(".sketch")) {
        return textResult("filePath must point to a .sketch file");
      }
      try {
        await ensureReadableFile(filePath);
        const result = getNodeContext(filePath, nodeId, depth, includeSiblings, detailLevel);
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

export { summarizeNodes };

const entryHref =
  typeof process.argv[1] === "string"
    ? pathToFileURL(path.resolve(process.argv[1])).href
    : "";
if (entryHref && import.meta.url === entryHref) {
  main().catch((error) => {
    console.error("[design-mcp-server] fatal:", error);
    process.exit(1);
  });
}
