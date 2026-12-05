import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'bun';

const root = fileURLToPath(new URL('./', import.meta.url));
const output = join(root, '../../dist/powr-pages');
const sha = (data: Uint8Array | string) => createHash('sha256').update(data);
const assets = new Map<string, Uint8Array | string>();
const result = await build({ entrypoints: [join(root, 'app.ts')], target: 'browser', format: 'esm', minify: true });
if (!result.success || result.outputs.length !== 1) throw Error('Browser bundle failed: ' + result.logs.join('\n'));
const client = new Uint8Array(await result.outputs[0].arrayBuffer());
const clientName = 'client-' + sha(client).digest('hex').slice(0, 16) + '.js';
assets.set(clientName, client);
// Scrub the invitation before fetching any script or parsing the rest of the document.
const bootstrap = `(() => { if (window.self !== window.top) return; const hash = location.hash; if (hash || location.search) history.replaceState(null, '', location.pathname); const ready = new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, {once:true})); Promise.all([import('./${clientName}'), ready]).then(([app]) => { app.start(hash); document.documentElement.inert = false; document.documentElement.hidden = false; }); })();`;
const html = (await readFile(join(root, 'index.html'), 'utf8'))
  .replace('BOOT_HASH', sha(bootstrap).digest('base64')).replace('BOOT_SCRIPT', bootstrap);
assets.set('index.html', html);
for (const name of ['style.css', 'manifest.webmanifest']) assets.set(name, await readFile(join(root, name)));
for (const name of ['icon-192.png', 'icon-512.png']) assets.set(name, await readFile(join(root, '../public/icons', name)));
const digest = createHash('sha256');
for (const [name, content] of assets) digest.update(name).update(content);
const workerSource = await readFile(join(root, 'worker.js'), 'utf8');
const buildId = digest.update(workerSource).digest('hex').slice(0, 16);
const worker = workerSource.replace('BUILD_ID', buildId).replace('CLIENT_NAME', clientName);
assets.set('sw.js', worker);
await mkdir(output, { recursive: true });
for (const old of await readdir(output)) {
  if (assets.has(old)) continue;
  if (!/^client-[0-9a-f]{16}\.js$/u.test(old)) throw Error('Unexpected file in Pages output directory: ' + old);
  await unlink(join(output, old));
}
for (const [name, content] of assets) await writeFile(join(output, name), content);
console.log(`Built ${assets.size} public assets in ${output}`);
