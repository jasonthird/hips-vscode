// The webview loads codicons from media/; vsce excludes node_modules.
const fs = require('fs');
const path = require('path');
const dist = path.join(__dirname, '..', 'node_modules', '@vscode', 'codicons', 'dist');
for (const file of ['codicon.css', 'codicon.ttf']) {
  fs.copyFileSync(path.join(dist, file), path.join(__dirname, '..', 'media', file));
}
