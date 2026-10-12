// One hips server per workspace folder, started when VS Code opens so the
// index is built (or refreshed) in the background before the first search,
// plus a status bar item that says what hips is doing.
import * as vscode from 'vscode';
import { findHips, requireHips } from './binary';
import { HipsClient, IndexStatus } from './client';

export interface FolderStatus {
  folder: string;
  status: IndexStatus;
}

export class Workspace implements vscode.Disposable {
  private clients = new Map<string, HipsClient>();
  private binary: string | undefined;
  private missing = false;
  private readonly changed = new vscode.EventEmitter<void>();
  /** Any folder's index state or progress changed. */
  readonly onDidChange = this.changed.event;
  private readonly item = vscode.window.createStatusBarItem('hips.status', vscode.StatusBarAlignment.Left, 0);

  constructor(private readonly log: vscode.OutputChannel) {
    this.item.name = 'hips';
    this.item.command = 'hips.search';
  }

  /** Start every folder's server and index in the background, without prompting. */
  startBackground(): void {
    this.binary ??= findHips();
    if (!this.binary) {
      this.missing = true;
      this.render();
      return;
    }
    for (const client of this.ensure() ?? []) void client.prepare();
  }

  /** Clients for every file-scheme folder; prompts to install hips if needed. */
  async clientsWithPrompt(): Promise<HipsClient[] | undefined> {
    if (!this.folders().length) {
      vscode.window.showWarningMessage('hips: open a folder to search it.');
      return undefined;
    }
    this.binary ??= await requireHips();
    if (!this.binary) return undefined;
    this.missing = false;
    const clients = this.ensure();
    // A folder that never started (e.g. hips was installed later) indexes now.
    for (const client of clients ?? []) if (client.status.state === 'stopped') void client.prepare();
    return clients;
  }

  statuses(): FolderStatus[] {
    return [...this.clients.values()].map((c) => ({ folder: c.folder.name, status: c.status }));
  }

  get notInstalled(): boolean {
    return this.missing;
  }

  reset(): void {
    for (const client of this.clients.values()) client.dispose();
    this.clients = new Map();
    this.binary = undefined;
    this.changed.fire();
  }

  private folders(): vscode.WorkspaceFolder[] {
    return vscode.workspace.workspaceFolders?.filter((f) => f.uri.scheme === 'file') ?? [];
  }

  private ensure(): HipsClient[] | undefined {
    if (!this.binary) return undefined;
    const lexical = vscode.workspace.getConfiguration('hips').get<boolean>('lexical', false);
    return this.folders().map((folder) => {
      const key = folder.uri.toString();
      let client = this.clients.get(key);
      if (!client) {
        client = new HipsClient(folder, this.binary!, lexical, this.log);
        client.onDidChangeStatus(() => {
          this.render();
          this.changed.fire();
        });
        this.clients.set(key, client);
      }
      return client;
    });
  }

  private render(): void {
    const item = this.item;
    if (this.missing) {
      item.text = '$(warning) hips';
      item.tooltip = 'hips is not installed. Click to set it up.';
      item.show();
      return;
    }
    const statuses = this.statuses();
    if (!statuses.length) {
      item.hide();
      return;
    }
    const multi = statuses.length > 1;
    const busy = statuses.find((s) => s.status.state === 'indexing' || s.status.state === 'starting');
    const failed = statuses.find((s) => s.status.state === 'error');
    const lines = statuses.map(({ folder, status }) => `${folder}: ${describe(status)}`);
    if (busy) {
      const pct = busy.status.percent !== undefined ? ` ${busy.status.percent}%` : '';
      item.text = `$(sync~spin) hips: indexing${multi ? ' ' + busy.folder : ''}${pct}`;
    } else if (failed) {
      item.text = '$(warning) hips';
    } else {
      item.text = '$(search) hips';
    }
    item.tooltip = new vscode.MarkdownString(lines.join('\n\n') + '\n\nClick to search.');
    item.show();
  }

  dispose(): void {
    this.reset();
    this.item.dispose();
    this.changed.dispose();
  }
}

export function describe(status: IndexStatus): string {
  switch (status.state) {
    case 'stopped':
      return 'not started';
    case 'starting':
      return 'starting';
    case 'indexing':
      return `indexing${status.percent !== undefined ? ` (${status.percent}%)` : ''}${status.message ? ': ' + status.message : ''}${status.eta ? `, ${status.eta}` : ''}`;
    case 'ready':
      return status.summary ? `ready, ${status.summary}` : 'ready';
    case 'error':
      return `error: ${status.message ?? 'unknown'}`;
  }
}
