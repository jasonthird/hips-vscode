// Webview side of the hips Search view. Plain DOM; state survives the view
// being hidden via vscode.setState.
(function () {
  const vscode = acquireVsCodeApi();
  const query = document.getElementById('query');
  const include = document.getElementById('include');
  const details = document.getElementById('details');
  const toggle = document.getElementById('toggle-include');
  const status = document.getElementById('status');
  const results = document.getElementById('results');
  const index = document.getElementById('index');
  let indexing = false;

  let seq = 0;          // last request sent
  let shown = 0;        // request whose results are on screen
  let debounceMs = 80;
  let timer;
  let rows = [];        // selectable rows in display order
  let selected = -1;
  const saved = vscode.getState() || {};

  query.value = saved.query || '';
  include.value = saved.include || '';
  if (saved.details) showDetails(true);

  function save(extra) {
    vscode.setState({ query: query.value, include: include.value, details: !details.classList.contains('hidden'), ...extra });
  }

  function showDetails(on) {
    details.classList.toggle('hidden', !on);
    toggle.classList.toggle('active', on);
  }

  function schedule(now) {
    clearTimeout(timer);
    save();
    if (now) return send();
    timer = setTimeout(send, debounceMs);
  }

  function send() {
    seq += 1;
    vscode.postMessage({ type: 'search', seq, query: query.value, include: include.value });
    if (query.value.trim()) {
      results.classList.add('stale');
      setStatus(indexing
        ? '<i class="codicon codicon-watch"></i> Your search runs as soon as indexing finishes.'
        : '<i class="codicon codicon-loading"></i>');
    }
  }

  // Index progress for every folder; shown while any folder is busy.
  function showIndex(message) {
    const text = index.querySelector('.index-text');
    const fill = index.querySelector('.fill');
    if (message.notInstalled) {
      indexing = false;
      index.classList.remove('hidden', 'busy');
      text.innerHTML = '<i class="codicon codicon-warning"></i> hips is not installed. Search to set it up.';
      fill.style.width = '0';
      return;
    }
    const busy = message.folders.filter((f) => f.state === 'indexing' || f.state === 'starting');
    const failed = message.folders.filter((f) => f.state === 'error');
    const wasIndexing = indexing;
    indexing = busy.length > 0;
    if (!busy.length && !failed.length) {
      index.classList.add('hidden');
      return;
    }
    index.classList.remove('hidden');
    index.classList.toggle('busy', indexing);
    const multi = message.folders.length > 1;
    if (indexing) {
      const f = busy[0];
      // The bar shows overall progress; the text says what is happening and,
      // once measurable, how long is left. No second percentage to reconcile.
      const eta = f.eta ? ` · ${escape(f.eta)}` : '';
      text.innerHTML = `<i class="codicon codicon-sync codicon-modifier-spin"></i> ` +
        `Indexing${multi ? ' ' + escape(f.folder) : ''}${eta}` +
        `<div class="detail">${escape(f.message || 'Preparing')}</div>`;
      fill.style.width = f.percent !== undefined ? `${Math.max(2, f.percent)}%` : '0';
      fill.classList.toggle('indeterminate', f.percent === undefined);
      if (!wasIndexing && query.value.trim() && results.classList.contains('stale')) {
        setStatus('<i class="codicon codicon-watch"></i> Your search runs as soon as indexing finishes.');
      }
    } else {
      text.innerHTML = failed.map((f) => `<i class="codicon codicon-error"></i> ${multi ? escape(f.folder) + ': ' : ''}${escape(f.message || 'Indexing failed')}`).join('<br>');
      fill.style.width = '0';
    }
  }

  function setStatus(html) {
    status.innerHTML = html;
  }

  function escape(text) {
    return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }

  // Highlight query words of 3+ characters, the way native search marks matches.
  function highlighter(q) {
    const words = [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length >= 3))];
    if (!words.length) return escape;
    words.sort((a, b) => b.length - a.length);
    const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
    return (text) => {
      let out = '';
      let last = 0;
      for (const m of text.matchAll(re)) {
        out += escape(text.slice(last, m.index)) + '<mark>' + escape(m[0]) + '</mark>';
        last = m.index + m[0].length;
      }
      return out + escape(text.slice(last));
    };
  }

  let hasResults = false;
  function reportResults(value) {
    if (value !== hasResults) vscode.postMessage({ type: 'hasResults', value: (hasResults = value) });
  }

  // Next/previous hit across files, expanding collapsed ones (F4 / Shift+F4).
  function step(delta) {
    const hits = rows.filter((r) => r._open);
    if (!hits.length) return;
    const at = hits.indexOf(rows[selected]);
    const next = hits[at < 0 ? (delta > 0 ? 0 : hits.length - 1) : (at + delta + hits.length) % hits.length];
    const head = next.parentElement.previousElementSibling;
    if (head.classList.contains('collapsed')) collapse(head, false);
    select(rows.indexOf(next), true);
  }

  function render(message) {
    reportResults(message.files.length > 0);
    results.classList.remove('stale');
    results.innerHTML = '';
    rows = [];
    selected = -1;
    const mark = highlighter(message.query || '');
    const errors = (message.errors || []).map((e) => `<span class="error">${escape(e)}</span>`).join(' ');
    if (!message.query || !message.query.trim()) {
      setStatus('');
      return;
    }
    if (!message.files.length) {
      setStatus(errors || 'No results found.');
      return;
    }
    const files = message.files.length;
    setStatus(`${message.total} result${message.total === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}` +
      (message.ms !== undefined ? ` · ${message.ms} ms` : '') + (errors ? ' ' + errors : ''));
    const fragment = document.createDocumentFragment();
    for (const file of message.files) {
      const slash = file.path.lastIndexOf('/');
      const name = file.path.slice(slash + 1);
      const dir = (file.folder ? file.folder + ' • ' : '') + (slash > 0 ? file.path.slice(0, slash) : '');
      const head = document.createElement('div');
      head.className = 'row file';
      head.setAttribute('role', 'treeitem');
      head.innerHTML = `<i class="twistie codicon codicon-chevron-down"></i><i class="codicon codicon-file"></i>` +
        `<span class="name">${escape(name)}</span><span class="dir">${escape(dir)}</span>` +
        `<span class="count">${file.hits.length}</span>`;
      const hits = document.createElement('div');
      hits.className = 'hits';
      head.addEventListener('click', () => {
        select(rows.indexOf(head));
        collapse(head);
      });
      rows.push(head);
      head._file = file;
      fragment.append(head, hits);
      for (const hit of file.hits) {
        const row = document.createElement('div');
        row.className = 'row hit';
        row.setAttribute('role', 'treeitem');
        const lines = hit.start === hit.end ? `${hit.start}` : `${hit.start}–${hit.end}`;
        let html = `<div class="head">${hit.name ? `<i class="codicon codicon-symbol-method symbol"></i><span>${mark(hit.name)}</span>` : ''}` +
          `<span class="lines">${hit.name ? '' : 'lines '}${lines}</span></div>`;
        if (hit.snippet) {
          const body = hit.snippet.split('\n').map((text, i) =>
            `<span class="ln">${hit.start + i}</span>${mark(text)}`).join('\n');
          html += `<pre>${body}</pre>`;
        }
        row.innerHTML = html;
        row._open = (preview) => vscode.postMessage({ type: 'open', uri: file.uri, start: hit.start, end: hit.end, preview });
        row.addEventListener('click', () => {
          select(rows.indexOf(row));
          row._open(true);
        });
        row.addEventListener('dblclick', () => row._open(false));
        rows.push(row);
        hits.append(row);
      }
    }
    results.append(fragment);
  }

  function collapse(head, force) {
    const collapsed = force !== undefined ? force : !head.classList.contains('collapsed');
    head.classList.toggle('collapsed', collapsed);
    head.querySelector('.twistie').className = `twistie codicon codicon-chevron-${collapsed ? 'right' : 'down'}`;
  }

  function visible(row) {
    return !row.classList.contains('hit') || !row.parentElement.previousElementSibling.classList.contains('collapsed');
  }

  function select(index, preview) {
    if (index < 0 || index >= rows.length) return;
    rows[selected]?.classList.remove('selected');
    selected = index;
    const row = rows[selected];
    row.classList.add('selected');
    row.scrollIntoView({ block: 'nearest' });
    if (preview && row._open) row._open(true);
  }

  function move(delta) {
    let i = selected;
    do {
      i += delta;
    } while (i >= 0 && i < rows.length && !visible(rows[i]));
    select(i, true);
  }

  query.addEventListener('input', () => schedule(false));
  include.addEventListener('input', () => schedule(false));
  toggle.addEventListener('click', () => {
    showDetails(details.classList.contains('hidden'));
    save();
    if (!details.classList.contains('hidden')) include.focus();
  });

  for (const input of [query, include]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        schedule(true);
      } else if (e.key === 'ArrowDown' && rows.length) {
        e.preventDefault();
        results.focus();
        select(rows.findIndex((r) => r.classList.contains('hit')), true);
      } else if (e.key === 'Escape') {
        query.value = '';
        schedule(true);
      }
    });
  }

  results.addEventListener('keydown', (e) => {
    const row = rows[selected];
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (selected <= 0) query.focus(); else move(-1);
    } else if (e.key === 'Enter' && row) {
      if (row._open) row._open(false); else collapse(row);
    } else if (e.key === 'ArrowLeft' && row) {
      collapse(row._file ? row : row.parentElement.previousElementSibling, true);
      if (!row._file) select(rows.indexOf(row.parentElement.previousElementSibling));
    } else if (e.key === 'ArrowRight' && row && row._file) {
      collapse(row, false);
    }
  });

  window.addEventListener('message', (event) => {
    const message = event.data;
    switch (message.type) {
      case 'config':
        debounceMs = message.debounceMs;
        break;
      case 'focus':
        if (typeof message.query === 'string' && message.query) {
          query.value = message.query;
          schedule(true);
        }
        query.focus();
        if (message.selectAll === false) query.setSelectionRange(query.value.length, query.value.length);
        else query.select();
        break;
      case 'step':
        step(message.delta);
        break;
      case 'index':
        showIndex(message);
        break;
      case 'results':
        // Drop replies to superseded requests. The newest may render again:
        // the extension reruns it when indexing finishes.
        if (message.seq < seq) return;
        shown = message.seq;
        render(message);
        vscode.postMessage({ type: 'rendered', seq: message.seq, query: message.query, total: message.total });
        break;
      case 'error':
        if (message.seq < seq) return;
        shown = message.seq;
        results.classList.remove('stale');
        results.innerHTML = '';
        rows = [];
        reportResults(false);
        setStatus(`<span class="error">${escape(message.message)}</span>`);
        break;
    }
  });

  vscode.postMessage({ type: 'ready' });
  if (query.value.trim()) schedule(true);
})();
