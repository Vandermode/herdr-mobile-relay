import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'bun:test';
import { authenticate, parseInvitation, readCredential } from './pairing';
import { isPrompt, SessionView } from './session';

const fixture = { v: 1, id: 'fixture-invitation', secret: Buffer.alloc(32, 1).toString('base64url'),
  url: 'wss://fixture-test.trycloudflare.com/ws' };
const fragment = (value: unknown) => '#pair=' + Buffer.from(JSON.stringify(value)).toString('base64url');
const row = { terminal: 't1', generation: 'first-instance', app: 'codex', name: '测试会话', status: 'idle' };
const other = { ...row, terminal: 't2' };
const screen = { type: 'powr_screen', ...row, text: 'fixture screen', canSend: true, canInterrupt: false };
const list = { type: 'powr_list', sessions: [row, other], workspace: 's1' };

test('validates plain messages with the native adapter limit', () => {
  for (const text of ['\t', ' /quit', '!cd', 'a\u200bb', 'a'.repeat(8193)]) assert.equal(isPrompt(text), false);
  for (const text of ['第一行\n第二行', 'a'.repeat(8192)]) assert.equal(isPrompt(text), true);
});

test('accepts only strict QR payloads and the allowed WSS path', () => {
  const invited = parseInvitation(fragment(fixture));
  assert.equal(invited.auth.kind, 'invitation');
  const invalid = [
    fixture.url.replace('wss:', 'ws:'), fixture.url + '?token=x', fixture.url + '#hash', fixture.url + '/',
    fixture.url.replace('/ws', ':443/ws'), fixture.url.replace('fixture-test', 'attacker@fixture-test'),
    fixture.url.replace('.com', '.com.example'), 'wss://example.com/ws', 'wss://127.0.0.1/ws',
    fixture.url.replace('fixture-test', 'a.b'), fixture.url.replace('/ws', '/files'),
  ];
  for (const url of invalid) assert.throws(() => parseInvitation(fragment({ ...fixture, url })));
  for (const bad of [{ ...fixture, v: 2 }, { ...fixture, secret: 'short' }, { ...fixture, id: '' }]) {
    assert.throws(() => parseInvitation(fragment(bad)));
  }
  assert.throws(() => parseInvitation('#pair=!!'));
});

test('persists only the enrolled device credential and endpoint', () => {
  const records = new Map<string, string>();
  const storage = { getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value) } as unknown as Storage;
  const invitation = parseInvitation(fragment(fixture));
  const enrollment = { deviceId: 'fixture-device', credentialId: 'fixture-credential', credentialVersion: 1,
    credentialSecret: Buffer.alloc(32, 2).toString('base64url'), role: 'controller' as const, locale: 'en' };
  assert.equal(readCredential(storage), null);
  const link = authenticate(storage, invitation, enrollment);
  assert.deepEqual(readCredential(storage), link);
  assert.equal(records.size, 1);
  const [value] = records.values();
  assert.ok(!value.includes(fixture.secret));
  assert.deepEqual(Object.keys(JSON.parse(value)).sort(), ['deviceId', 'id', 'secret', 'url', 'version']);
  assert.throws(() => authenticate(storage, link, { ...enrollment, deviceId: 'different-device' }));
});

function connected() {
  const sent: Record<string, unknown>[] = [];
  let time = 100;
  const model = new SessionView(message => { sent.push(message); return true; }, () => model.disconnect(), () => time);
  model.connect();
  model.receive(list);
  return { model, sent, tick(ms: number) { time += ms; model.poll(); } };
}

test('disconnect and generation or workspace changes always require explicit selection', () => {
  const { model, sent } = connected();
  assert.equal(model.mutate('powr_send', { text: 'before opening' }), false);
  model.select(row);
  model.receive(screen);
  assert.equal(model.screen?.text, screen.text);
  model.disconnect();
  model.receive(screen);
  model.connect();
  model.receive(list);
  assert.equal(model.target, null);
  assert.equal(model.screen, null);
  model.select(row);
  model.receive(screen);
  model.poll();
  model.receive({ ...list, sessions: [{ ...row, generation: 'new' }] });
  model.select(row);
  assert.equal(model.target, null);
  assert.equal(sent.filter(m => m.type === 'powr_open').length, 2);
  model.select({ ...row, generation: 'new' });
  model.receive({ ...screen, generation: 'new' });
  model.poll();
  model.receive({ ...list, workspace: 's2', sessions: [{ ...row, generation: 'new' }] });
  assert.equal(model.target, null);
});

