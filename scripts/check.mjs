import { readdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
const sourceDirs = ['app', 'lib', 'routes', 'public', 'scripts', 'site'];
const jsFiles = [];
for (const dir of sourceDirs) {
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) jsFiles.push(file);
    }
  };
  await walk(join(root, dir));
}

for (const file of jsFiles) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status || 1);
  }
}

const html = await readFile(join(root, 'site/index.html'), 'utf8');
for (const asset of ['styles.css', 'app.js']) {
  if (!html.includes(`href="${asset}"`) && !html.includes(`src="${asset}"`)) {
    throw new Error(`site/index.html is missing its ${asset} reference`);
  }
}
console.log(`Syntax and static-site checks passed (${jsFiles.length} JavaScript files).`);
