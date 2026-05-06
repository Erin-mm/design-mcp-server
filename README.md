# design-mcp-server

Local-first MCP scaffold for turning Sketch/PSD design files into LLM-friendly context.

## Step 1 status

This repository now includes a runnable MCP server with two tools:

- `health_check`
- `parse_sketch` (real parser for `.sketch` ZIP/JSON structure, returns summary JSON)
- `get_nodes_summary` (token-optimized node statistics with optional page filter)
- `render_node_preview` (exports preview image from `.sketch` to local disk)
- `parse_psd` (parses `.psd` and returns layer-oriented summary)
- `get_design_ir` (normalizes `.sketch` / `.psd` into a shared IR v1)
- `export_codegen_context` (exports LLM-ready context for React/Vue/HTML generation)
- `list_pages_and_nodes` (lightweight catalog to find target node ids)
- `list_visible_top_level_nodes` (first-step list of visible first-level nodes for user selection)
- `prepare_node_selection` (recommended first-step workflow helper with selection options)
- `get_node_context` (fetch subtree + parent/sibling context by node id)

`parse_sketch` currently returns:

- file metadata (`fileName`, Sketch format versions)
- page summaries (page id/name, direct and descendant layer counts)
- style counts (layer/text styles)
- whether the file contains `images/` assets

`get_nodes_summary` currently returns:

- page scope (`pageFilter`, `includedPages`)
- `totalNodes`
- top node class histogram (`classTop`)
- sampled named nodes (`sampleNodes`) with configurable cap

`render_node_preview` currently supports:

- node-level preview export via `sketchtool export layers --item=<nodeId>` when Sketch CLI is available
- fallback export from the archive preview image under `previews/`
- optional `SKETCHTOOL_PATH` env var if Sketch is not installed at `/Applications/Sketch.app/Contents/MacOS/sketchtool`

`parse_psd` currently returns:

- base canvas size (`width`, `height`)
- total node count
- top layer class histogram
- sampled named layers

`get_design_ir` currently returns:

- shared envelope (`irVersion`, `sourceFormat`, `canvas`, `tokens`, `structure`)
- compatible structure summaries for both Sketch and PSD
- notes that explain current limitations and next enhancement points
- token extras:
  - `tokens.colorTokens` (top colors and counts)
  - `tokens.fontTokens` (top fonts and counts)

`export_codegen_context` currently returns:

- normalized design payload for direct code generation prompts
- framework-specific implementation hints (`react` / `vue` / `html`)
- layout hints (primary direction + confidence + reasoning)
- recommended tool sequence for high-fidelity generation loop
- optional `targetNodeContext` when `nodeId` is provided, including normalized frame/style/layout data for the selected Sketch node

`get_node_context` now returns agent-oriented normalized fields in `summary` mode:

- `absoluteFrame` and `relativeFrame` for each returned node
- color values as Sketch channel values plus `hex` and CSS `rgba`
- basic text content and typography when available
- a direct `css` helper object for common implementation values such as `backgroundColor`, `color`, `fontSize`, `lineHeight`, `fontWeight`, and `borderRadius`
- corner radius / rotation / resizing metadata when available
- `layoutSummary` for direct visible children, including inferred row/column direction, gaps, child frames, and primary fills

Use `detailLevel: "raw"` only when you need to inspect original Sketch JSON. Prefer the default `summary` mode for implementation work.

Recommended Sketch-to-code workflow:

1. Call `prepare_node_selection` with the `.sketch` file path.
2. Present `selectionOptions` to the user and ask which first-level visible node to implement.
3. Call `render_node_preview` with the chosen `nodeId`.
4. Show the exported screenshot to the user and ask for confirmation.
5. Only after the screenshot is confirmed, call `get_node_context` with the same `nodeId`.
6. Call `export_codegen_context` with the same `nodeId` so the agent receives localized `targetNodeContext` instead of only full-file statistics.
7. Use the node preview plus `layoutSummary`, normalized colors, frames, borders and typography as the implementation source of truth.

Do not call `get_node_context` before screenshot confirmation. This avoids spending tokens on the wrong subtree.

Use `list_pages_and_nodes` only when you need fuzzy search by name/id/path.

`prepare_node_selection` behavior:

- Defaults to the first page.
- If the page has exactly one visible root container, it lists that root container's first-level visible children.
- Returns nodes in the same order as Sketch's left layer panel.
- Filters out hidden nodes (`isVisible === false`).
- Includes the next tool call templates for screenshot confirmation and context extraction.

Large-file behavior:

- `.sketch` parsing is cached in memory by `filePath + mtime + size`.
- `list_pages_and_nodes` returns `totalScanned`, `totalMatched`, `returned`, and `hasMore`.
- `get_node_context` compacts style payloads and caps children per node to keep token usage bounded.
- `get_node_context` and `export_codegen_context` support `detailLevel`; keep it as `summary` unless raw Sketch JSON is required.

## Run locally

```bash
npm install
npm run check
npm run build
npm start
```

## Cursor MCP config example

Add to your MCP config:

```json
{
  "mcpServers": {
    "design-local": {
      "command": "node",
      "args": ["/Users/erin/work/design-mcp-server/dist/index.js"]
    }
  }
}
```

Avoid using `npx tsx` in Cursor MCP config if your npm optional dependencies are unreliable. Prefer the built `dist/index.js` config above.

If you still want to run TypeScript source directly during development:

```json
{
  "mcpServers": {
    "design-local-dev": {
      "command": "npx",
      "args": ["tsx", "/Users/erin/work/design-mcp-server/src/index.ts"]
    }
  }
}
```

