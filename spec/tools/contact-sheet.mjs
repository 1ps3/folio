import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const platforms = { web: 'Web', macos: 'macOS', ios: 'iOS', android: 'Android' };
const mime = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp' };
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const badge = (kind, label) => `<span class="badge ${kind}">${label}</span>`;

function readColumn(input, key, target) {
  const dir = join(input, key);
  const file = join(dir, 'metadata.json');
  const meta = existsSync(file) ? readJson(file) : {};
  const stale = meta.stale === true || (target != null && String(meta.spec) !== String(target));
  const images = new Map();
  for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
    const match = /^(.+)\.(png|jpe?g|webp)$/i.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const [, id, ext] = match;
    if (images.has(id)) throw new Error(`Duplicate screenshot for ${key}/${id}`);
    images.set(id, { name: entry.name, type: mime[ext.toLowerCase()] });
  }
  return { key, dir, meta, stale, images, baseline: join(input, 'baseline', key) };
}

function readScenarios(plan, columns) {
  const discovered = [...new Set(columns.flatMap(c => [...c.images.keys()]))].sort();
  const list = Array.isArray(plan) ? plan : plan.scenarios ?? discovered;
  if (!Array.isArray(list) || !list.length) throw new Error('Provide scenarios.json or at least one screenshot');
  const seen = new Set();
  return list.map(item => {
    const row = typeof item === 'string' ? { id: item } : item;
    if (typeof row?.id !== 'string' || !row.id.trim() || seen.has(row.id)) {
      throw new Error('Each scenario needs a unique, non-empty id');
    }
    seen.add(row.id);
    return row;
  });
}

function cell(column, id) {
  const image = column.images.get(id);
  if (!image) return { review: true, html: '<td><div class="empty">Missing capture</div></td>' };
  const bytes = readFileSync(join(column.dir, image.name));
  const ref = join(column.baseline, image.name);
  const changed = existsSync(column.baseline) && (!existsSync(ref) || !bytes.equals(readFileSync(ref)));
  const label = escape(`${platforms[column.key]} · ${id}`);
  return {
    review: changed || column.stale,
    html: `<td><button class="capture" aria-label="Zoom ${label}" aria-haspopup="dialog">
      <img loading="lazy" alt="${label}" src="data:image/${image.type};base64,${bytes.toString('base64')}">
      ${changed ? badge('changed', 'Changed') : ''}
    </button></td>`
  };
}

function heading({ key, meta, images, stale }, scenarios) {
  const missing = scenarios.filter(row => !images.has(row.id)).length;
  return `<th scope="col">${platforms[key]}
    ${missing ? badge('missing', images.size ? missing + ' missing' : 'Missing') : ''}
    ${stale && images.size ? badge('stale', 'Stale') : ''}
    <small>${escape(meta.commit ?? '—')} · spec ${escape(meta.spec ?? '—')}</small></th>`;
}

