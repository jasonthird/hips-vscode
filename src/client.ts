// A long-lived `hips mcp` process for one workspace folder.
//
// The server keeps the index open, watches the folder, and (with
// HIPS_PRELOAD=1) loads the encoder at startup, so searches after the first
// cost milliseconds. It answers one JSON-RPC request per stdin line, in
// order; callers that issue searches while typing should coalesce them
// (see SearchSession in search.ts) rather than queue every keystroke.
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

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

const PROTOCOL_VERSION = '2025-06-18';

export class HipsClient implements vscode.Disposable {
  private proc: ChildProcess | undefined;
  private ready: Promise<void> | undefined;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private disposed = false;

  constructor(
    readonly folder: vscode.WorkspaceFolder,
    private readonly binary: string,
    private readonly lexical: boolean,
    private readonly log: vscode.OutputChannel,
  ) {}

  async search(query: string, opts: SearchOptions): Promise<SearchResult> {
    const args: Record<string, unknown> = { query, top_k: opts.topK, include_snippet: true, structured: true };
    if (opts.mode && opts.mode !== 'auto') args.mode = opts.mode;
    if (opts.pathGlob) args.path_glob = opts.pathGlob;
    const result = await this.call('tools/call', { name: 'search_code', arguments: args });
    if (result.isError) {
      throw new Error(result.content?.[0]?.text ?? 'hips search failed');
    }
    const structured = result.structuredContent;
    if (!structured || !Array.isArray(structured.hits)) {
      throw new Error('This hips binary predates structured results; update hips (cargo install …).');
    }
    return structured as SearchResult;
  }

  async reindex(): Promise<string> {
    const result = await this.call('tools/call', { name: 'reindex', arguments: {} });
    const text = result.content?.[0]?.text ?? '';
    if (result.isError) throw new Error(text || 'hips reindex failed');
    return text;
  }

  private async call(method: string, params: unknown): Promise<any> {
    await this.start();
    return this.request(method, params);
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
  }
}
