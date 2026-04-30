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

- exporting the archive preview image under `previews/` to local `outputDir`
- `nodeId` argument is accepted for API stability, but currently uses document preview fallback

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

Node-id workflow (for very large Sketch files):

1. Call `list_pages_and_nodes` with optional `pageName`/`query` to find target ids.
2. Call `get_node_context` with `nodeId` to fetch local subtree context only.
3. Call `render_node_preview` for visual confirmation.
4. Use `export_codegen_context` or your own prompt with this narrowed context.

## Run locally

```bash
npm install
npm run check
npm run dev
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

If you want to run TypeScript source directly during development:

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

