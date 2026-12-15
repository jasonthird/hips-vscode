import * as vscode from 'vscode';
import { initBinary, setInstaller } from './binary';
import { registerMcpProvider } from './copilot';
import { Located } from './results';
import { searchAll, showQuickSearch } from './search';
import { Updater } from './updater';
import { SearchViewProvider } from './view';
import { FolderStatus, Workspace } from './workspace';

/** Returned from activate: lets other extensions (and the tests) search without the UI. */
export interface HipsApi {
  search(query: string, pathGlob?: string): Promise<Located[]>;
  /** Index state of every workspace folder. */
  status(): FolderStatus[];
  /** What the Search view last rendered (for tests). */
  viewState(): { seq: number; query: string; total: number } | undefined;
}

export function activate(context: vscode.ExtensionContext): HipsApi {
  initBinary(context);
  const log = vscode.window.createOutputChannel('hips');
  const workspace = new Workspace(log);
  const updater = new Updater(context, log);
  setInstaller(async () => {
    const result = await updater.install();
    return result.kind === 'updated' ? result.binary : undefined;
  });
  const clients = () => workspace.clientsWithPrompt();
  const view = new SearchViewProvider(context, clients, workspace);
  const selection = () => {
    const editor = vscode.window.activeTextEditor;
    return editor?.document.getText(editor.selection).trim().slice(0, 500) || undefined;
  };

  context.subscriptions.push(
    log,
    workspace,
    updater,
    // A new hips: restart the search servers on it (Copilot's MCP servers
    // follow through the provider's change event).
    updater.onDidUpdate((tag) => {
      workspace.reset();
      workspace.startBackground();
      vscode.window.showInformationMessage(`hips ${tag} installed.`);
    }),
    vscode.commands.registerCommand('hips.checkForUpdates', async () => {
      try {
        const result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'hips: checking for updates…' },
          () => updater.check(true),
        );
        if (result.kind === 'current') vscode.window.showInformationMessage(`hips is up to date (${result.tag}).`);
        else if (result.kind === 'unmanaged') {
          vscode.window.showInformationMessage(
            `hips at ${result.binary} was installed outside the extension; update it the way you installed it.`);
        } else if (result.kind === 'skipped') vscode.window.showInformationMessage(`hips: no update: ${result.reason}.`);
      } catch (err) {
        vscode.window.showErrorMessage(`hips: update check failed: ${(err as Error).message}`);
      }
    }),
    vscode.window.registerWebviewViewProvider(SearchViewProvider.id, view, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    // Like the native Find in Files: focus the view, seeded with the selection,
    // or with a query passed by a keybinding or another extension.
    vscode.commands.registerCommand('hips.search', (query?: unknown) =>
      typeof query === 'string' ? view.focus(query, false) : view.focus(selection())),
    vscode.commands.registerCommand('hips.searchSelection', () => view.focus(selection())),
    vscode.commands.registerCommand('hips.nextResult', () => view.step(1)),
    vscode.commands.registerCommand('hips.previousResult', () => view.step(-1)),
    vscode.commands.registerCommand('hips.quickSearch', async () => {
      const ready = await clients();
      if (ready) showQuickSearch(ready, selection() ?? '');
    }),
    vscode.commands.registerCommand('hips.reindex', async () => {
      const ready = await clients();
      if (!ready) return;
      // Progress shows in the status bar and the Search view.
      for (const client of ready) {
        try {
          log.appendLine(`[${client.folder.name}] ${await client.reindex()}`);
        } catch (err) {
          vscode.window.showErrorMessage(`hips (${client.folder.name}): ${(err as Error).message}`);
        }
      }
    }),
    vscode.commands.registerCommand('hips.showLog', () => log.show()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      workspace.reset();
      workspace.startBackground();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('hips.path') || e.affectsConfiguration('hips.lexical')) {
        workspace.reset();
        workspace.startBackground();
      }
    }),
  );
  registerMcpProvider(context, updater.onDidUpdate);
  // Index in the background as soon as the window opens.
  workspace.startBackground();
  updater.start();

  return {
    async search(query: string, pathGlob?: string) {
      const ready = await clients();
      if (!ready) throw new Error('hips is not available');
      const { items, errors } = await searchAll(ready, query, pathGlob);
      if (errors.length) throw new Error(errors.join('; '));
      return items;
    },
    status: () => workspace.statuses(),
    viewState: () => view.rendered,
  };
}

export function deactivate(): void {}
