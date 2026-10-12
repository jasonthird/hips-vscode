import * as vscode from 'vscode';
import { initBinary, requireHips } from './binary';
import { HipsClient } from './client';
import { registerMcpProvider } from './copilot';
import { Located } from './results';
import { searchAll, showQuickSearch } from './search';
import { SearchViewProvider } from './view';

let clients = new Map<string, HipsClient>();
let binary: string | undefined;
let log: vscode.OutputChannel;

/** Returned from activate: lets other extensions (and the tests) search without the UI. */
export interface HipsApi {
  search(query: string, pathGlob?: string): Promise<Located[]>;
}

export function activate(context: vscode.ExtensionContext): HipsApi {
  initBinary(context);
  log = vscode.window.createOutputChannel('hips');
  const view = new SearchViewProvider(context, workspaceClients);
  const selection = () => {
    const editor = vscode.window.activeTextEditor;
    return editor?.document.getText(editor.selection).trim().slice(0, 500) || undefined;
  };

  context.subscriptions.push(
    log,
    vscode.window.registerWebviewViewProvider(SearchViewProvider.id, view, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    // Like the native Find in Files: focus the view, seeded with the selection,
    // or with a query passed by a keybinding or another extension.
    vscode.commands.registerCommand('hips.search', (query?: unknown) =>
      typeof query === 'string' ? view.focus(query, false) : view.focus(selection())),
    vscode.commands.registerCommand('hips.nextResult', () => view.step(1)),
    vscode.commands.registerCommand('hips.previousResult', () => view.step(-1)),
    vscode.commands.registerCommand('hips.searchSelection', () => view.focus(selection())),
    vscode.commands.registerCommand('hips.quickSearch', async () => {
      const ready = await workspaceClients();
      if (ready) showQuickSearch(ready, selection() ?? '');
    }),
    vscode.commands.registerCommand('hips.reindex', async () => {
      const ready = await workspaceClients();
      if (!ready) return;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'hips: rebuilding index' },
        async () => {
          for (const client of ready) {
            try {
              log.appendLine(`[${client.folder.name}] ${await client.reindex()}`);
            } catch (err) {
              vscode.window.showErrorMessage(`hips (${client.folder.name}): ${(err as Error).message}`);
            }
          }
        },
      );
    }),
    vscode.commands.registerCommand('hips.showLog', () => log.show()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => resetClients()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('hips.path') || e.affectsConfiguration('hips.lexical')) {
        binary = undefined;
        resetClients();
      }
    }),
    { dispose: resetClients },
  );
  registerMcpProvider(context);

  return {
    async search(query: string, pathGlob?: string) {
      const ready = await workspaceClients();
      if (!ready) throw new Error('hips is not available');
      const { items, errors } = await searchAll(ready, query, pathGlob);
      if (errors.length) throw new Error(errors.join('; '));
      return items;
    },
  };
}

/** One server per workspace folder, started on first use. */
async function workspaceClients(): Promise<HipsClient[] | undefined> {
  const folders = vscode.workspace.workspaceFolders?.filter((f) => f.uri.scheme === 'file') ?? [];
  if (!folders.length) {
    vscode.window.showWarningMessage('hips: open a folder to search it.');
    return undefined;
  }
  binary ??= await requireHips();
  if (!binary) return undefined;
  const lexical = vscode.workspace.getConfiguration('hips').get<boolean>('lexical', false);
  return folders.map((folder) => {
    const key = folder.uri.toString();
    let client = clients.get(key);
    if (!client) {
      client = new HipsClient(folder, binary!, lexical, log);
      clients.set(key, client);
    }
    return client;
  });
}

function resetClients(): void {
  for (const client of clients.values()) client.dispose();
  clients = new Map();
}

export function deactivate(): void {
  resetClients();
}
