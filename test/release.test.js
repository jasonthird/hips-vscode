// Unit tests for src/release.ts (run after `npm run compile`):
//   node --test test/release.test.js
// A local HTTP server stands in for GitHub's API and release downloads.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const r = require('../out/release.js');

const T = 'aarch64-apple-darwin';
const assets = (...targets) => targets.flatMap((t) => [{ name: `hips-${t}.tar.gz` }, { name: `hips-${t}.tar.gz.sha256` }]);

test('versions order numerically and non-versions sort lowest', () => {
  assert.ok(r.compareVersions('v0.10.0', 'v0.9.9') > 0);
  assert.equal(r.compareVersions('v1.2.3', 'v1.2.3'), 0);
  assert.ok(r.compareVersions('v0.1.0', undefined) > 0);
  assert.ok(r.compareVersions('grammars-v1', 'v0.0.1') < 0);
  assert.equal(r.parseVersion('models-v1'), undefined);
});

test('newestTag skips drafts, prereleases, other tags and incomplete releases', () => {
  const releases = [
    { tag_name: 'grammars-v1', draft: false, prerelease: false, assets: assets(T) },
    { tag_name: 'v0.3.0', draft: true, prerelease: false, assets: assets(T) },
    { tag_name: 'v0.2.1', draft: false, prerelease: true, assets: assets(T) },
    { tag_name: 'v0.2.0', draft: false, prerelease: false, assets: assets('x86_64-pc-windows-msvc') },
    { tag_name: 'v0.1.0', draft: false, prerelease: false, assets: assets(T, 'x86_64-pc-windows-msvc') },
    { tag_name: 'v0.1.10', draft: false, prerelease: false, assets: assets(T) },
  ];
  assert.equal(r.newestTag(releases, [T]), 'v0.1.10');
  assert.equal(r.newestTag(releases, [T, 'x86_64-pc-windows-msvc']), 'v0.1.0');
  assert.equal(r.newestTag(releases, ['x86_64-apple-darwin']), undefined);
});

test('rustTarget maps the release platforms', () => {
  assert.equal(r.rustTarget('darwin', 'arm64'), 'aarch64-apple-darwin');
  assert.equal(r.rustTarget('win32', 'x64'), 'x86_64-pc-windows-msvc');
  assert.equal(r.rustTarget('linux', 'arm64'), undefined);
});

function makeArchive(dir, body) {
  const stage = path.join(dir, 'stage');
  fs.mkdirSync(path.join(stage, 'grammars'), { recursive: true });
  fs.writeFileSync(path.join(stage, r.EXE), body);
  fs.writeFileSync(path.join(stage, 'grammars', 'libhips_grammar_rust.dylib'), 'g');
  const archive = path.join(dir, 'a.tar.gz');
  execFileSync('tar', ['-C', stage, '-czf', archive, '.']);
  return fs.readFileSync(archive);
}

async function serve(files) {
  const server = http.createServer((req, res) => {
    const body = files[req.url];
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end(body);
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('installRelease verifies, unpacks, records the tag and is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hips-release-'));
  const good = makeArchive(dir, '#!/bin/sh\necho hips\n');
  const sum = crypto.createHash('sha256').update(good).digest('hex');
  const { server, base } = await serve({
    '/api': JSON.stringify([{ tag_name: 'v0.2.0', draft: false, prerelease: false, assets: assets(T) }]),
    [`/dl/v0.2.0/hips-${T}.tar.gz`]: good,
    [`/dl/v0.2.0/hips-${T}.tar.gz.sha256`]: `${sum}  hips-${T}.tar.gz\n`,
    [`/dl/v0.3.0/hips-${T}.tar.gz`]: good,
    [`/dl/v0.3.0/hips-${T}.tar.gz.sha256`]: `${'0'.repeat(64)}  hips-${T}.tar.gz\n`,
  });
  try {
    const opts = { api: `${base}/api`, downloads: `${base}/dl` };
    assert.equal(await r.latestTag([T], opts), 'v0.2.0');
    const root = path.join(dir, 'managed');
    const exe = await r.installRelease('v0.2.0', T, path.join(root, 'v0.2.0'), opts);
    assert.equal(exe, path.join(root, 'v0.2.0', r.EXE));
    assert.ok(fs.existsSync(path.join(root, 'v0.2.0', 'grammars', 'libhips_grammar_rust.dylib')));
    if (process.platform !== 'win32') assert.ok(fs.statSync(exe).mode & 0o111);
    assert.deepEqual(r.newestInstalled(root), { tag: 'v0.2.0', binary: exe });
    // Already there: no download needed (the server would still serve it).
    assert.equal(await r.installRelease('v0.2.0', T, path.join(root, 'v0.2.0'), opts), exe);
    // A bad checksum leaves nothing behind.
    await assert.rejects(r.installRelease('v0.3.0', T, path.join(root, 'v0.3.0'), opts), /checksum mismatch/);
    assert.deepEqual(fs.readdirSync(root), ['v0.2.0']);
    // Pruning keeps only the named release.
    fs.mkdirSync(path.join(root, 'v0.1.0'));
    r.pruneInstalled(root, 'v0.2.0');
    assert.deepEqual(fs.readdirSync(root), ['v0.2.0']);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
