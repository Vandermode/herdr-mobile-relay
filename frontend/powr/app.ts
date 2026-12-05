import { authenticate, parseInvitation, readCredential, type Pairing } from './pairing';
import { dial } from './connection';
import { isPrompt, SessionView, type Session } from './session';

function element<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id)! as T;
}
const button = (id: string) => element<HTMLButtonElement>(id);
function text(id: string, value: string) {
  const node = element(id);
  if (node.textContent !== value) node.textContent = value;
}

const appNames = new Map([['codex', 'Codex'], ['claude', 'Claude Code'], ['agy', 'Antigravity']]);
const statuses = new Map([['idle', 'Idle'], ['working', 'Working'], ['running', 'Working'],
  ['blocked', 'Needs host'], ['approval', 'Needs approval'], ['starting', 'Starting'], ['unknown', 'Unknown']]);
function about(row: Session) {
  return [appNames.get(row.app) ?? row.app, row.account, row.terminal].filter(Boolean).join(' · ');
}

export function start(hash: string) {
  let pair: Pairing | null = null;
  let socket: ReturnType<typeof dial> | null = null;
  let pairingAllowed = false;
  let revoked = false;
  let status = 'Not paired';
  let issue = '';
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastRows = '';
  let lastApproval = '';
  let revision = -1;
  let loaded = false;
  const draft = element<HTMLTextAreaElement>('draft');
  const model = new SessionView(payload => socket?.send(payload) ?? false, () => lost());

  function drawRows() {
    const rows = JSON.stringify(model.sessions);
    if (rows === lastRows) return;
    lastRows = rows;
    const list = element('sessions');
    list.replaceChildren();
    for (const row of model.sessions) {
      const li = document.createElement('li');
      const item = document.createElement('button');
      item.className = 'session';
      for (const [cls, value] of [['row-title', row.name || row.terminal], ['row-meta', about(row)],
        ['status', statuses.get(row.status) ?? row.status]]) {
        const span = document.createElement('span');
        span.className = cls;
        span.textContent = value;
        item.append(span);
      }
      item.onclick = () => { model.select(row); render(); element('session-name').focus(); };
      li.append(item);
      list.append(li);
    }
  }

  function drawApproval() {
    const approval = model.screen?.approval;
    element('approval').hidden = !approval;
    const signature = JSON.stringify(approval ?? null);
    if (signature !== lastApproval) {
      lastApproval = signature;
      const decisions = element('decisions');
      decisions.replaceChildren();
      text('summary', approval?.summary ?? '');
      if (approval) {
        for (const [value, label] of [['allow-once', 'Allow once'], ['deny', 'Deny']]) {
          const action = document.createElement('button');
          action.textContent = label;
          if (value === 'allow-once') action.className = 'primary';
          action.onclick = () => {
            model.mutate('powr_approve', { approvalId: approval.id, decision: value });
            render();
          };
          decisions.append(action);
        }
      }
    }
    element('decisions').querySelectorAll('button').forEach(action => { action.disabled = model.busy; });
  }

  function render() {
    if (revision !== model.revision) {
      draft.value = '';
      draft.setCustomValidity('');
      lastApproval = '';
      revision = model.revision;
    }
    const row = model.sessions.find(item => item.terminal === model.target?.terminal &&
      item.generation === model.target.generation);
    text('connection', status);
    element('connection').dataset.online = String(model.online);
    element('pair').hidden = model.online;
    element('inventory').hidden = !model.online || !!row;
    element('detail').hidden = !model.online || !row;
    const invitation = pair?.auth.kind === 'invitation';
    text('pair-heading', issue ? 'Connection status' : invitation ? 'Pair this device' : pair ? 'Workspace connection' : 'Pair a device');
    text('pair-help', issue || (invitation ? 'Confirm that you received this invitation from the workspace owner.' :
      pair ? 'Connecting to the paired workspace.' : 'Open a pairing link from the host, or scan its QR code.'));
    button('connect').hidden = !pair || !!socket || revoked;
    text('connect', invitation ? 'Pair this device' : 'Reconnect');
    text('workspace', model.workspaceName || (model.workspace ? 'Workspace ' + model.workspace : ''));
    text('count', loaded ? model.sessions.length + (model.sessions.length === 1 ? ' session' : ' sessions') : '');
    element('empty').hidden = model.sessions.length !== 0;
    text('empty', loaded ? 'Start a shareable session in this workspace on the host.' : 'Loading sessions…');
    drawRows();
    text('session-name', row?.name || row?.terminal || 'Session');
    text('identity', row ? about(row) : '');
    const pre = element('output');
    const next = model.screen ? model.screen.text || 'Waiting for output.' : row ? 'Loading output…' : '';
    if (pre.textContent !== next) {
      const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
      pre.textContent = next;
      if (atEnd) pre.scrollTop = pre.scrollHeight;
    }
    drawApproval();
    element('composer').hidden = !model.screen?.canSend;
    button('send').disabled = model.busy || !draft.value.trim();
    button('back').disabled = model.busy;
    button('interrupt').hidden = !model.screen?.canInterrupt;
    button('interrupt').disabled = model.busy;
    text('notice', [model.screen?.desktopRequired ? 'Handle this request on the host.' : '', model.notice].filter(Boolean).join(' '));
  }

  function stop() {
    clearTimeout(timer);
    socket?.close();
    socket = null;
    loaded = false;
    model.disconnect();
  }

  function lost(rejected = false) {
    stop();
    revoked = rejected;
    status = 'Disconnected';
    issue = rejected ? 'This device needs a new pairing invitation from the host.' :
      'The workspace is unavailable. Check that the host is online and sharing.';
    if (!document.hidden && !rejected && pair?.auth.kind === 'credential') {
      timer = setTimeout(connect, Math.min(30000, 2000 * 2 ** Math.min(attempts++, 4)));
    }
    render();
  }

  function connect() {
    clearTimeout(timer);
    if (!pair || socket || document.hidden || revoked || !pairingAllowed) return;
    const link = pair;
    status = 'Connecting';
    issue = '';
    try {
      socket = dial(link, {
        authenticated(result) { pair = authenticate(localStorage, link, result); },
        ready() {
          attempts = 0;
          status = 'Connected · encrypted';
          model.connect();
          render();
        },
        message(value) {
          if (value?.type === 'powr_result' && value.error === 'revoked') return lost(true);
          model.receive(value);
          if (value?.type === 'powr_list' && model.online) loaded = true;
          render();
        },
        lost,
      });
    } catch { lost(); }
    render();
  }

  function load(fragment: string) {
    stop();
    model.notice = '';
    pair = null;
    issue = '';
    revoked = false;
    pairingAllowed = !fragment;
    status = 'Not paired';
    try {
      pair = fragment ? parseInvitation(fragment) : readCredential(localStorage);
    } catch {
      issue = fragment ? 'Invalid invitation. Open the complete pairing link from the host.' :
        'Allow this site to store data, then pair again.';
    }
    status = pair?.auth.kind === 'invitation' ? 'Ready to pair' : pair ? 'Disconnected' : 'Not paired';
    render();
    connect();
  }

  button('connect').onclick = () => { pairingAllowed = true; connect(); };
  button('back').onclick = () => {
    model.clearSelection();
    model.notice = '';
    render();
    element('inventory-title').focus();
  };
  draft.oninput = () => { draft.setCustomValidity(''); button('send').disabled = model.busy || !draft.value.trim(); };
  element<HTMLFormElement>('composer').onsubmit = event => {
    event.preventDefault();
    if (!isPrompt(draft.value)) {
      draft.setCustomValidity('Enter up to 8 KB of plain text. Messages cannot start with / or !.');
      draft.reportValidity();
      return;
    }
    if (model.mutate('powr_send', { text: draft.value })) draft.value = '';
    render();
  };
  button('interrupt').onclick = () => { model.mutate('powr_interrupt'); render(); };
  window.addEventListener('hashchange', () => {
    const fragment = location.hash;
    if (!fragment) return;
    history.replaceState(null, '', location.pathname);
    load(fragment);
  });
  function suspend() {
    stop();
    status = pair ? 'Disconnected' : 'Not paired';
    render();
  }
  document.addEventListener('visibilitychange', () => document.hidden ? suspend() : connect());
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', () => connect());
  window.addEventListener('offline', () => { if (socket) lost(); });
  window.addEventListener('online', connect);
  setInterval(() => { if (!document.hidden) model.poll(); }, 2000);
  load(hash);
  if ('serviceWorker' in navigator) void navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
}
