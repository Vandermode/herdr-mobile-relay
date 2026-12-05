import { expect, spyOn, test } from 'bun:test';
import { Controller } from './controller';

test('explicit pairing supersedes a connecting saved endpoint', async () => {
  const sockets: {url:string, closed:boolean}[] = [];
  const original = globalThis.WebSocket;
  const secret = Buffer.alloc(32, 3).toString('base64url');
  const oldURL = 'wss://old-fixture.trycloudflare.com/ws';
  const url = 'wss://new-fixture.trycloudflare.com/ws';
  const store = spyOn(Bun.secrets, 'get').mockResolvedValue(JSON.stringify({
    url:oldURL, id:'fixture-credential', deviceId:'fixture-device', version:1, secret,
  }));
  class PendingSocket {
    closed = false;
    constructor(readonly url:string) { sockets.push(this); }
    close() { this.closed = true; }
  }
  const controller = new Controller();
  try {
    globalThis.WebSocket = PendingSocket as unknown as typeof WebSocket;
    await controller.start();
    expect(controller.snapshot().status).toBe('Connecting');
    const invite = Buffer.from(JSON.stringify({v:1,url,id:'new-invitation',secret})).toString('base64url');
    await controller.command({op:'pair',link:'https://vandermode.github.io/herdr-mobile-relay/#pair='+invite});
    expect(sockets.map(s=>s.url)).toEqual([oldURL,url]);
    expect(sockets[0].closed).toBe(true);
    expect(sockets[1].closed).toBe(false);
    expect(await controller.command({op:'send',revision:-1,text:'offline'})).toBeUndefined();
  } finally {
    controller.close();
    globalThis.WebSocket = original;
    store.mockRestore();
  }
});
