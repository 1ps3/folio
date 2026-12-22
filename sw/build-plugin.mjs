// Vite plugin: writes dist/sw.js from sw/service-worker.js once the build is on
// disk, with the fingerprinted file names the worker has to know.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SOURCE = 'sw/service-worker.js';

/** The local files that index.html itself names, in two groups: needed to start, and nice to have. */
function filesNamedByPage(html) {
  const shell = [];
  const extras = [];
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/g)) {
    const file = /\s(?:src|href)="(\/[^"]+)"/.exec(tag)?.[1];
    if (file) (file.startsWith('/assets/') ? shell : extras).push(file);
  }
  return { shell, extras };
}

export function serviceWorker() {
  let root;
  return {
    name: 'folio-service-worker',
    apply: 'build',
    configResolved(config) {
      root = config.root;
    },
    writeBundle({ dir }) {
      const read = (file) => fs.readFileSync(path.join(dir, file));
      const { shell, extras } = filesNamedByPage(read('index.html').toString('utf8'));
      const icons = JSON.parse(read('manifest.webmanifest').toString('utf8')).icons.map((icon) => icon.src);
      const source = fs.readFileSync(path.join(root, SOURCE), 'utf8');

      const files = {
        shell: ['/', ...new Set(shell)],
        extras: [...new Set([...extras, ...icons])],
        assets: fs.readdirSync(path.join(dir, 'assets')).sort().map((name) => `/assets/${name}`)
      };
      // Names under /assets/ already stand for their content; the rest is read.
      const hash = crypto.createHash('sha256').update(source).update(JSON.stringify(files)).update(read('index.html'));
      for (const file of files.extras) hash.update(read(file));
      const version = hash.digest('hex').slice(0, 12);

      fs.writeFileSync(path.join(dir, 'sw.js'), `const BUILD = ${JSON.stringify({ version, ...files })};\n\n${source}`);
    }
  };
}
