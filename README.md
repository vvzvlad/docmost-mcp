# Docmost MCP Server

A Model Context Protocol (MCP) server for [Docmost](https://docmost.com/), enabling AI agents to search, create, modify, and organize documentation pages and spaces.

## Features

### Core Management

- **`create_page`**: Smart creation tool. Creates content (via import) AND handles hierarchy (nesting under a parent) in one go.
- **`delete_page`**: Delete a single page.
- **`move_page`**: Organize pages hierarchically by moving them to a new parent or root.

### Exploration & Retrieval

- **`search`**: Full-text search across spaces with optional space filtering (`query`, `spaceId`).
- **`get_workspace`**: Get information about the current Docmost workspace.
- **`list_spaces`**: View all spaces within the current workspace.
- **`list_pages`**: List pages within a space (ordered by `updatedAt` descending).
- **`get_page`**: Retrieve full content and metadata of a specific page as Markdown.
- **`get_page_json`**: Retrieve the page's ProseMirror/TipTap JSON, including per-node `attrs.id` values used by the node-editing tools.

### Editing

- **`edit_page_text`**: Apply targeted text replacements to a page.
- **`patch_node`**: Replace a single block node, addressed by its `attrs.id` (from `get_page_json`).
- **`insert_node`**: Insert a new block node relative to an existing node addressed by `attrs.id`.
- **`delete_node`**: Delete a single block node addressed by its `attrs.id`.
- **`update_page_json`**: Replace a page's entire content with new ProseMirror/TipTap JSON (bulk edits, or when nodes lack ids). `content` is optional — omit it to update only the title.
- **`copy_page_content`**: Replace a target page's content with a copy of another page's content, entirely server-side (the document never passes through the model). The target keeps its own title and slug.
- **`rename_page`**: Change a page's title only, without touching or resending its content.
- **`insert_image` / `replace_image`**: Insert a new image or replace an existing one.

### Comments

- **`create_comment`**: Add a page comment, optionally anchored inline to a span of text.
- **`list_comments`**: List comments on a page.
- **`update_comment`**: Edit an existing comment.
- **`delete_comment`**: Delete a comment.
- **`check_new_comments`**: Check for new comments since a previous read.

### Choosing an editing tool

The same guidance is also delivered at runtime via the MCP server `instructions` field.

- **Text fixes** (wording, typos): `edit_page_text`.
- **One block** (single node): `patch_node` / `insert_node` / `delete_node`, addressing the node by its `attrs.id` from `get_page_json`.
- **Images**: `insert_image` / `replace_image`.
- **A new page**: `create_page`.
- **Bulk changes, or nodes without ids**: `update_page_json`.
- **Copy/replace a whole page's content from another page** (server-side, no document through the model): `copy_page_content`.
- **Rename a page** (title only): `rename_page`.
- **Reads**: `get_page` (Markdown) / `get_page_json` (ProseMirror JSON with node ids).
- **Comments**: `create_comment` (with optional inline anchoring) / `list_comments` / `update_comment` / `delete_comment` / `check_new_comments`.

### Technical Details

- **Automatic Markdown Conversion**: Page content is automatically converted from Docmost's internal ProseMirror/TipTap JSON format to clean Markdown for easy agent consumption. Supports all Docmost extensions including callouts, task lists, math blocks, embeds, and more.
- **Smart Import API**: Uses Docmost's import API to ensure clean Markdown-to-ProseMirror conversion when creating pages.
- **Real-time Collaboration Writes**: Content edits are applied through Docmost's real-time collaboration (WebSocket), serialized per page.
- **Pagination Support**: Automatically handles pagination for large datasets (spaces, pages).
- **Filtered Responses**: API responses are filtered to include only relevant information, optimizing data transfer for agents.

## Installation

```bash
npm install
npm run build
```

## Configuration

This server requires the following environment variables to be set:

- `DOCMOST_API_URL`: The full URL to your Docmost API (e.g., `https://docs.example.com/api`).
- `DOCMOST_EMAIL`: The email address for authentication.
- `DOCMOST_PASSWORD`: The password for authentication.

## usage with Claude Desktop / generic MCP Client

Add the following to your MCP configuration (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "docmost-local": {
      "command": "node",
      "args": ["./build/index.js"],
      "env": {
        "DOCMOST_API_URL": "http://localhost:3000/api",
        "DOCMOST_EMAIL": "test@docmost.com",
        "DOCMOST_PASSWORD": "test"
      }
    }
  }
}
```

## Development

```bash
# Watch mode
npm run watch

# Build
npm run build
```

## License

MIT
