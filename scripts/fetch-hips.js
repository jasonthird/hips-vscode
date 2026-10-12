// Download the pinned hips release archive for a target into bin/:
//   node scripts/fetch-hips.js <rust-target>
// The release and repository come from package.json "hips". The archive's
// SHA-256 sidecar is checked before anything is extracted.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const { hips } = require(path.join(root, 'package.json'));
const target = process.argv[2];
if (!target) throw new Error('usage: fetch-hips.js <rust-target>');

async function get(url) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function main() {
  const base = `https://github.com/${hips.repository}/releases/download/${hips.release}/hips-${target}.tar.gz`;
  const [archive, sidecar] = await Promise.all([get(base), get(`${base}.sha256`)]);
  const expected = sidecar.toString().trim().split(/\s+/)[0];
  const actual = crypto.createHash('sha256').update(archive).digest('hex');
  if (actual !== expected) throw new Error(`checksum mismatch for hips-${target}.tar.gz`);
  const bin = path.join(root, 'bin');
  fs.rmSync(bin, { recursive: true, force: true });
  fs.mkdirSync(bin);
  const file = path.join(bin, 'hips.tar.gz');
  fs.writeFileSync(file, archive);
  execFileSync('tar', ['-xzf', 'hips.tar.gz'], { cwd: bin, stdio: 'inherit' });
  fs.rmSync(file);
  console.log(`hips ${hips.release} (${target}) -> bin/: ${fs.readdirSync(bin).join(', ')}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
