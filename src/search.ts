// Search-as-you-type Quick Pick with an editor preview of the active hit.
import * as vscode from 'vscode';
import { HipsClient } from './client';
import { label, locate, Located, location } from './results';

interface Item extends vscode.QuickPickItem {
  located: Located;
}

/** Runs at most one search at a time and always finishes on the latest query. */
class LatestOnly {
  private running = false;
  private next: string | undefined;

  constructor(private readonly run: (query: string) => Promise<void>) {}

  push(query: string): void {
    this.next = query;
    if (!this.running) void this.drain();
  }

  private async drain(): Promise<void> {
    this.running = true;
    while (this.next !== undefined) {
      const query = this.next;
      this.next = undefined;
      await this.run(query);
    }
    this.running = false;
  }
}

export async function searchAll(
  clients: HipsClient[],
  query: string,
  pathGlob?: string,
): Promise<{ items: Located[]; errors: string[] }> {
  const config = vscode.workspace.getConfiguration('hips');
  const opts = { topK: config.get<number>('topK', 30), mode: config.get<string>('mode', 'auto'), pathGlob };
  const settled = await Promise.allSettled(clients.map((c) => c.search(query, opts)));
  const items: Located[] = [];
  const errors: string[] = [];
  settled.forEach((s, i) => {
    const folder = clients[i].folder.name;
    if (s.status === 'fulfilled') items.push(...s.value.hits.map((h) => locate(s.value.root, folder, h)));
    else errors.push(`${folder}: ${s.reason instanceof Error ? s.reason.message : s.reason}`);
  });
  // Scores come from the same fusion in every folder, so one ranking is fair enough.
  items.sort((a, b) => b.hit.score - a.hit.score);
  return { items, errors };
}

export function showQuickSearch(clients: HipsClient[], initial = ''): void {
  const multiRoot = clients.length > 1;
  const qp = vscode.window.createQuickPick<Item>();
  qp.title = 'hips: go to code';
  const placeholder = 'Describe what the code does, or type an identifier';
  qp.placeholder = placeholder;
  // hips ranks; Quick Pick must not filter. (Stable API cannot disable its
  // label sort, which only promotes items whose label matches the query.)
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  qp.keepScrollPosition = false;

  let slow: NodeJS.Timeout | undefined;
  const session = new LatestOnly(async (query) => {
    qp.busy = true;
    // A first search in a folder builds its index; say so instead of spinning silently.
    slow = setTimeout(() => (qp.placeholder = 'Searching… (the first search in a folder builds its index)'), 1500);
    try {
      const { items, errors } = await searchAll(clients, query);
      if (query !== qp.value.trim()) return; // superseded while running
      qp.placeholder = placeholder;
      qp.items = items.map((located) => ({
        label: `$(symbol-${located.hit.name ? 'method' : 'file'}) ${label(located.hit)}`,
        description: location(located, multiRoot),
        detail: located.hit.snippet?.split('\n').find((l) => l.trim())?.trim(),
        alwaysShow: true,
        located,
      }));
      if (errors.length) vscode.window.showWarningMessage(`hips: ${errors.join('; ')}`);
      if (!items.length) qp.placeholder = `No results for “${query}”`;
    } finally {
      clearTimeout(slow);
      qp.busy = false;
    }
  });

  let debounce: NodeJS.Timeout | undefined;
  qp.onDidChangeValue((value) => {
    clearTimeout(debounce);
    const query = value.trim();
    if (!query) {
      qp.items = [];
      return;
    }
    const delay = vscode.workspace.getConfiguration('hips').get<number>('debounceMs', 150);
    debounce = setTimeout(() => session.push(query), delay);
  });

  // Preview the highlighted hit without leaving the picker.
  qp.onDidChangeActive(([item]) => {
    if (!item) return;
    void vscode.window.showTextDocument(item.located.uri, {
      selection: item.located.range,
      preview: true,
      preserveFocus: true,
    });
  });

  qp.onDidAccept(() => {
    const item = qp.selectedItems[0] ?? qp.activeItems[0];
    if (!item) return;
    void vscode.window.showTextDocument(item.located.uri, { selection: item.located.range, preview: false });
    qp.hide();
  });

  qp.onDidHide(() => {
    clearTimeout(debounce);
    qp.dispose();
  });

  qp.value = initial;
  qp.show();
  if (initial.trim()) session.push(initial.trim());
}
