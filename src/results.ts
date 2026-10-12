// Hit locations shared by the Search view and the Quick Pick.
import * as path from 'path';
import * as vscode from 'vscode';
import { Hit } from './client';

export interface Located {
  hit: Hit;
  uri: vscode.Uri;
  range: vscode.Range;
  folder: string;
}

export function locate(root: string, folder: string, hit: Hit): Located {
  const uri = vscode.Uri.file(path.join(root, hit.path));
  const range = new vscode.Range(hit.start_line - 1, 0, Math.max(hit.end_line - 1, hit.start_line - 1), 0);
  return { hit, uri, range, folder };
}

export function label(hit: Hit): string {
  return hit.name ?? path.basename(hit.path);
}

export function location(item: Located, multiRoot: boolean): string {
  const lines = item.hit.start_line === item.hit.end_line
    ? `${item.hit.start_line}`
    : `${item.hit.start_line}-${item.hit.end_line}`;
  return `${multiRoot ? item.folder + ': ' : ''}${item.hit.path}:${lines}`;
}
