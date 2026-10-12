# hips code search for VS Code

Search your workspace by describing what the code does ("where do we validate
auth tokens") or by an identifier, with results as you type. Ranking is
[hips](https://github.com/jasonthird/high-performance-search-engine)' hybrid
BM25 + CodeRankEmbed retrieval, running locally.

![Searching the hips repository as you type](docs/demo.gif)

- **Search view** (activity bar, or **Cmd+Shift+Alt+F** / **Ctrl+Shift+Alt+F**):
  live results grouped by file with highlighted snippet lines, like the native
  Search panel. Arrow keys move through hits and preview them; Enter opens.
  The `…` toggle adds a *files to include* glob. With a selection, the shortcut
  searches for it. F4 and Shift+F4 step through hits with a preview.
- **Go to Code…**: a Quick Pick for jumping straight to a hit.
- **Copilot / agent mode**: the extension registers hips as an MCP server, one
  per workspace folder, so Copilot can call `search_code`, `index_status` and
  `reindex`. Enable it under *MCP servers* in the chat tool picker.
- **Rebuild Index** and **Show Log** commands. The index follows file changes
  on its own, so rebuilding is rarely needed.

## Install

Download the `.vsix` for your platform from
[Releases](https://github.com/jasonthird/hips-vscode/releases) and install it:

```sh
code --install-extension hips-search-darwin-arm64-0.1.0.vsix
```

Platform packages bundle the `hips` binary and its tree-sitter grammars:
macOS arm64/x64, Windows x64, Linux x64 (built on Arch Linux; other
distributions should use the universal package with a locally built hips).
The universal package uses a `hips` you install yourself:

```sh
cargo install --locked --git https://github.com/jasonthird/high-performance-search-engine --features semantic
```

If no binary is found, the extension offers to run that for you.

The first hybrid search downloads the 274 MB CodeRankEmbed model once, and the
first search in a folder builds its index (seconds to a minute). After that,
searches take milliseconds. Requires VS Code 1.101 or newer.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `hips.path` | empty | Binary to use. Empty: bundled, then `PATH`, `~/.cargo/bin`, … |
| `hips.topK` | 30 | Results per search (max 50). |
| `hips.mode` | `auto` | `hybrid`, `lexical` or `semantic`; `auto` is hybrid when available. |
| `hips.lexical` | false | Lexical-only servers: no model download, no semantic matching. |
| `hips.debounceMs` | 80 | Delay after typing before searching. |

## How it works

For each workspace folder the extension runs one `hips mcp --root <folder>`
with the encoder preloaded, and asks its `search_code` tool for structured hits.
Searches run one at a time per view: while you type, intermediate queries are
coalesced and stale replies dropped, so results always match the latest
keystroke. Copilot's MCP servers are separate processes that VS Code starts on
demand.

The Quick Pick has one limitation: VS Code's stable API cannot stop it from
re-sorting items whose label matches the typed text, so for an exact identifier
the hit with that name may jump to the top. The Search view always shows hips'
order.

## Development

```sh
npm install
npm run compile
node scripts/fetch-hips.js aarch64-apple-darwin   # bundle a released hips in bin/ (optional)
node test/run.js       # integration test in VS Code, throwaway profile, fixture workspace
npm run package        # universal .vsix
```

`test/run.js` finds hips from `HIPS_TEST_BINARY`, `bin/`, or `PATH`, and
downloads VS Code unless `VSCODE_EXECUTABLE` points at an installed one.
`package.json` → `hips.release` pins the hips release that platform packages
bundle; the `Package` workflow builds them and publishes on `v*` tags.
