// Keep hips current without a new extension release. The extension manages
// a copy of hips under its global storage, one directory per release tag;
// the newest of that copy and the binary bundled in a platform package is
// the one used. A hips the user installed (cargo, a distro package) or chose
// with `hips.path` is theirs: it is never replaced.
import * as path from 'path';
import * as vscode from 'vscode';
import { bundledRelease, findHips, initManagedRoot, isManaged } from './binary';
import { compareVersions, installRelease, latestTag, newestInstalled, pruneInstalled, rustTarget } from './release';

const LAST_CHECK = 'hips.lastUpdateCheck';
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 15_000;
const POLL_MS = 60 * 60 * 1000;

export type CheckResult =
  | { kind: 'updated'; tag: string; binary: string; installed: boolean }
  | { kind: 'current'; tag: string }
  | { kind: 'unmanaged'; binary: string }
  | { kind: 'skipped'; reason: string };

export class Updater implements vscode.Disposable {
  private readonly updated = new vscode.EventEmitter<string>();
  /** A new hips binary is in place (its release tag). */
  readonly onDidUpdate = this.updated.event;
  private readonly root: string;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private inFlight: Promise<CheckResult> | undefined;

  constructor(private readonly context: vscode.ExtensionContext, private readonly log: vscode.OutputChannel) {
    this.root = path.join(context.globalStorageUri.fsPath, 'hips');
    initManagedRoot(this.root);
  }

  /** Check shortly after startup, then about once a day (shared by all windows). */
  start(): void {
    this.timers.push(setTimeout(() => void this.check(false), FIRST_CHECK_DELAY_MS));
    this.timers.push(setInterval(() => void this.check(false), POLL_MS));
  }

  /** Install the latest release now; for when no hips is installed at all. */
  install(): Promise<CheckResult> {
    return this.check(true);
  }

  check(manual: boolean): Promise<CheckResult> {
    this.inFlight ??= this.run(manual).finally(() => (this.inFlight = undefined));
    return this.inFlight;
  }

  private async run(manual: boolean): Promise<CheckResult> {
    const config = vscode.workspace.getConfiguration('hips');
    if (config.get<string>('path')?.trim()) return { kind: 'skipped', reason: '`hips.path` is set' };
    if (!manual && !config.get<boolean>('autoUpdate', true)) return { kind: 'skipped', reason: 'hips.autoUpdate is off' };
    const target = rustTarget();
    if (!target) return { kind: 'skipped', reason: `no hips release builds for ${process.platform}-${process.arch}` };
    const current = findHips();
    // A hips the user installed themselves: leave it to them.
    if (current && !isManaged(current)) return { kind: 'unmanaged', binary: current };
    const last = this.context.globalState.get<number>(LAST_CHECK, 0);
    if (!manual && current && Date.now() - last < CHECK_EVERY_MS) return { kind: 'skipped', reason: 'checked recently' };

    await this.context.globalState.update(LAST_CHECK, Date.now());
    const latest = await latestTag([target]);
    if (!latest) return { kind: 'skipped', reason: 'no hips release has been published yet' };
    const have = [newestInstalled(this.root)?.tag, bundledRelease()].reduce(
      (a, b) => (compareVersions(a, b) >= 0 ? a : b), undefined as string | undefined);
    if (current && compareVersions(latest, have) <= 0) {
      this.prune();
      return { kind: 'current', tag: have ?? latest };
    }
    this.log.appendLine(`[update] downloading hips ${latest} (${target})`);
    const binary = await installRelease(latest, target, path.join(this.root, latest));
    this.log.appendLine(`[update] hips ${latest} -> ${binary}`);
    this.prune();
    this.updated.fire(latest);
    return { kind: 'updated', tag: latest, binary, installed: !current };
  }

  /** Drop managed releases older than the one in use (or all, when the bundled one is newer). */
  private prune(): void {
    const newest = newestInstalled(this.root);
    const keep = newest && compareVersions(newest.tag, bundledRelease()) > 0 ? newest.tag : undefined;
    pruneInstalled(this.root, keep);
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
    this.updated.dispose();
  }
}
