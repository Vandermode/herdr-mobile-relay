export interface Target { terminal: string; generation: string }
export interface Session extends Target { name: string; app: string; account?: string; status: string }
export interface Screen extends Target {
  text: string;
  canSend: boolean;
  canInterrupt: boolean;
  desktopRequired?: boolean;
  approval?: { id: string; summary: string };
}

export function isPrompt(value: string) {
  const text = value.trim();
  return !!text && !/^[!/]/u.test(text) && new TextEncoder().encode(value).length <= 8192 &&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replaceAll('\n', ''));
}
type Command = 'powr_send' | 'powr_interrupt' | 'powr_approve';
type Message = Record<string, any>;
type Read = { kind: 'list' | 'screen'; revision: number; since: number };

const messages = new Map([
  ['target_changed', '会话已更换，请重新选择。'],
  ['desktop_required', '请在电脑上完成此操作。'],
  ['already_handled', '这项请求已处理，请查看最新输出。'],
  ['unavailable', '会话暂时不可用，请稍后重新打开。'],
  ['unconfirmed', '电脑未确认操作结果，请先核对最新输出。'],
  ['invalid_request', '电脑未接受此请求。'],
  ['revoked', '设备授权已撤销，请在电脑上重新配对。'],
]);

function sameTarget(a: Target | null, b: Target | null) {
  return !!a && !!b && a.terminal === b.terminal && a.generation === b.generation;
}

function isSession(value: Session) {
  return value && typeof value.terminal === 'string' && /^t[0-9a-z]+$/.test(value.terminal) &&
    typeof value.generation === 'string' && !!value.generation &&
    typeof value.name === 'string' && typeof value.app === 'string' && typeof value.status === 'string' &&
    (value.account === undefined || typeof value.account === 'string');
}

export class SessionView {
  online = false;
  workspace = '';
  sessions: Session[] = [];
  target: Target | null = null;
  screen: Screen | null = null;
  revision = 0;
  notice = '';
  private read: Read | null = null;
  private pending: { id: string; since: number } | null = null;
  private refreshed = 0;

  constructor(
    private send: (message: Message) => boolean,
    private failed: () => void,
    private now = Date.now,
  ) {}

  clearSelection() {
    this.target = null;
    this.screen = null;
    this.revision++;
  }

  disconnect() {
    if (this.pending) this.notice = '连接已断开，操作结果未知。请核对会话后再操作。';
    this.online = false;
    this.workspace = '';
    this.sessions = [];
    this.read = null;
    this.pending = null;
    this.clearSelection();
  }

  connect() {
    this.disconnect();
    this.online = true;
    this.poll();
  }

  select(row: Target) {
    if (!this.online || this.pending || !this.sessions.some(item => sameTarget(item, row))) return;
    this.clearSelection();
    this.target = { terminal: row.terminal, generation: row.generation };
    this.notice = '';
    if (!this.read) this.request('screen');
  }

  get busy() { return this.pending !== null; }

  private request(kind: Read['kind']) {
    this.read = { kind, revision: this.revision, since: this.now() };
    const payload = kind === 'list' ? { type: 'powr_list' } : { type: 'powr_open', ...this.target };
    if (!this.send(payload)) this.failed();
  }

  poll() {
    if (!this.online) return;
    const since = this.pending?.since ?? this.read?.since;
    if (since !== undefined) {
      if (this.now() - since > 10000) this.failed();
      return;
    }
    this.request('list');
  }

  receive(message: Message) {
    if (!this.online || !message || typeof message !== 'object') return;
    if (message.type === 'powr_result' && message.requestId) {
      if (message.requestId !== this.pending?.id) return;
      this.pending = null;
      this.screen = null;
      this.revision++;
      this.notice = message.ok === true ? '操作已送达。' : messages.get(message.error) ?? '操作未完成。';
      if (message.error === 'reconnect_required') return this.failed();
      if (message.error === 'target_changed' || message.error === 'unavailable') this.clearSelection();
      this.poll();
      return;
    }
    const read = this.read;
    if (!read) return;
    if (message.type === 'powr_result' && message.ok === false) {
      this.read = null;
      if (read.revision !== this.revision && this.target) return this.request('screen');
      this.clearSelection();
      this.notice = messages.get(message.error) ?? '读取失败，请稍后重试。';
      if (read.kind === 'list') this.sessions = [];
      return;
    }
    if (read.kind === 'list' && message.type === 'powr_list') {
      if (typeof message.workspace !== 'string' || !Array.isArray(message.sessions) ||
          !message.sessions.every(isSession)) return this.failed();
      this.read = null;
      const moved = this.workspace !== '' && this.workspace !== message.workspace;
      this.workspace = message.workspace;
      this.sessions = message.sessions;
      if (this.target && (moved || !this.sessions.some(row => sameTarget(this.target, row)))) {
        this.clearSelection();
        this.notice = messages.get('target_changed')!;
      }
      if (this.target) this.request('screen');
      return;
    }
    if (read.kind !== 'screen' || message.type !== 'powr_screen') return;
    this.read = null;
    if (read.revision !== this.revision) {
      if (this.target) this.request('screen');
      return;
    }
    if (!sameTarget(this.target, message as Target)) {
      this.clearSelection();
      this.notice = messages.get('target_changed')!;
      return;
    }
    if (typeof message.text !== 'string' || typeof message.canSend !== 'boolean' ||
        typeof message.canInterrupt !== 'boolean' || (message.approval != null &&
        (typeof message.approval.id !== 'string' || !message.approval.id ||
        typeof message.approval.summary !== 'string'))) return this.failed();
    this.screen = message as Screen;
    this.refreshed = this.now();
  }

  mutate(command: Command, fields: { text?: string; approvalId?: string; decision?: string } = {}) {
    const screen = this.screen;
    if (!this.online || this.pending || !screen || !sameTarget(this.target, screen)) return false;
    if (this.now() - this.refreshed > 6000) {
      this.notice = '正在刷新输出，请核对后再操作。';
      this.poll();
      return false;
    }
    let args: Message = {};
    switch (command) {
      case 'powr_send':
        if (!screen.canSend || typeof fields.text !== 'string' || !isPrompt(fields.text)) return false;
        args = { text: fields.text };
        break;
      case 'powr_interrupt':
        if (!screen.canInterrupt) return false;
        break;
      case 'powr_approve':
        if (!screen.approval || screen.approval.id !== fields.approvalId ||
            !['allow-once', 'deny'].includes(fields.decision ?? '')) return false;
        args = { approvalId: fields.approvalId, decision: fields.decision };
        break;
      default: return false;
    }
    const requestId = crypto.randomUUID();
    this.pending = { id: requestId, since: this.now() };
    this.notice = '正在等待电脑确认…';
    if (!this.send({ type: command, ...this.target, ...args, requestId })) {
      this.failed();
      return false;
    }
    return true;
  }
}
