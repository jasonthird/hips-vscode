// Locate the `hips` binary, or offer to install it.
//
// Order: the `hips.path` setting; the newer of the binary bundled in a
// platform-specific package (bin/) and the one the updater keeps under the
// extension's global storage; then PATH and the usual install locations.
// VS Code launched from the macOS Dock or a desktop launcher does not see the
// login shell's PATH, so those locations are probed explicitly.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { compareVersions, EXE, newestInstalled, releaseOf, rustTarget } from './release';

const REPO = 'https://github.com/jasonthird/high-performance-search-engine';
let extensionPath = '';
let managedRoot = '';
let installer: (() => Promise<string | undefined>) | undefined;

export function initBinary(context: vscode.ExtensionContext): void {
  extensionPath = context.extensionPath;
}

/** Where the updater unpacks releases (one directory per tag). */
export function initManagedRoot(root: string): void {
  managedRoot = root;
}

/** How requireHips downloads a release when no hips is installed. */
export function setInstaller(install: () => Promise<string | undefined>): void {
  installer = install;
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function candidates(name: string): string[] {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(os.homedir(), '.cargo', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  return dirs.map((d) => path.join(d, name));
}

function bundled(): string | undefined {
  const file = path.join(extensionPath, 'bin', EXE);
  return extensionPath && executable(file) ? file : undefined;
}

/** The release tag of the bundled binary (written by scripts/fetch-hips.js). */
export function bundledRelease(): string | undefined {
  return bundled() ? releaseOf(path.join(extensionPath, 'bin')) : undefined;
}

/** The newer of the bundled binary and the updater's copy. */
function managed(): string | undefined {
  const copy = managedRoot ? newestInstalled(managedRoot) : undefined;
  if (copy && executable(copy.binary) && compareVersions(copy.tag, bundledRelease()) > 0) return copy.binary;
  return bundled() ?? (copy && executable(copy.binary) ? copy.binary : undefined);
}

/** True for a binary the extension ships or updates (not one the user installed). */
export function isManaged(binary: string): boolean {
  if (binary === bundled()) return true;
  if (!managedRoot) return false;
  const rel = path.relative(managedRoot, binary);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function findHips(): string | undefined {
  const configured = vscode.workspace.getConfiguration('hips').get<string>('path')?.trim();
  if (configured) {
    const resolved = configured.replace(/^~(?=$|[\\/])/, os.homedir());
    return executable(resolved) ? resolved : undefined;
  }
  // The Arch package installs the real binary beside its grammars.
  return managed() ?? [...candidates(EXE), '/usr/lib/hips/hips'].find(executable);
}

/** Environment for a hips process: point a shipped or updated binary at the grammars beside it. */
export function hipsEnv(binary: string): Record<string, string> {
  const grammars = path.join(path.dirname(binary), 'grammars');
  return isManaged(binary) && fs.existsSync(grammars) ? { HIPS_GRAMMAR_DIR: grammars } : {};
}

function findCargo(): string | undefined {
  return candidates(process.platform === 'win32' ? 'cargo.exe' : 'cargo').find(executable);
}

/** Return the binary, or explain what is missing and offer to fix it. */
export async function requireHips(): Promise<string | undefined> {
  const found = findHips();
  if (found) return found;
  const configured = vscode.workspace.getConfiguration('hips').get<string>('path')?.trim();
  const cargo = findCargo();
  const download = !configured && installer && rustTarget() ? ['Download hips'] : [];
  const actions = [...download, ...(cargo ? ['Install with cargo'] : []), 'Set path…', 'Install guide'];
  const message = configured
    ? `hips: \`hips.path\` (${configured}) is not an executable file.`
    : 'hips: the `hips` binary was not found on PATH or in ~/.cargo/bin.';
  const choice = await vscode.window.showErrorMessage(
    cargo || download.length ? message : `${message} Installing it needs a Rust toolchain (cargo).`,
    ...actions,
  );
  if (choice === 'Download hips') {
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'hips: downloading the latest release…' },
      async () => {
        try {
          return (await installer!()) ?? findHips();
        } catch (err) {
          vscode.window.showErrorMessage(`hips: download failed: ${(err as Error).message}`);
          return undefined;
        }
      },
    );
  } else if (choice === 'Install with cargo') {
    const terminal = vscode.window.createTerminal({ name: 'hips install' });
    terminal.show();
    terminal.sendText(`"${cargo}" install --locked --git ${REPO} --features semantic`);
    vscode.window.showInformationMessage(
      'hips: building from source (several minutes). Search again when the terminal finishes.',
    );
  } else if (choice === 'Set path…') {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Select the hips binary' });
    if (picked?.[0]) {
      await vscode.workspace.getConfiguration('hips').update('path', picked[0].fsPath, vscode.ConfigurationTarget.Global);
      return findHips();
    }
  } else if (choice === 'Install guide') {
    vscode.env.openExternal(vscode.Uri.parse(`${REPO}#quick-start`));
  }
  return undefined;
}
