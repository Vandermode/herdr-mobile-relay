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
const statuses = new Map([['idle', '空闲'], ['working', '运行中'], ['running', '运行中'],
  ['blocked', '等待桌面处理'], ['approval', '等待审批'], ['starting', '正在启动'], ['unknown', '状态未知']]);
function about(row: Session) {
  return [appNames.get(row.app) ?? row.app, row.account, row.terminal].filter(Boolean).join(' · ');
}

export function start(hash: string) {
  let pair: Pairing | null = null;
  let socket: ReturnType<typeof dial> | null = null;
  let pairingAllowed = false;
  let revoked = false;
  let status = '未配对';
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
        for (const [value, label] of [['allow-once', '允许一次'], ['deny', '拒绝']]) {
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
    text('pair-heading', issue ? '连接提示' : invitation ? '配对此电脑' : pair ? '电脑连接' : '扫描配对二维码');
    text('pair-help', issue || (invitation ? '请确认此二维码来自你的电脑，再继续配对。' :
      pair ? '正在通过加密连接访问已配对的电脑。' : '在电脑的 Powr 面板中打开手机配对，再用 Android 相机扫描二维码。'));
    button('connect').hidden = !pair || !!socket || revoked;
    text('connect', invitation ? '配对此电脑' : '重新连接');
    text('workspace', model.workspace ? '工作区 ' + model.workspace : '');
    text('count', loaded ? model.sessions.length + ' 个会话' : '');
    element('empty').hidden = model.sessions.length !== 0;
    text('empty', loaded ? '暂无可用会话。请在电脑的此工作区中打开支持的代理。' : '正在读取会话…');
    drawRows();
    text('session-name', row?.name || row?.terminal || '会话');
    text('identity', row ? about(row) : '');
    const pre = element('output');
    const next = model.screen ? model.screen.text || '暂无输出。' : row ? '正在读取输出…' : '';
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
    text('notice', [model.screen?.desktopRequired ? '请在桌面处理此请求。' : '', model.notice].filter(Boolean).join(' '));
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
    status = '已断开';
    issue = rejected ? '配对凭据已失效，请在电脑上生成新的二维码。' :
      '暂时无法连接。请确认电脑已开机，隧道仍在运行。';
    if (!document.hidden && !rejected && pair?.auth.kind === 'credential') {
      timer = setTimeout(connect, Math.min(30000, 2000 * 2 ** Math.min(attempts++, 4)));
    }
    render();
  }

  function connect() {
    clearTimeout(timer);
    if (!pair || socket || document.hidden || revoked || !pairingAllowed) return;
    const link = pair;
    status = '连接中';
    issue = '';
    try {
      socket = dial(link, {
        authenticated(result) { pair = authenticate(localStorage, link, result); },
        ready() {
          attempts = 0;
          status = '已加密连接';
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
    status = '未配对';
    try {
      pair = fragment ? parseInvitation(fragment) : readCredential(localStorage);
    } catch {
      issue = fragment ? '二维码无效。请扫描此电脑生成的完整配对二维码。' :
        '无法读取此浏览器的配对信息。请允许站点保存数据，并重新扫描二维码。';
    }
    status = pair?.auth.kind === 'invitation' ? '等待配对' : pair ? '已断开' : '未配对';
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
      draft.setCustomValidity('请输入 8 KB 以内的纯文本。可使用换行，开头不能是 / 或 !。');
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
    status = pair ? '已断开' : '未配对';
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