function render(plan, columns, scenarios) {
  const rows = scenarios.map(({ id, title }) => {
    const cells = columns.map(column => cell(column, id));
    return `<tbody data-review="${cells.some(c => c.review)}">
      <tr><th colspan="4" scope="rowgroup">${escape(title ?? id)}${title ? ` <small>${escape(id)}</small>` : ''}</th></tr>
      <tr>${cells.map(c => c.html).join('')}</tr></tbody>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Folio · Platform comparison</title>
<style>
* { box-sizing:border-box }
body { margin:0 auto; padding:32px 3vw; max-width:1900px; background:#171614; color:#f4f1ea; font:15px/1.45 system-ui,sans-serif }
header, .bar { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px }
header { padding-bottom:20px; border-bottom:1px solid #403c36 }
.brand, small, .badge { font:12px/1.5 ui-monospace,monospace; overflow-wrap:anywhere }
.brand { letter-spacing:.14em; text-transform:uppercase }
.brand, em { color:#e2729b }
h1 { font-size:clamp(28px,3vw,44px); line-height:1.1; letter-spacing:-.04em; margin:6px 0 0 }
em { font:italic 1.1em Georgia,serif }
small, .bar, .empty { color:#c9c4ba }
.bar { margin:18px 0 8px }
label, button, input { cursor:pointer; accent-color:#e2729b }
:focus-visible { outline:3px solid #e2729b; outline-offset:3px }
main { overflow:auto }
table { width:100%; min-width:780px; table-layout:fixed; border-spacing:10px; text-align:left }
thead th { background:#262421; padding:12px; border-radius:8px }
thead small { display:block; margin-top:4px }
tbody th { padding-top:12px; overflow-wrap:anywhere }
tbody small { margin-left:8px }
td { vertical-align:top }
.capture, .empty { display:grid; place-items:center; width:100%; min-height:160px; height:clamp(240px,35vw,640px); padding:0; border:1px solid #403c36; border-radius:8px; background:#12110f }
.empty { border-style:dashed; background:#1e1d1b }
.capture { position:relative; cursor:zoom-in; overflow:hidden }
.capture:hover { border-color:#e2729b }
.capture img { position:absolute; width:100%; height:100%; object-fit:contain; inset:0 }
.badge { display:inline-block; margin-left:6px; padding:2px 7px; background:#403c36; border-radius:6px }
.stale { background:#503923; color:#ffdcaa }
.changed { position:absolute; right:10px; top:10px; color:#ffdbe8; background:#712c45 }
dialog { max-width:97vw; max-height:97vh; border:1px solid #403c36; border-radius:12px; background:#171614; color:inherit }
dialog::backdrop { background:#090807ea }
dialog .bar { margin-top:0 }
dialog button { border:1px solid #746d62; border-radius:6px; color:inherit; background:#262421; padding:6px 14px }
dialog img { display:block; width:90vw; height:80vh; object-fit:contain }
</style>
</head>
<body>
<header>
  <div><div class="brand">Folio / Parity review</div><h1>Platform <em>comparison.</em></h1></div>
  <small>Commit ${escape(plan.commit ?? '—')} · Spec ${escape(plan.spec ?? '—')}</small>
</header>
<div class="bar">
  <output aria-live="polite">${rows.length} of ${rows.length} scenarios</output>
  <label><input type="checkbox" id="filter"> Missing / changed only (includes stale)</label>
</div>
<main>
<table aria-label="Screenshots by scenario and platform">
<thead><tr>${columns.map(c => heading(c, scenarios)).join('')}</tr></thead>
${rows.join('\n')}
</table>
</main>
<dialog aria-labelledby="caption">
  <div class="bar"><strong id="caption"></strong><button autofocus>Close</button></div>
  <div id="zoom"></div>
</dialog>
<script>
const groups = document.querySelectorAll('tbody');
document.querySelector('#filter').addEventListener('change', event => {
  let count = 0;
  for (const group of groups) {
    group.hidden = event.target.checked && group.dataset.review !== 'true';
    if (!group.hidden) count++;
  }
  document.querySelector('output').textContent = count + ' of ' + groups.length + ' scenarios';
});
const dialog = document.querySelector('dialog');
for (const button of document.querySelectorAll('.capture')) {
  button.addEventListener('click', () => {
    const img = button.querySelector('img');
    document.querySelector('#caption').textContent = img.alt;
    const enlarged = img.cloneNode();
    enlarged.loading = 'eager';
    dialog.querySelector('#zoom').replaceChildren(enlarged);
    dialog.showModal();
  });
}
dialog.querySelector('button').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
</script>
</body>
</html>\n`;
}

try {
  const { values: { input, output, scenarios } } = parseArgs({
    options: { input: { type: 'string' }, output: { type: 'string' }, scenarios: { type: 'string' } }
  });
  if (!input || !output || !/\.html?$/i.test(output)) {
    throw new Error('Usage: node spec/tools/contact-sheet.mjs --input <dir> --output <file.html> [--scenarios <file.json>]');
  }
  if (!statSync(input).isDirectory()) throw new Error('--input must be a directory');
  const file = scenarios ?? join(input, 'scenarios.json');
  const plan = scenarios || existsSync(file) ? readJson(file) : {};
  const columns = Object.keys(platforms).map(key => readColumn(input, key, plan.spec));
  const rows = readScenarios(plan, columns);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, render(plan, columns, rows));
  console.log(`Wrote ${rows.length} scenarios to ${output}`);
} catch (error) {
  console.error(`Contact sheet: ${error.message}`);
  process.exitCode = 1;
}