test('late screens and old request IDs cannot change the selected view', () => {
  const { model, sent } = connected();
  model.select(row);
  model.select(other);
  model.receive(screen);
  assert.equal(model.screen, null);
  assert.deepEqual(sent.at(-1), { type: 'powr_open', terminal: 't2', generation: row.generation });
  model.receive({ ...screen, terminal: 't2' });
  assert.equal(model.mutate('powr_send', { text: 'test' }), true);
  const request = sent.at(-1)!;
  assert.equal(model.mutate('powr_send', { text: 'duplicate' }), false);
  model.receive({ type: 'powr_result', requestId: 'old', ok: true });
  assert.equal(model.busy, true);
  model.disconnect();
  assert.equal(model.mutate('powr_send', { text: 'offline' }), false);
  model.connect();
  model.receive({ type: 'powr_result', requestId: request.requestId, ok: true });
  model.receive(list);
  assert.equal(model.target, null);
  assert.equal(sent.filter(m => m.type === 'powr_send').length, 1);
  assert.match(model.notice, /unknown/);
});

test('only fresh, displayed capabilities and matching approval IDs can act', () => {
  const { model, sent, tick } = connected();
  model.select(row);
  model.receive({ ...screen, approval: { id: 'one', summary: 'fixture' } });
  assert.equal(model.mutate('powr_interrupt'), false);
  assert.equal(model.mutate('powr_approve', { approvalId: 'old', decision: 'allow-once' }), false);
  assert.equal(model.mutate('powr_approve', { approvalId: 'one', decision: 'allow-always' }), false);
  assert.equal(model.mutate('powr_approve', { approvalId: 'one', decision: 'deny' }), true);
  model.receive({ type: 'powr_result', ok: true, requestId: sent.at(-1)!.requestId });
  assert.equal(model.mutate('powr_approve', { approvalId: 'one', decision: 'allow-once' }), false);
  model.receive(list);
  model.receive(screen);
  tick(7000);
  assert.equal(model.mutate('powr_send', { text: 'stale screen' }), false);
  tick(11000);
  assert.equal(model.online, false);
});

test('a late read error never clears a newer selection', () => {
  const { model, sent } = connected();
  model.select(row);
  model.select(other);
  model.receive({ type: 'powr_result', ok: false, terminal: 't1', generation: row.generation, error: 'target_changed' });
  assert.equal(sent.at(-1)?.terminal, 't2');
  model.receive({ ...screen, terminal: 't2' });
  assert.equal(model.screen?.terminal, 't2');
});

const out = new URL('../../dist/powr-pages/', import.meta.url);
test('an embedded document stays inert and cannot read the pairing fragment or start a connection', async () => {
  const html = await readFile(new URL('index.html', out), 'utf8');
  assert.match(html, /<html [^>]*hidden inert>/);
  const script = html.match(/<script>(.*?)<\/script>/s)![1];
  // An embedded context only has access to its frame identity in this fixture.
  runInNewContext(script, { window: { self: {}, top: {} } });
});

test('Pages bundle scrubs fragments before imports and serves only local static assets', async () => {
  const files = (await readdir(out)).sort();
  const html = await readFile(new URL('index.html', out), 'utf8');
  const program = html.match(/<script>(.*?)<\/script>/s)![1];
  const digest = createHash('sha256').update(program).digest('base64');
  assert.ok(html.includes("'sha256-" + digest + "'"));
  assert.ok(program.indexOf('history.replaceState') < program.indexOf('import('));
  assert.match(html, /connect-src wss:\/\/\*\.trycloudflare\.com/);
  const client = program.match(/import\('\.\/(client-[a-f0-9]{16}\.js)'\)/)![1];
  assert.deepEqual(files, [client, 'icon-192.png', 'icon-512.png', 'index.html', 'manifest.webmanifest', 'style.css', 'sw.js'].sort());
  const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', out), 'utf8'));
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');

  const scope = 'https://vandermode.github.io/herdr-mobile-relay/';
  const handlers: Record<string, (e: any) => void> = {};
  let precache: Request[] = [];
  const hits: string[] = [];
  const cache = { addAll: (items: Request[]) => { precache = items; },
    match: (key: string) => { hits.push(key); return 'cached'; } };
  const worker = await readFile(new URL('sw.js', out), 'utf8');
  runInNewContext(worker, { URL, Request, caches: { open: async () => cache },
    self: { registration: { scope }, addEventListener: (key: string, fn: (e: any) => void) => { handlers[key] = fn; } } });
  let pending: Promise<unknown> | undefined;
  handlers.install({ waitUntil(p: Promise<unknown>) { pending = p; } });
  await pending;
  assert.deepEqual(precachedPaths(), files.filter(file => file !== 'sw.js').map(file => file === 'index.html' ? '' : file).sort());
  for (const path of ['?token=x', 'private', '../other/', 'index.html?invite=x']) {
    handlers.fetch({ request: new Request(new URL(path, scope)), respondWith() { assert.fail('cached private URL'); } });
  }
  handlers.fetch({ request: new Request(scope + '#pair=fixture'), respondWith(p: Promise<unknown>) { pending = p; } });
  await pending;
  assert.deepEqual(hits, [scope]);
  function precachedPaths() { return Array.from(precache, item => item.url.slice(scope.length)).sort(); }
});
