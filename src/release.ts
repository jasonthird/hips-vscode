// hips release archives on GitHub: find the newest one, download it, check
// its SHA-256 sidecar and unpack it. No VS Code dependency, so
// scripts/fetch-hips.js and the unit tests run this under plain Node.
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const RELEASE_REPO = 'jasonthird/high-performance-search-engine';
export const EXE = process.platform === 'win32' ? 'hips.exe' : 'hips';
/** Written beside an unpacked binary: the release tag it came from. */
export const RELEASE_FILE = 'RELEASE';

/** VS Code platform-arch → the Rust target the release workflow builds. */
const TARGETS: Record<string, string> = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-msvc',
};

export function rustTarget(platform: string = process.platform, arch: string = process.arch): string | undefined {
  return TARGETS[`${platform}-${arch}`];
}

/** `v1.2.3` → [1, 2, 3]; undefined for tags that are not hips versions (`grammars-v1`). */
export function parseVersion(tag: string): number[] | undefined {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
  return m ? m.slice(1).map(Number) : undefined;
}

/** Order two tags by version; a tag that is not a version sorts below every version. */
export function compareVersions(a: string | undefined, b: string | undefined): number {
  const va = a ? parseVersion(a) : undefined;
  const vb = b ? parseVersion(b) : undefined;
  if (!va || !vb) return (va ? 1 : 0) - (vb ? 1 : 0);
  for (let i = 0; i < 3; i++) if (va[i] !== vb[i]) return va[i] - vb[i];
  return 0;
}

export interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string }[];
}

export function archiveName(target: string): string {
  return `hips-${target}.tar.gz`;
}

/** The newest published v* release that has an archive and checksum for every target. */
export function newestTag(releases: GitHubRelease[], targets: string[]): string | undefined {
  let best: string | undefined;
  for (const r of releases) {
    if (r.draft || r.prerelease || !parseVersion(r.tag_name)) continue;
    const names = new Set(r.assets.map((a) => a.name));
    if (!targets.every((t) => names.has(archiveName(t)) && names.has(`${archiveName(t)}.sha256`))) continue;
    if (compareVersions(r.tag_name, best) > 0) best = r.tag_name;
  }
  return best;
}

export interface FetchOptions {
  repo?: string;
  /** A GitHub token raises the API rate limit (CI); never required. */
  token?: string;
  /** Override the API base, for tests. */
  api?: string;
  /** Override the download base, for tests. */
  downloads?: string;
}

/** The newest release tag usable on all `targets`, or undefined when there is none yet. */
export async function latestTag(targets: string[], opts: FetchOptions = {}): Promise<string | undefined> {
  const repo = opts.repo ?? RELEASE_REPO;
  const api = opts.api ?? `https://api.github.com/repos/${repo}/releases?per_page=50`;
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'hips-vscode' };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const response = await fetch(api, { headers });
  if (!response.ok) throw new Error(`${api}: HTTP ${response.status}`);
  return newestTag((await response.json()) as GitHubRelease[], targets);
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'hips-vscode' } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) =>
    execFile(command, args, { cwd }, (err, _stdout, stderr) =>
      err ? reject(new Error(`${command} ${args.join(' ')}: ${stderr || err.message}`)) : resolve()));
}

/** The release tag recorded beside a binary unpacked by installRelease. */
export function releaseOf(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, RELEASE_FILE), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Download `tag`'s archive for `target`, verify it against its SHA-256
 * sidecar, and unpack it into `dest` (`hips` beside `grammars/`). The archive
 * is unpacked next to `dest` and renamed into place, so a reader never sees a
 * half-written binary and two VS Code windows racing on one tag both succeed.
 * Returns the binary's path.
 */
export async function installRelease(tag: string, target: string, dest: string, opts: FetchOptions = {}): Promise<string> {
  const exe = path.join(dest, EXE);
  if (releaseOf(dest) === tag && fs.existsSync(exe)) return exe;
  const base = opts.downloads ?? `https://github.com/${opts.repo ?? RELEASE_REPO}/releases/download`;
  const url = `${base}/${tag}/${archiveName(target)}`;
  const [archive, sidecar] = await Promise.all([download(url), download(`${url}.sha256`)]);
  const expected = sidecar.toString().trim().split(/\s+/)[0]?.toLowerCase();
  const actual = crypto.createHash('sha256').update(archive).digest('hex');
  if (actual !== expected) throw new Error(`checksum mismatch for ${archiveName(target)} (${tag})`);

  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, `.tmp-${path.basename(dest)}-`));
  try {
    fs.writeFileSync(path.join(tmp, 'hips.tar.gz'), archive);
    // tar ships with macOS, Linux and Windows 10+.
    await run('tar', ['-xzf', 'hips.tar.gz'], tmp);
    fs.rmSync(path.join(tmp, 'hips.tar.gz'));
    if (!fs.existsSync(path.join(tmp, EXE))) throw new Error(`${archiveName(target)} (${tag}) has no ${EXE}`);
    if (process.platform !== 'win32') fs.chmodSync(path.join(tmp, EXE), 0o755);
    fs.writeFileSync(path.join(tmp, RELEASE_FILE), `${tag}\n`);
    if (fs.existsSync(dest) && releaseOf(dest) !== tag) fs.rmSync(dest, { recursive: true, force: true });
    try {
      fs.renameSync(tmp, dest);
    } catch (err) {
      // Another window unpacked the same release first.
      if (!(releaseOf(dest) === tag && fs.existsSync(exe))) throw err;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return exe;
}

/** The newest release unpacked under `root` (one directory per tag). */
export function newestInstalled(root: string): { tag: string; binary: string } | undefined {
  let best: { tag: string; binary: string } | undefined;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return undefined;
  }
  for (const name of entries) {
    const dir = path.join(root, name);
    const tag = releaseOf(dir);
    const binary = path.join(dir, EXE);
    if (tag && tag === name && fs.existsSync(binary) && compareVersions(tag, best?.tag) > 0) best = { tag, binary };
  }
  return best;
}

/**
 * Delete every release under `root` except `keep`, plus stale temporary
 * directories. A binary still running on Windows cannot be deleted; that
 * directory is left for the next call.
 */
export function pruneInstalled(root: string, keep: string | undefined): void {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === keep) continue;
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      // in use: retried next time
    }
  }
}
