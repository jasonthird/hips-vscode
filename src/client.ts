// A long-lived `hips mcp` process for one workspace folder.
//
// The server keeps the index open, watches the folder, and (with
// HIPS_PRELOAD=1) loads the encoder at startup, so searches after the first
// cost milliseconds. It answers one JSON-RPC request per stdin line, in
// order, and streams `notifications/progress` while a call builds the index.
//
// `prepare()` builds or refreshes the index in the background when the
// folder opens. Searches wait for it instead of queueing behind the build
// in the server, so typing during indexing never piles up requests.
import { ChildProcess, spawn } from 'child_process';
import * as readline from 'readline';
import * as vscode from 'vscode';
import { hipsEnv } from './binary';

export interface Hit {
  path: string;
  start_line: number;
  end_line: number;
  name: string | null;
  score: number;
  snippet: string | null;
}

export interface SearchResult {
  root: string;
  mode: string;
  hits: Hit[];
}

export interface SearchOptions {
  topK: number;
  mode?: string;
  pathGlob?: string;
}

/** `indexing` covers the first build and any rebuild a call triggers. */
export type IndexState = 'stopped' | 'starting' | 'indexing' | 'ready' | 'error';

export interface IndexStatus {
  state: IndexState;
  /** 0-100 while indexing, when the server reports it. */
  percent?: number;
  /** What the server is doing right now, or the last error. */
  message?: string;
  /** e.g. "2,585 chunks from 234 files, hybrid". */
  summary?: string;
  /** Estimated time left while embedding, e.g. "about 3 min left". */
  eta?: string;
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

const PROTOCOL_VERSION = '2025-06-18';

export class HipsClient implements vscode.Disposable {
  private proc: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private preparing: Promise<void> | undefined;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private disposed = false;
  private readonly changed = new vscode.EventEmitter<IndexStatus>();
  /** Fires on every state or progress change. */
  readonly onDidChangeStatus = this.changed.event;
  status: IndexStatus = { state: 'stopped' };
  /** First embedding sample of the current build, for the time estimate. */
  private rate: { at: number; done: number; total: number } | undefined;

  constructor(
    readonly folder: vscode.WorkspaceFolder,
    private readonly binary: string,
    private readonly lexical: boolean,
    private readonly log: vscode.OutputChannel,
  ) {}

  /** Build or refresh the index now (idempotent while one is running). */
  prepare(): Promise<void> {
    this.preparing ??= this.runPrepare().finally(() => (this.preparing = undefined));
    return this.preparing;
  }

