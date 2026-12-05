import {
  createE2EEClientHandshake, E2EE_SUBPROTOCOL, type E2EEClientHandshake,
  type E2EEClientHandshakeChallenge, type E2EESession,
} from '../src/lib/e2ee';
import type { DeviceEnrollmentResult } from '../src/lib/device-auth';
import type { Pairing } from './pairing';

interface Handlers {
  authenticated(result: DeviceEnrollmentResult): void | Promise<void>;
  ready(): void;
  message(value: Record<string, unknown>): void;
  lost(revoked: boolean): void;
}

export function dial(link: Pairing, handlers: Handlers,
  openSocket = (url: string, protocol: string) => new WebSocket(url, protocol)) {
  const socket = openSocket(link.url, E2EE_SUBPROTOCOL);
  let hello: E2EEClientHandshake | undefined;
  let challenge: E2EEClientHandshakeChallenge | undefined;
  let session: E2EESession | undefined;
  let closed = false;
  let sending = false;
  let receiving = Promise.resolve();
  let frames = 0;
  const timeout = setTimeout(() => fail(), 12000);
  const active = () => !closed && socket.readyState === WebSocket.OPEN;

  function close() {
    closed = true;
    session = undefined;
    hello = undefined;
    challenge = undefined;
    clearTimeout(timeout);
    socket.close();
  }

  function fail(revoked = false) {
    if (closed) return;
    close();
    handlers.lost(revoked);
  }

  socket.onopen = async () => {
    if (!active()) return;
    if (socket.protocol !== E2EE_SUBPROTOCOL) return fail();
    try {
      const created = await createE2EEClientHandshake(link.auth);
      if (!active()) return;
      hello = created;
      socket.send(JSON.stringify(hello.hello));
    } catch { fail(); }
  };
  socket.onmessage = ({ data }) => {
    if (!active()) return;
    if (typeof data !== 'string' || data.length > 1048576 || ++frames > 8) return fail();
    receiving = receiving.then(async () => {
      if (!active()) return;
      if (hello) {
        const next = await hello.complete(JSON.parse(data));
        if (!active()) return;
        hello = undefined;
        challenge = next;
        socket.send(next.finish);
      } else if (challenge) {
        const result = await challenge.complete(data);
        if (!active()) return;
        await handlers.authenticated(result.enrollment);
        if (!active()) return;
        challenge = undefined;
        session = result.session;
        clearTimeout(timeout);
        handlers.ready();
      } else if (session) {
        const plaintext = await session.decrypt(data);
        if (active()) handlers.message(JSON.parse(plaintext));
      } else { fail(); }
    }).catch(() => fail()).finally(() => { frames--; });
  };
  socket.onclose = event => fail(event.code === 4401);
  socket.onerror = () => fail();
  return {
    close,
    send(payload: Record<string, unknown>) {
      if (!active() || !session || sending || socket.bufferedAmount !== 0) return false;
      sending = true;
      void session.encrypt(JSON.stringify(payload)).then(frame => {
        if (active()) socket.send(frame);
      }).catch(() => fail()).finally(() => { sending = false; });
      return true;
    },
  };
}
