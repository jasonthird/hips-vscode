// Runs test/suite.js inside VS Code against a small fixture workspace, with a
// throwaway profile so the developer's settings and extensions are untouched.
// The hips binary comes from HIPS_TEST_BINARY, bin/ (a platform package), or PATH.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests } = require('@vscode/test-electron');

function findHips() {
  const exe = process.platform === 'win32' ? 'hips.exe' : 'hips';
  const candidates = [process.env.HIPS_TEST_BINARY, path.join(__dirname, '..', 'bin', exe),
    ...(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, exe))];
  return candidates.find((c) => c && fs.existsSync(c));
}

const FIXTURE = {
  'src/auth.ts': 'export function validateToken(token: string): boolean {\n  // check the signature and expiry of a session token\n  return token.length > 0;\n}\n',
  'src/cache.py': 'def flush_pending_writes(queue):\n    """Persist queued cache entries to disk before shutdown."""\n    for entry in queue:\n        entry.save()\n',
  'lib/render.go': 'package lib\n\n// RenderTable draws rows as an aligned text table.\nfunc RenderTable(rows [][]string) string {\n\treturn ""\n}\n',
};

async function main() {
  const binary = findHips();
  if (!binary) throw new Error('no hips binary: set HIPS_TEST_BINARY or put hips on PATH');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'hips-vscode-test-'));
  const workspace = path.join(scratch, 'workspace');
  for (const [file, text] of Object.entries(FIXTURE)) {
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.writeFileSync(path.join(workspace, file), text);
  }
  try {
    await runTests({
      version: process.env.VSCODE_VERSION, // default: download the latest stable
      vscodeExecutablePath: process.env.VSCODE_EXECUTABLE,
      extensionDevelopmentPath: path.resolve(__dirname, '..'),
      extensionTestsPath: path.resolve(__dirname, 'suite.js'),
      launchArgs: [workspace, '--user-data-dir', path.join(scratch, 'user'),
        '--extensions-dir', path.join(scratch, 'ext'), '--disable-extensions', '--disable-workspace-trust'],
      extensionTestsEnv: { HIPS_TEST_BINARY: binary, CSEARCH_CACHE_DIR: path.join(scratch, 'cache') },
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
