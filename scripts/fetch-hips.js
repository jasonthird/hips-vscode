// Bundle a hips release archive for a target into bin/:
//   node scripts/fetch-hips.js <rust-target>
// or print the release that would be bundled for every given target:
//   node scripts/fetch-hips.js --resolve <rust-target>...
// The release is HIPS_RELEASE, else package.json "hips.release": a v* tag, or
// "latest" for the newest published release that has archives for the
// target(s). The archive's SHA-256 sidecar is checked before anything is
// extracted, and bin/RELEASE records the tag so the extension's updater knows
// what it shipped with. Needs `npm run compile` first (uses out/release.js).
// GITHUB_TOKEN, when set, raises the GitHub API rate limit.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const { hips } = require(path.join(root, 'package.json'));
const { installRelease, latestTag } = require(path.join(root, 'out', 'release.js'));

async function resolve(targets) {
  const wanted = (process.env.HIPS_RELEASE || hips.release || 'latest').trim();
  if (wanted !== 'latest') return wanted;
  const tag = await latestTag(targets, { repo: hips.repository, token: process.env.GITHUB_TOKEN });
  if (!tag) throw new Error(`no published hips release in ${hips.repository} has archives for ${targets.join(', ')}`);
  return tag;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--resolve') {
    if (args.length < 2) throw new Error('usage: fetch-hips.js --resolve <rust-target>...');
    console.log(await resolve(args.slice(1)));
    return;
  }
  const target = args[0];
  if (!target) throw new Error('usage: fetch-hips.js <rust-target>');
  const tag = await resolve([target]);
  const bin = path.join(root, 'bin');
  fs.rmSync(bin, { recursive: true, force: true });
  await installRelease(tag, target, bin, { repo: hips.repository });
  console.log(`hips ${tag} (${target}) -> bin/: ${fs.readdirSync(bin).join(', ')}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