  private async runPrepare(): Promise<void> {
    this.setStatus({ state: 'starting', message: 'Starting hips' });
    try {
      await this.start();
      this.setStatus({ state: 'indexing', message: 'Checking the index', percent: 0 });
      const result = await this.tool('index_status', { refresh: true });
      const text: string = result.content?.[0]?.text ?? '';
      if (result.isError) throw new Error(text || 'hips could not build the index');
      this.setStatus({ state: 'ready', summary: summarize(text) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.appendLine(`[${this.folder.name}] indexing failed: ${message}`);
      this.setStatus({ state: 'error', message });
    }
  }

  async search(query: string, opts: SearchOptions): Promise<SearchResult> {
    // Wait for the startup build rather than queue behind it in the server.
    if (this.preparing) await this.preparing;
    const args: Record<string, unknown> = { query, top_k: opts.topK, include_snippet: true, structured: true };
    if (opts.mode && opts.mode !== 'auto') args.mode = opts.mode;
    if (opts.pathGlob) args.path_glob = opts.pathGlob;
    // A search after edits may rebuild first; its progress shows like any build.
    const result = await this.tool('search_code', args);
    if (result.isError) {
      throw new Error(result.content?.[0]?.text ?? 'hips search failed');
    }
    const structured = result.structuredContent;
    if (!structured || !Array.isArray(structured.hits)) {
      throw new Error('This hips binary predates structured results; update hips (cargo install …).');
    }
    if (this.status.state !== 'ready') this.setStatus({ ...this.status, state: 'ready', percent: undefined, message: undefined });
    return structured as SearchResult;
  }

  async reindex(): Promise<string> {
    this.setStatus({ state: 'indexing', message: 'Rebuilding the index', percent: 0, summary: this.status.summary });
    try {
      const result = await this.tool('reindex', {});
      const text = result.content?.[0]?.text ?? '';
      if (result.isError) throw new Error(text || 'hips reindex failed');
      this.setStatus({ state: 'ready', summary: this.status.summary });
      return text;
    } catch (err) {
      this.setStatus({ state: 'error', message: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  /** Call a tool with a progress token, so a build it triggers is reported. */
  private async tool(name: string, args: Record<string, unknown>): Promise<any> {
    await this.start();
    return this.request('tools/call', { name, arguments: args, _meta: { progressToken: `hips-${this.nextId}` } });
  }

  /** Time left from the embedding rate so far; undefined until it is meaningful. */
  private estimate(text: string): string | undefined {
    const m = /Embedding chunks: (\d+) \/ (\d+)/.exec(text);
    if (!m) return undefined;
    const done = Number(m[1]);
    const total = Number(m[2]);
    const now = Date.now();
    if (!this.rate || this.rate.total !== total || done < this.rate.done) {
      this.rate = { at: now, done, total };
      return undefined;
    }
    const seconds = (now - this.rate.at) / 1000;
    if (seconds < 3 || done <= this.rate.done) return undefined;
    const left = ((total - done) * seconds) / (done - this.rate.done);
    if (left < 60) return 'less than a minute left';
    const minutes = Math.round(left / 60);
    return `about ${minutes} min left`;
  }

  private setStatus(status: IndexStatus): void {
    if (status.state !== 'indexing') this.rate = undefined;
    this.status = status;
    this.changed.fire(status);
  }

  private start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('hips client disposed'));
    if (this.ready) return this.ready;
    const root = this.folder.uri.fsPath;
    const args = ['mcp', '--root', root];
    if (this.lexical) args.push('--lexical');
    this.log.appendLine(`[${this.folder.name}] starting ${this.binary} ${args.join(' ')}`);
    const proc = spawn(this.binary, args, {
      cwd: root,
      env: { ...process.env, ...hipsEnv(this.binary), HIPS_PRELOAD: this.lexical ? '0' : '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    readline.createInterface({ input: proc.stdout! }).on('line', (line) => this.onLine(line));
    readline.createInterface({ input: proc.stderr! }).on('line', (line) =>
      this.log.appendLine(`[${this.folder.name}] ${line}`),
    );
    proc.on('error', (err) => this.onExit(`failed to start: ${err.message}`));
    proc.on('exit', (code, signal) => this.onExit(`exited (${signal ?? code})`));
    this.ready = this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'hips-vscode', version: '0.1.0' },
    }).then(() => this.notify('notifications/initialized'));
    // A failed start must not stick: the next call tries again.
    this.ready.catch(() => (this.ready = undefined));
    return this.ready;
  }

  private request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string): void {
    this.write({ jsonrpc: '2.0', method });
  }

  private write(message: unknown): void {
    this.proc?.stdin?.write(JSON.stringify(message) + '\n');
  }

  private onLine(line: string): void {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      this.log.appendLine(`[${this.folder.name}] non-protocol output: ${line}`);
      return;
    }
    if (message.method === 'notifications/progress') {
      const { progress, total, message: text } = message.params ?? {};
      const percent = total ? Math.min(100, Math.round((progress / total) * 100)) : undefined;
      this.setStatus({
        state: 'indexing',
        percent,
        message: typeof text === 'string' ? withSeparators(text) : undefined,
        eta: typeof text === 'string' ? this.estimate(text) : undefined,
        summary: this.status.summary,
      });
      return;
    }
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message ?? 'hips error'));
    else waiter.resolve(message.result);
  }

  private onExit(reason: string): void {
    if (!this.proc) return;
    this.log.appendLine(`[${this.folder.name}] hips ${reason}`);
    this.proc = undefined;
    this.ready = undefined;
    const error = new Error(`hips ${reason}; see "hips: Show Log"`);
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    if (!this.disposed) this.setStatus({ state: 'error', message: error.message });
  }

  dispose(): void {
    this.disposed = true;
    const proc = this.proc;
    this.proc = undefined;
    // Closing stdin is the server's normal shutdown; kill only a straggler.
    proc?.stdin?.end();
    if (proc) setTimeout(() => proc.exitCode === null && proc.kill(), 2000).unref();
    for (const waiter of this.pending.values()) waiter.reject(new Error('hips client disposed'));
    this.pending.clear();
    this.changed.dispose();
  }
}

/** "Embedding chunks: 1024 / 7440" → "Embedding chunks: 1,024 / 7,440". */
function withSeparators(text: string): string {
  return text.replace(/\d{4,}/g, (n) => Number(n).toLocaleString('en-US'));
}

/** "chunks: 2585 from 234 files" + retrieval line → "2,585 chunks from 234 files, hybrid". */
function summarize(status: string): string | undefined {
  const chunks = /chunks: (\d+) from (\d+) files/.exec(status);
  if (!chunks) return undefined;
  const mode = /retrieval: (hybrid|lexical)/.exec(status)?.[1];
  const n = (s: string) => Number(s).toLocaleString('en-US');
  return `${n(chunks[1])} chunks from ${n(chunks[2])} files${mode ? `, ${mode}` : ''}`;
}
