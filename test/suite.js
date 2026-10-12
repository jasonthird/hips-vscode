// Searches the fixture workspace through the extension's API (lexical, so no
// model download): binary lookup, the MCP handshake, structured hits, the
// include glob, and the Search view registration.
const assert = require('assert');
const fs = require('fs');
const vscode = require('vscode');

exports.run = async function () {
  const config = vscode.workspace.getConfiguration('hips');
  await config.update('path', process.env.HIPS_TEST_BINARY, vscode.ConfigurationTarget.Global);
  await config.update('lexical', true, vscode.ConfigurationTarget.Global);
  const api = await vscode.extensions.getExtension('hips.hips-search').activate();

  const t = Date.now();
  const hits = await api.search('validate session token signature');
  console.log(`first search ${Date.now() - t} ms:`, hits.map((h) => `${h.hit.path}:${h.hit.start_line}`).join(' '));
  assert.strictEqual(hits[0]?.hit.path, 'src/auth.ts');
  assert.strictEqual(hits[0].hit.name, 'validateToken');
  assert.ok(fs.existsSync(hits[0].uri.fsPath));
  assert.match(hits[0].hit.snippet, /validateToken/);

  const ident = await api.search('flush_pending_writes');
  assert.strictEqual(ident[0]?.hit.path, 'src/cache.py');

  const scoped = await api.search('table rows', 'lib/**');
  assert.ok(scoped.length > 0 && scoped.every((h) => h.hit.path.startsWith('lib/')), 'include glob not applied');

  const editor = await vscode.window.showTextDocument(hits[0].uri, { selection: hits[0].range });
  assert.strictEqual(editor.selection.start.line, hits[0].range.start.line);
  await vscode.commands.executeCommand('hips.searchView.focus');
};
