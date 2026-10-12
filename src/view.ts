// The sidebar Search view: a native-looking search panel backed by hips.
//
// The webview sends one numbered request per (debounced) keystroke. Searches
// run one at a time per view and always finish on the latest request; replies
// carry their sequence number so the webview drops anything stale. While a
// folder indexes, the view shows its progress; when indexing finishes, the
// latest query runs again so its results reflect the finished index.
import * as vscode from 'vscode';
import { HipsClient } from './client';
import { Located } from './results';
import { searchAll } from './search';
import { describe, Workspace } from './workspace';

type ClientSource = () => Promise<HipsClient[] | undefined>;

interface SearchRequest {
  seq: number;
  query: string;
  include: string;
}

export class SearchViewProvider implements vscode.WebviewViewProvider {
  static readonly id = 'hips.searchView';
  private view: vscode.WebviewView | undefined;
  private running = false;
  private next: SearchRequest | undefined;
  private pendingQuery: string | undefined;
  private latest: SearchRequest | undefined;
  private wasIndexing = false;
  /** What the webview last rendered (exposed for tests). */
  rendered: { seq: number; query: string; total: number } | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly clients: ClientSource,
    private readonly workspace: Workspace,
  ) {
    workspace.onDidChange(() => this.onIndexChange());
  }

  private onIndexChange(): void {
    const statuses = this.workspace.statuses();
    const indexing = statuses.some((s) => s.status.state === 'indexing' || s.status.state === 'starting');
    this.postIndex();
    // Finished: rerun the latest query against the finished index.
    if (this.wasIndexing && !indexing && this.latest?.query.trim()) this.enqueue(this.latest);
    this.wasIndexing = indexing;
  }

  private postIndex(): void {
    const statuses = this.workspace.statuses();
    this.post({
      type: 'index',
      notInstalled: this.workspace.notInstalled,
      folders: statuses.map(({ folder, status }) => ({
        folder,
        state: status.state,
        percent: status.percent,
        eta: status.eta,
        message: status.message,
        text: describe(status),
      })),
    });
  }

  /**
   * Focus the view's input, optionally replacing the query. A selection is
   * selected in the input (like Find in Files); a query passed by a caller
   * leaves the cursor at its end.
   */
  async focus(query?: string, selectAll = true): Promise<void> {
    this.pendingQuery = query;
    await vscode.commands.executeCommand(`${SearchViewProvider.id}.focus`);
    if (this.view) {
      this.view.show(false);
      this.post({ type: 'focus', query, selectAll });
      this.pendingQuery = undefined;
    }
  }

  /** Step to the next or previous hit and preview it (F4 / Shift+F4). */
  step(delta: 1 | -1): void {
    this.post({ type: 'step', delta });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.onDidDispose(() => (this.view = undefined));
    view.webview.onDidReceiveMessage((message) => {
      switch (message.type) {
        case 'ready':
          this.post({ type: 'config', debounceMs: this.config().get<number>('debounceMs', 80) });
          this.post({ type: 'focus', query: this.pendingQuery });
          this.pendingQuery = undefined;
          this.postIndex();
          break;
        case 'rendered':
          this.rendered = { seq: message.seq, query: message.query, total: message.total };
          break;
        case 'search':
          this.enqueue(message as SearchRequest);
          break;
        case 'hasResults':
          void vscode.commands.executeCommand('setContext', 'hips.hasResults', message.value);
          break;
        case 'open':
          void this.open(message.uri, message.start, message.end, message.preview);
          break;
      }
    });
  }

  private enqueue(request: SearchRequest): void {
    this.latest = request;
    this.next = request;
    if (!this.running) void this.drain();
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.next) {
        const request = this.next;
        this.next = undefined;
        await this.run(request);
      }
    } finally {
      this.running = false;
    }
  }

  private async run({ seq, query, include }: SearchRequest): Promise<void> {
    if (!query.trim()) {
      this.post({ type: 'results', seq, query, files: [], total: 0 });
      return;
    }
    const clients = await this.clients();
    if (!clients) {
      this.post({ type: 'error', seq, message: 'hips is not installed. Run "hips: Search Code" to set it up.' });
      return;
    }
    // Searches wait for a folder still indexing; the view shows its progress.
    const started = Date.now();
    try {
      const { items, errors } = await searchAll(clients, query.trim(), include.trim() || undefined);
      this.post({
        type: 'results',
        seq,
        query,
        ms: Date.now() - started,
        total: items.length,
        files: group(items, clients.length > 1),
        errors,
      });
    } catch (err) {
      this.post({ type: 'error', seq, message: err instanceof Error ? err.message : String(err) });
    }
  }

  private async open(uri: string, start: number, end: number, preview: boolean): Promise<void> {
    const selection = new vscode.Range(start - 1, 0, Math.max(end - 1, start - 1), 0);
    const editor = await vscode.window.showTextDocument(vscode.Uri.parse(uri), {
      selection: new vscode.Range(selection.start, selection.start),
      preview,
      preserveFocus: preview,
    });
    editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    flash(editor, selection);
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  private config() {
    return vscode.workspace.getConfiguration('hips');
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const asset = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${asset('codicon.css')}" rel="stylesheet">
<link href="${asset('search.css')}" rel="stylesheet">
</head>
<body>
<div class="inputs">
  <div class="field">
    <input id="query" type="text" placeholder="Search by meaning or identifier" spellcheck="false" aria-label="Search">
  </div>
  <div class="toggle-row">
    <button id="toggle-include" class="icon-button" title="Toggle Search Details" aria-label="Toggle search details"><i class="codicon codicon-ellipsis"></i></button>
  </div>
  <div id="details" class="field hidden">
    <label for="include">files to include</label>
    <input id="include" type="text" placeholder="e.g. src/**/*.rs" spellcheck="false">
  </div>
</div>
<div id="index" class="index hidden" role="status" aria-live="polite">
  <div class="index-text"></div>
  <div class="bar"><div class="fill"></div></div>
</div>
<div id="status" class="status" role="status"></div>
<div id="results" class="results" role="tree" tabindex="0"></div>
<script nonce="${nonce}" src="${asset('search.js')}"></script>
</body>
</html>`;
  }
}

export interface FileGroup {
  uri: string;
  path: string;
  folder?: string;
  hits: { start: number; end: number; name: string | null; snippet: string | null }[];
}

/** Group by file, files ordered by their best hit, hits within a file by line. */
function group(items: Located[], multiRoot: boolean): FileGroup[] {
  const files = new Map<string, FileGroup>();
  for (const item of items) {
    const key = item.uri.toString();
    let file = files.get(key);
    if (!file) {
      file = { uri: key, path: item.hit.path, folder: multiRoot ? item.folder : undefined, hits: [] };
      files.set(key, file);
    }
    file.hits.push({ start: item.hit.start_line, end: item.hit.end_line, name: item.hit.name, snippet: item.hit.snippet });
  }
  for (const file of files.values()) file.hits.sort((a, b) => a.start - b.start);
  return [...files.values()];
}

const highlight = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
  isWholeLine: true,
});

/** Briefly highlight the opened range, like the native search's match highlight. */
function flash(editor: vscode.TextEditor, range: vscode.Range): void {
  editor.setDecorations(highlight, [range]);
  setTimeout(() => editor.setDecorations(highlight, []), 1500);
}
