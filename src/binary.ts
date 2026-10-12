// Locate the `hips` binary, or offer to install it.
//
// Order: the `hips.path` setting, the binary bundled in a platform-specific
// package (bin/), then PATH and the usual install locations. VS Code launched
// from the macOS Dock or a desktop launcher does not see the login shell's
// PATH, so those locations are probed explicitly.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

const REPO = 'https://github.com/jasonthird/high-performance-search-engine';
const EXE = process.platform === 'win32' ? 'hips.exe' : 'hips';
let extensionPath = '';

export function initBinary(context: vscode.ExtensionContext): void {
  extensionPath = context.extensionPath;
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

export function findHips(): string | undefined {
  const configured = vscode.workspace.getConfiguration('hips').get<string>('path')?.trim();
  if (configured) {
    const resolved = configured.replace(/^~(?=$|[\\/])/, os.homedir());
    return executable(resolved) ? resolved : undefined;
  }
  // The Arch package installs the real binary beside its grammars.
  return bundled() ?? [...candidates(EXE), '/usr/lib/hips/hips'].find(executable);
}

/** Environment for a hips process: point the bundled binary at its bundled grammars. */
export function hipsEnv(binary: string): Record<string, string> {
  const grammars = path.join(path.dirname(binary), 'grammars');
  return binary === bundled() && fs.existsSync(grammars) ? { HIPS_GRAMMAR_DIR: grammars } : {};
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
  const actions = [...(cargo ? ['Install with cargo'] : []), 'Set path…', 'Install guide'];
  const message = configured
    ? `hips: \`hips.path\` (${configured}) is not an executable file.`
    : 'hips: the `hips` binary was not found on PATH or in ~/.cargo/bin.';
  const choice = await vscode.window.showErrorMessage(
    cargo ? message : `${message} Installing it needs a Rust toolchain (cargo).`,
    ...actions,
  );
  if (choice === 'Install with cargo') {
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
