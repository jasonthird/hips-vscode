// Offer hips to Copilot (and any other VS Code MCP client) as an MCP server:
// one `hips mcp` per workspace folder, exposing search_code, index_status
// and reindex. VS Code starts these on demand, separately from the
// extension's own search servers.
import * as fs from 'fs';
import * as vscode from 'vscode';
import { findHips, hipsEnv } from './binary';

export function registerMcpProvider(context: vscode.ExtensionContext, binaryChanged: vscode.Event<unknown>): void {
  const changed = new vscode.EventEmitter<void>();
  const version: string = context.extension.packageJSON.version;
  context.subscriptions.push(
    changed,
    vscode.workspace.onDidChangeWorkspaceFolders(() => changed.fire()),
    binaryChanged(() => changed.fire()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('hips')) changed.fire();
    }),
    vscode.lm.registerMcpServerDefinitionProvider('hips', {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () => {
        const binary = findHips();
        if (!binary) return []; // the search view explains how to install
        const lexical = vscode.workspace.getConfiguration('hips').get<boolean>('lexical', false);
        // A new binary changes the version, so clients refresh cached tool lists.
        const stamp = `${version}+${Math.floor(fs.statSync(binary).mtimeMs)}`;
        const folders = vscode.workspace.workspaceFolders?.filter((f) => f.uri.scheme === 'file') ?? [];
        return folders.map((folder) => {
          const args = ['mcp', '--root', folder.uri.fsPath, ...(lexical ? ['--lexical'] : [])];
          const label = folders.length > 1 ? `hips: ${folder.name}` : 'hips';
          const server = new vscode.McpStdioServerDefinition(label, binary, args, hipsEnv(binary), stamp);
          server.cwd = folder.uri;
          return server;
        });
      },
      resolveMcpServerDefinition: (server) => {
        if (!fs.existsSync((server as vscode.McpStdioServerDefinition).command)) {
          throw new Error('hips binary not found; run "hips: Search" to install it');
        }
        return server;
      },
    }),
  );
}
