// Searches the fixture workspace through the extension's API (lexical, so no
// model download): binary lookup, the MCP handshake, structured hits, the
// include glob, and the Search view registration.
const assert = require('assert');
const fs = require('fs');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const value = check();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${what}`);
}

exports.run = async function () {
  const config = vscode.workspace.getConfiguration('hips');
  await config.update('path', process.env.HIPS_TEST_BINARY, vscode.ConfigurationTarget.Global);
  await config.update('lexical', true, vscode.ConfigurationTarget.Global);
  const api = await vscode.extensions.getExtension('hips.hips-search').activate();

  // Opening the window indexes in the background, before any search.
  const ready = await until('background indexing', () =>
    api.status().find((f) => f.status.state === 'ready'));
  console.log('indexed at startup:', ready.status.summary);
  assert.match(ready.status.summary, /chunks from 3 files/);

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
  // Typing during a rebuild, then stopping, must still show results for the
  // final query: no further keystroke needed.
  await vscode.commands.executeCommand('hips.searchView.focus');
  await sleep(1000); // webview loads
  void vscode.commands.executeCommand('hips.reindex');
  await until('rebuild to start', () => api.status().some((f) => f.status.state === 'indexing'), 5000)
    .catch(() => {}); // a tiny fixture may finish before we look
  for (const prefix of ['val', 'valid', 'validate tok', 'validate token']) {
    await vscode.commands.executeCommand('hips.search', prefix);
    await sleep(30);
  }
  const shown = await until('results for the final query', () => {
    const v = api.viewState();
    return v && v.query === 'validate token' && v.total > 0 && v;
  }, 15000);
  console.log('view rendered', shown);
};
