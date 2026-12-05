import { E2EE_SUBPROTOCOL } from '../frontend/src/lib/e2ee';
import { dial } from '../frontend/powr/connection';
import { completeEnrollment, decodeCredential, parseInvitation, type Pairing } from '../frontend/powr/pairing';
import { SessionView } from '../frontend/powr/session';

const vault = { service: 'dev.herdr.powr.remote-control', name: 'workspace' };
const invitationPrefix = 'https://vandermode.github.io/herdr-mobile-relay/#pair=';
export function invitation(text: unknown) {
  if (typeof text !== 'string' || text.length > 2200 || !text.startsWith(invitationPrefix))
    throw Error('Use a pairing link copied from the host.');
  return parseInvitation(text.slice(invitationPrefix.indexOf('#')));
}

export type Request = Record<string, unknown>;
export class Controller {
  private socket: ReturnType<typeof dial> | null = null;
  private retry?: ReturnType<typeof setTimeout>;
  private saved: Pairing | null = null;
  private attempt = 0;
  private saving = Promise.resolve();
  private delay = 1;
  private mode = 'Not paired';
  private info = '';
  private model = new SessionView(m => this.socket?.send(m) ?? false, () => this.lost(false));

  async start() {
    try {
      this.saved = decodeCredential(await Bun.secrets.get(vault));
      if (this.saved) this.connect(this.saved);
    } catch { this.mode = 'Device credential store unavailable'; }
  }
  private reset() {
    this.attempt++;
    clearTimeout(this.retry);
    this.socket?.close();
    this.socket = null;
    this.model.disconnect();
  }
  close() { this.reset(); this.saved = null; }
  private lost(revoked: boolean) {
    this.reset();
    this.mode = revoked ? 'New invitation required' : 'Disconnected';
    if (!revoked && this.saved) {
      this.retry = setTimeout(() => { if (this.saved) this.connect(this.saved); }, this.delay * 1000);
      this.delay = Math.min(30, this.delay * 2);
    }
  }
  private connect(link: Pairing) {
    this.reset();
    const attempt = this.attempt;
    this.mode = 'Connecting';
    this.info = '';
    try {
      this.socket = dial(link, {
        authenticated: async result => {
          const {pair, encoded} = completeEnrollment(link, result);
          if (link.auth.kind === 'invitation') {
            const save = this.saving.then(async () => {
              if (attempt === this.attempt) await Bun.secrets.set({...vault, value: encoded, persist: 'local'});
            });
            this.saving = save.catch(() => {});
            try { await save; }
            catch { this.info = 'Could not save this device credential.'; throw Error('vault'); }
          }
          if (attempt === this.attempt) this.saved = pair;
        },
        ready: () => { this.delay = 1; this.mode = 'Connected'; this.model.connect(); },
        message: value => {
          if (value.type === 'powr_result' && value.error === 'revoked') this.lost(true);
          else this.model.receive(value);
        },
        lost: revoked => { if (attempt === this.attempt) this.lost(revoked); },
      }, (url, protocol) => {
        if (protocol !== E2EE_SUBPROTOCOL) throw Error('protocol');
        return new WebSocket(url, {protocols:[protocol], headers:{Origin:'herdr://remote-control'}} as any);
      });
    } catch { this.lost(false); }
  }
  tick() { this.model.poll(); }
  snapshot() {
    const m = this.model;
    return { status:this.mode, online:m.online, workspace:m.workspace, workspaceName:m.workspaceName, revision:m.revision,
      sessions:m.sessions, target:m.target, screen:m.screen, busy:m.busy, notice:this.info || m.notice };
  }
  async command(req: Request) {
    const m = this.model;
    switch (req.op) {
      case 'state': return;
      case 'pair':
        try { const link = invitation(req.link); this.saved = null; this.connect(link); }
        catch { this.info = 'Copy a valid pairing link from the host.'; }
        return;
      case 'reconnect': if (this.saved && !m.online && this.mode !== 'Connecting') this.connect(this.saved); return;
    }
    if (!m.online || req.revision !== m.revision || m.busy) return;
    if (req.op === 'open') {
      const row = m.sessions.find(s => s.terminal === req.terminal && s.generation === req.generation);
      if (row) m.select(row);
      return;
    }
    if (!m.target || req.terminal !== m.target.terminal || req.generation !== m.target.generation) return;
    if (req.op === 'back') { m.clearSelection(); m.poll(); }
    if (req.op === 'send' && typeof req.text === 'string') return m.mutate('powr_send', {text:req.text});
    if (req.op === 'interrupt') return m.mutate('powr_interrupt');
    if (req.op === 'approve' && typeof req.approvalId === 'string' && typeof req.decision === 'string')
      return m.mutate('powr_approve', {approvalId:req.approvalId, decision:req.decision});
  }
}
