import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const tracked = [
  'agent.js',
  'plugin.js',
  'bridge.js',
  'engine.js',
  'install.js',
  'package.json',
  'icon.svg',
  'icon.png',
];

for (const entry of fs.readdirSync(path.join(root, 'lib')).sort()) {
  if (entry.endsWith('.js')) {
    tracked.push(`lib/${entry}`);
  }
}

const uiDir = path.join(root, 'ui');
if (fs.existsSync(uiDir)) {
  const collectUiFiles = (dirPath, prefix) => {
    for (const entry of fs
      .readdirSync(dirPath, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        collectUiFiles(path.join(dirPath, entry.name), rel);
      } else if (entry.isFile() && entry.name !== 'catalog.runtime.js') {
        tracked.push(rel);
      }
    }
  };
  collectUiFiles(uiDir, 'ui');
}

const files = {};
for (const relPath of tracked) {
  const digest = createHash('sha256').update(fs.readFileSync(path.join(root, relPath))).digest('hex');
  files[relPath] = digest;
}

const output = {
  version: manifest.version,
  files,
};
const integrityFile = path.join(root, 'integrity.json');
const serialized = `${JSON.stringify(output, null, 2)}\n`;
if (process.argv.includes('--check')) {
  const current = fs.existsSync(integrityFile) ? fs.readFileSync(integrityFile, 'utf8') : '';
  if (current !== serialized) {
    console.error('integrity.json is out of date; run npm run integrity');
    process.exitCode = 1;
  } else {
    console.log(`integrity.json matches v${manifest.version} (${Object.keys(files).length} files)`);
  }
} else {
  fs.writeFileSync(integrityFile, serialized);
  console.log(`Updated integrity.json for v${manifest.version} (${Object.keys(files).length} files)`);
}
