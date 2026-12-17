const $ = (id) => document.getElementById(id);
const project = $('project');
const buttons = document.querySelectorAll('[data-mode]');
const states = {
  approvalPending: ['承認・回答待ち', 'pending'],
  handoffPending: ['引き継ぎ待ち', 'pending'],
  running: ['実行中', 'busy'],
  backgroundRunning: ['バックグラウンド', 'busy'],
  idle: ['待機中', 'idle'],
};
const providers = { codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity' };
let current = { rows: [], projects: {}, integrations: {} };
let mode = 'all';
let request = 0;
let syncing = false;
let lastScope;
let projectList = [];

function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}

const linked = location.hostname.endsWith('.localhost');
const encode = (value) => new TextEncoder().encode(value);

class StaleTabError extends Error {}
const REOPEN_MESSAGE =
  'VS Codeの地球儀ボタンでWebUIを開き直してください。接続の合言葉が無いか、期限が切れています。';

async function fetchWithStaleTabCheck(path, options) {
  const response = await fetch(path, options);
  if (linked && response.status === 403) {
    const data = await response.json();
    if (data.reopen) throw new StaleTabError(data.error);
    throw new Error('Access denied');
  }
  return response;
}

let session;
async function connect() {
  const { client, secret } = await window.missionConnect.connect();
  const key = await crypto.subtle.importKey(
    'raw',
    encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return { client, key };
}

let tag;
let selected;
const drafts = new Map();
const performing = new Set();
let visible = [];

let instance;
async function sign(text) {
  const bytes = await crypto.subtle.sign('HMAC', session.key, encode(text));
  return Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join('');
}
async function owner() {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const response = await fetchWithStaleTabCheck('/health?nonce=' + nonce, {
    redirect: 'error',
    headers: { 'X-Mission-Client': session.client },
    signal: AbortSignal.timeout(3000),
  });
  if (response.status === 401) throw new window.missionConnect.UnauthorizedError('Key rejected');
  const id = response.headers.get('X-Mission-Instance');
  if (!response.ok || !/^[a-f0-9]{32}$/.test(id)) return;
  if ((await response.json()) === (await sign('owner:' + id + ':' + nonce))) return id;
}
async function apiRequest(path, payload, retry = true) {
  try {
    const headers = { 'X-Mission-Control': '1' };
    const method = payload ? 'POST' : 'GET';
    const body = payload ? JSON.stringify(payload) : undefined;
    if (body) headers['Content-Type'] = 'application/json';
    if (linked) {
      session ??= await connect();
      headers['X-Mission-Client'] = session.client;
      if (!instance || payload) instance = await owner();
      if (!instance) return { error: '拡張の地球儀ボタンからWebUIを開き直してください。' };
      const nonce = Date.now() + '.' + crypto.randomUUID();
      const signature = await sign([instance, nonce, method, path, body].join('\n'));
      headers.Authorization = 'MC ' + nonce + '.' + signature;
    }
    if (path === '/api/sessions' && tag) headers['If-None-Match'] = tag;
    const response = await fetchWithStaleTabCheck(path, {
      headers,
      method,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(payload ? 125000 : 12000),
    });
    if (response.status === 304) return null;
    if (response.status === 401 && linked && retry && !payload) {
      instance = undefined;
      return apiRequest(path, undefined, false);
    }
    if (response.status === 401) {
      // 保存済みの接続が拒否された。読み直しても直らないので、消して開き直しを案内する
      if (linked) {
        window.missionConnect.forget();
        session = undefined;
        return { error: REOPEN_MESSAGE, reopen: true };
      }
      return { error: '拡張のMission Controlで地球儀ボタンを押して接続してください。' };
    }
    const value = await response.json();
    if (path === '/api/sessions') tag = response.headers.get('etag');
    return value;
  } catch (error) {
    if (error instanceof StaleTabError) return { error: error.message, reopen: true };
    if (error instanceof window.missionConnect.UnauthorizedError) {
      window.missionConnect.forget();
      session = undefined;
      return { error: REOPEN_MESSAGE, reopen: true };
    }
    return {
      unreachable: linked && !payload,
      error: payload
        ? '操作結果を確認できません。再送前に拡張で確認してください。'
        : '拡張との接続を確認しています。',
    };
  }
}

function destination(row) {
  return [row.project, row.folder, row.branch].filter(Boolean).join(' / ');
}

// 拡張のworkHistoryRecorderと同じくブランチの番号を優先する。外部リンクには使わない。
function issueLabel(row) {
  const match = /^[a-z]+\/(\d{1,7})\//i.exec(row.branch) ?? /#(\d{1,7})(?!\d)/.exec(row.title);
  return Number(match?.[1]) > 0 ? '#' + Number(match[1]) : '';
}

function hasReply(row) {
  return row.activity === 'idle' && row.unread && !row.handoffKept && !row.taskManaged;
}

function priority(row) {
  if (row.handoffKept) return 4;
  if (states[row.activity][1] === 'pending') return 0;
  if (hasReply(row)) return 1;
  if (states[row.activity][1] === 'busy') return 2;
  return 3;
}

function stateLabel(row) {
  if (row.handoffKept) return ['引き継ぎ元', 'idle'];
  if (hasReply(row)) return ['未読の返事', 'unread'];
  return states[row.activity];
}

const clock = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' });
function outputTime(row) {
  if (!row.changed) return '—';
  const time = new Date(row.changed);
  if (Number.isNaN(time.getTime())) return '—';
  return time.toDateString() === new Date().toDateString()
    ? clock.format(time)
    : time.getMonth() + 1 + '/' + time.getDate() + ' ' + clock.format(time);
}

// 検索で隠れただけの会話は除き、再接続後も元の送信先がない下書きを残す。
function syncDraftRecovery() {
  const recovery = $('recovery');
  const missing = new Map(drafts);
  if (current.connected && !current.error) {
    for (const row of current.rows) {
      if (!row.handoffKept) missing.delete(row.id);
    }
  }
  const count = missing.size;
  // 再試行や別の送信完了で、コピー中の選択範囲を消さない。
  for (const draft of recovery.querySelectorAll('.draft')) {
    if (!missing.delete(draft.dataset.id)) draft.remove();
  }
  recovery.hidden = !count;
  if (!count) return;
  if (missing.size) recovery.open = true;
  $('draftCount').textContent = '未送信の下書き（' + count + '件）';
  for (const [id, { recipient, text }] of missing) {
    const draft = element('div', '', 'draft');
    draft.dataset.id = id;
    const field = element('textarea');
    field.readOnly = true;
    field.value = text;
    const label = element('label', recipient);
    label.append(field);
    const copy = element('button', 'コピー');
    copy.setAttribute('aria-label', recipient + 'の下書きをコピー');
    const status = element('small');
    status.setAttribute('role', 'status');
    copy.onclick = async () => {
      try {
        await globalThis.navigator.clipboard.writeText(text);
        status.textContent = 'コピーしました';
      } catch {
        field.focus();
        field.select();
        status.textContent = '選択した文章を手動でコピーしてください。';
      }
    };
    draft.append(label, copy, status);
    recovery.append(draft);
  }
}

function select(row, focus = false) {
  const previous = selected;
  selected = row;
  const changed = previous?.id !== row?.id || previous?.handoffKept !== row?.handoffKept;
  if (changed) {
    $('more').open = false;
    $('message').value = drafts.get(row?.id)?.text ?? '';
    $('response').hidden = $('feedback').hidden = true;
    $('response').replaceChildren();
    if ($('confirm').open) $('confirm').close('cancel');
  }
  for (const button of $('sessions').children) {
    const match = button.dataset.id === row?.id;
    button.setAttribute('aria-pressed', String(match));
    button.tabIndex = match || (!row && button === $('sessions').firstElementChild) ? 0 : -1;
    if (focus && match) button.focus();
  }
  if (!row) {
    $('access').textContent = '';
    $('tools').hidden = true;
    $('detail').hidden = !$('recovery').hidden;
    if ($('detail').hidden) return;
    $('detail').replaceChildren(
      element('p', '一覧から会話を選ぶと、状態や直近の出力を確認できます。', 'empty'),
    );
    return;
  }
  const [label, group] = stateLabel(row);
  $('detail').hidden = false;
  const detail = element('div', '', changed ? 'enter' : '');
  const meta = element('div', '', 'meta');
  meta.append(element('span', label, 'status ' + group), element('small', providers[row.provider]));
  if (row.taskManaged) meta.append(element('small', '子タスク'));
  detail.append(meta, element('h3', row.title), element('small', destination(row), 'place'));
  if (row.purpose) detail.append(element('p', row.purpose));
  if (row.output) {
    const output = element('div', '', 'output');
    output.append(element('small', '直近の出力　' + outputTime(row)), element('p', row.output));
    detail.append(output);
  }
  if (row.reportAt)
    detail.append(element('small', 'HTML報告　' + new Date(row.reportAt).toLocaleString('ja-JP')));
  const metrics = [
    row.model,
    Number.isFinite(row.tokens) && row.tokens.toLocaleString('ja-JP') + 'トークン',
    Number.isFinite(row.cost) && '推定 $' + row.cost.toFixed(3),
  ].filter(Boolean);
  if (metrics.length) detail.append(element('small', metrics.join('　·　'), 'usage'));
  $('detail').replaceChildren(detail);
  $('tools').hidden = !current.connected || row.provider === 'antigravity';
  $('access').textContent = $('tools').hidden
    ? '閲覧のみ'
    : row.handoffKept
      ? '引き継ぎ元'
      : '操作可能';
  $('compose').hidden = $('more').hidden = Boolean(row.handoffKept);
  $('recipient').textContent =
    '送信先　' + [row.project, row.folder, issueLabel(row), row.title].filter(Boolean).join(' / ');
  if (
    changed ||
    previous?.activity !== row.activity ||
    previous?.loop !== row.loop ||
    previous?.unread !== row.unread ||
    !$('actions').childElementCount
  )
    showActions(row);
  lock();
}

function lock() {
  for (const button of $('tools').querySelectorAll('button'))
    button.disabled = performing.has(selected?.id);
}
function approvalContent(item) {
  const content = element('div', '', 'approval');
  content.append(
    element('strong', item.title),
    element('small', '依頼ID　' + item.requestId),
    element('p', item.kind === 'applyPatch' && item.paths?.length ? '' : item.detail),
  );
  if (item.paths?.length) {
    content.append(element('small', '対象ファイル'));
    for (const path of item.paths) content.append(element('code', path));
  }
  return content;
}

function action(label, kind, data = {}, confirm = false, approval) {
  const button = element('button', label);
  const id = selected.id;
  button.onclick = () => {
    if (id !== selected?.id || performing.has(id)) return;
    if (!confirm) return run(kind, data);
    const dialog = $('confirm');
    $('question').textContent = approval
      ? 'この依頼を' + label + 'しますか？'
      : label + 'を実行しますか？';
    $('approval').hidden = !approval;
    $('approval').replaceChildren();
    if (approval) $('approval').append(approvalContent(approval));
    $('subject').textContent = destination(selected) + ' / ' + selected.title;
    $('name').hidden = kind !== 'rename';
    $('name').value = selected.title;
    $('accept').textContent = label;
    dialog.returnValue = 'cancel';
    dialog.onclose = () => {
      if (id === selected?.id && dialog.returnValue === 'ok')
        run(kind, kind === 'rename' ? { name: $('name').value } : data);
    };
    dialog.showModal();
    dialog.scrollTop = 0;
    $('approval').scrollTop = 0;
    if (kind === 'rename') $('name').select();
  };
  return button;
}
function showActions(row) {
  const area = $('actions');
  const secondary = $('secondary');
  area.replaceChildren();
  secondary.replaceChildren();
  if (row.handoffKept) {
    area.append(action('直近の会話', 'recentTurns'), action('VS Codeで開く', 'open'));
    return;
  }
  if (row.activity === 'approvalPending') area.append(action('承認内容を見る', 'approvalDetail'));
  if (row.activity === 'handoffPending') area.append(action('引き継ぎを確認', 'handoffDetail'));
  area.append(action('直近の会話', 'recentTurns'), action('VS Codeで開く', 'open'));
  if (hasReply(row)) area.append(action('既読にする', 'markRead'));
  secondary.append(action('送信待ち', 'queuedMessages'), action('モデル設定', 'sessionSettings'));
  if (row.loop)
    area.append(
      row.loop === 'paused'
        ? action('ループ再開', 'resumeLoop', {}, true)
        : action('ループ停止', 'pauseLoop'),
    );
  if (row.activity !== 'idle') area.append(action('中断', 'interrupt', {}, true));
  else secondary.append(action('分岐', 'fork', {}, true), action('引き継ぎ', 'handoff', {}, true));
  secondary.append(
    action('名前変更', 'rename', {}, true),
    action('ピン留め', 'pin'),
    action('ピン解除', 'unpin'),
  );
}
function showResult(kind, result) {
  const box = $('response');
  box.replaceChildren();
  box.hidden = false;
  const close = element('button', '閉じる');
  close.onclick = () => {
    box.hidden = true;
    box.replaceChildren();
  };
  box.append(close);
  const line = (title, text) => box.append(element('strong', title), element('p', text));
  if (kind === 'recentTurns') {
    for (const turn of result.turns ?? [])
      line(
        turn.title ||
          ({ user: 'あなた', agent: 'AI', assistant: 'AI', tool: 'ツール', diff: '差分' }[
            turn.role
          ] ??
            turn.role),
        turn.text + (turn.truncated ? '…' : ''),
      );
    if (!result.turns?.length) line('会話', 'まだ発言がありません。');
    box.scrollTop = box.scrollHeight;
  } else if (kind === 'queuedMessages') {
    for (const [index, item] of (result.queued ?? []).entries()) {
      line('送信待ち', item.text);
      box.append(action('送信を取り消す', 'cancelQueued', { index, queuedId: item.id }, true));
    }
    if (!result.queued?.length) line('送信待ち', 'ありません');
  } else if (result.settings) {
    const settings = result.settings;
    line('現在のモデル', [settings.model || '既定', settings.effort].filter(Boolean).join(' / '));
    if (!settings.editable) return;
    const choices = (title, setting, options) => {
      if (!options.length) return;
      const select = element('select');
      select.setAttribute('aria-label', title);
      for (const [value, name] of options) select.add(new Option(name, value));
      select.value = settings[setting];
      const change = { setting, value: select.value };
      select.onchange = () => {
        change.value = select.value;
      };
      box.append(select, action(title + 'を変更', 'changeSetting', change, true), element('br'));
    };
    choices(
      'モデル',
      'model',
      settings.models.map((model) => [model.slug, model.label]),
    );
    const model = settings.models.find((model) => model.slug === settings.model);
    if (model?.efforts.length)
      choices(
        '推論',
        'effort',
        model.efforts.map((e) => [e, e || '既定']),
      );
    for (const [key, name] of [
      ['planMode', 'プラン'],
      ['fastMode', '高速'],
    ]) {
      if (typeof settings[key] === 'boolean')
        box.append(
          action(
            name + 'モードを' + (settings[key] ? 'オフ' : 'オン'),
            'changeSetting',
            { setting: key, value: !settings[key] },
            true,
          ),
        );
    }
  } else if (kind === 'approvalDetail') {
    for (const item of result.approvals ?? []) {
      const card = approvalContent(item);
      // Claudeのファイル変更はdetailにパスが入る。Codexのdetailは変更理由。
      const missingTarget =
        (item.kind === 'fileChange' || item.kind === 'applyPatch') &&
        !item.paths?.length &&
        !(item.kind === 'fileChange' && selected.provider === 'claude' && item.detail?.trim());
      if (missingTarget) {
        card.append(
          element(
            'p',
            '対象ファイルを取得できません。「承認内容を見る」を押し直すか、VS Codeで確認してください。',
          ),
        );
      } else if (item.decidable) {
        for (const [label, decision] of [
          ['今回だけ承認', 'accept'],
          ['拒否', 'decline'],
        ]) {
          card.append(
            action(
              label,
              'approvalDecision',
              { approvalRequestId: item.requestId, decision },
              true,
              item,
            ),
          );
        }
      } else {
        card.append(element('p', item.answerBlockedReason || 'VS Codeで開いて回答してください。'));
      }
      box.append(card);
    }
    if (!result.approvals?.length) line('承認待ち', 'ありません');
  } else if (kind === 'handoffDetail' && result.handoff) {
    const item = result.handoff;
    line(item.trigger, [item.model, item.effort, ...item.reasons].filter(Boolean).join('\n'));
    for (const [label, decision] of [
      ['続行', 'proceed'],
      ['中止', 'cancel'],
    ])
      box.append(
        action(label, 'handoffDecision', { handoffRequestId: item.requestId, decision }, true),
      );
  } else box.hidden = true;
}
async function run(kind, data = {}) {
  const row = selected;
  if (!row || !current.connected || performing.has(row.id)) return;
  if ($('tools').hidden || (row.handoffKept && !['open', 'recentTurns'].includes(kind))) return;
  performing.add(row.id);
  lock();
  const feedback = $('feedback');
  feedback.hidden = false;
  feedback.className = '';
  feedback.textContent = '処理中…';
  try {
    const result = await apiRequest('/api/control', { id: row.id, action: kind, ...data });
    if (result.ok && kind === 'send' && drafts.get(row.id)?.text === data.text) {
      drafts.delete(row.id);
      syncDraftRecovery();
      if (!selected) select(undefined);
      if (selected?.id === row.id) $('message').value = '';
    }
    if (selected?.id !== row.id || selected.handoffKept !== row.handoffKept) return;
    feedback.className = result.ok ? '' : 'error';
    feedback.textContent = result.ok
      ? '操作を受け付けました。'
      : result.error || '操作できませんでした。';
    if (result.ok) {
      showResult(kind, result);
      if (!$('response').hidden) $('response').scrollIntoView({ block: 'nearest' });
    }
  } finally {
    performing.delete(row.id);
    lock();
  }
}

function openConversation(row) {
  select(row, true);
  if (matchMedia('(max-width: 975px)').matches) {
    const inspector = document.querySelector('.inspector');
    inspector.focus({ preventScroll: true });
    inspector.scrollIntoView({ block: 'start' });
  }
}

let initialSelection = true;
function render() {
  const query = $('query').value.trim().toLowerCase();
  const rows = current.rows.filter(
    (row) =>
      (!project.value || row.project === project.value) &&
      (!$('agent').value || row.provider === $('agent').value) &&
      (/^#\d+$/.test(query)
        ? issueLabel(row) === query
        : [
            row.title,
            destination(row),
            row.model,
            providers[row.provider],
            row.purpose,
            row.output,
          ].some((value) => value?.toLowerCase().includes(query))),
  );
  const matches = (row, key) => key === 'all' || stateLabel(row)[1] === key;
  const filtered = Boolean(query || project.value || $('agent').value);
  const counts = {};
  for (const button of buttons) {
    const key = button.dataset.mode;
    button.setAttribute('aria-pressed', String(key === mode));
    counts[key] = rows.filter((row) => matches(row, key)).length;
    const count = button.querySelector('b');
    count.textContent = current.error ? '–' : counts[key];
    if (filtered && !current.error) {
      const total = current.rows.filter((row) => matches(row, key)).length;
      count.append(element('small', '全' + total + '件'));
    }
  }
  const ratio = 100 / (counts.all || 1);
  let offset = 0;
  for (const key of ['pending', 'unread', 'busy']) {
    const arc = $(key + 'Arc');
    arc.setAttribute('stroke-dasharray', counts[key] * ratio + ' 100');
    arc.setAttribute('stroke-dashoffset', -offset);
    offset += counts[key] * ratio;
  }
  visible = rows.filter((row) => matches(row, mode));
  const list = $('sessions');
  const focused = document.activeElement;
  const existing = new Map([...list.children].map((node) => [node.dataset.id, node]));
  visible.forEach((row, index) => {
    const [label, group] = stateLabel(row);
    const button = existing.get(row.id) || element('button', '', 'row');
    existing.delete(row.id);
    button.dataset.id = row.id;
    const subtitle = destination(row);
    const number = issueLabel(row);
    const time = outputTime(row);
    const preview = row.output || row.purpose || '出力待ち';
    const signature = JSON.stringify([
      row.title,
      subtitle,
      label,
      preview,
      time,
      row.handoffKept,
      row.taskManaged,
      row.unread,
    ]);
    if (button.dataset.signature !== signature) {
      const info = element('span', '', 'summary');
      const title = element('strong', row.title);
      if (number && row.title.match(/#\d+/g)?.includes(number) !== true)
        title.prepend(element('em', number));
      info.append(title, element('small', preview));
      const place = element('span');
      place.append(element('span', row.project), element('small', row.folder || row.branch));
      const agent = element('span', providers[row.provider], 'agent');
      agent.append(element('small', time));
      const status = element('span', label, 'status ' + group);
      if (row.taskManaged) status.append(element('small', '子タスク'));
      button.title = row.title + '\n' + subtitle + '\n' + preview;
      button.replaceChildren(status, info, place, agent);
      if (button.dataset.signature && !matchMedia('(prefers-reduced-motion: reduce)').matches)
        button.animate?.([{ opacity: 0.4 }, { opacity: 1 }], {
          duration: 350,
        });
      button.dataset.signature = signature;
    }
    if (list.children[index] !== button) list.insertBefore(button, list.children[index] ?? null);
    button.onclick = () => openConversation(row);
  });
  for (const node of existing.values()) node.remove();
  // insertBeforeで移動した行はフォーカスが外れ、上下キーが効かなくなる。
  if (focused?.parentElement === list && document.activeElement !== focused)
    focused.focus({ preventScroll: true });
  $('empty').hidden = visible.length > 0;
  $('empty').textContent =
    current.error ||
    (!current.windows
      ? 'VS Codeで会話を開いてください。'
      : '該当する会話はありません。絞り込みを変更してください。');
  $('count').textContent = visible.length + '件表示';
  const next = visible.find((row) => row.id === selected?.id);
  select(next ?? (initialSelection ? visible[0] : undefined));
  if (visible.length) initialSelection = false;
}
function renderForge() {
  const links = current.integrations.forge;
  const nav = $('forge');
  if (links === null) {
    nav.textContent = 'FORGE_REPOSITORIESの設定を確認してください';
    return;
  }
  const forge = links && Object.hasOwn(links, project.value) ? links[project.value] : null;
  if (forge && nav.firstElementChild?.href === forge.issues) return;
  nav.replaceChildren();
  if (!forge) return;
  for (const [label, href] of [
    ['Issue', forge.issues],
    [forge.name === 'GitHub' ? 'PR' : 'MR', forge.reviews],
  ]) {
    const a = element('a', forge.name + ' ' + label);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    nav.append(a);
  }
}

async function refreshNotes(force = false) {
  renderForge();
  $('dock').hidden = !current.integrations.notedock;
  if ($('dock').hidden) return;
  const id = Object.hasOwn(current.projects, project.value)
    ? current.projects[project.value]
    : null;
  const scope = JSON.stringify([project.value, id]);
  if (!force && lastScope === scope) return;
  lastScope = scope;
  const sequence = ++request;
  $('auth').textContent = '';
  $('scope').textContent = id ? project.value + 'のノート・更新順' : 'すべてのノート・更新順';
  const panel = $('notes');
  if (project.value && !id) {
    $('scope').textContent = project.value;
    panel.replaceChildren(
      element(
        'p',
        'このプロジェクトのNoteDock IDを.envのNOTEDOCK_PROJECTSに登録してください。',
        'empty',
      ),
    );
    return;
  }
  panel.replaceChildren(element('p', '取得中…', 'empty'));
  const result = await apiRequest('/api/notes' + (id ? '?project=' + id : ''));
  if (sequence !== request) return;
  if (result.error) {
    panel.replaceChildren(element('p', result.error, 'empty'));
    return;
  }
  $('auth').textContent = result.guest ? 'ゲスト' : '認証済み';
  if (!result.items.length) {
    panel.replaceChildren(element('p', '閲覧できるノートはありません', 'empty'));
    return;
  }
  panel.replaceChildren(
    ...result.items.map((note) => {
      const link = element('a');
      link.href = note.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.append(
        element('strong', note.title || '無題'),
        element(
          'small',
          [note.project, new Date(note.updated).toLocaleString('ja-JP')]
            .filter(Boolean)
            .join('  /  '),
        ),
      );
      return link;
    }),
  );
}

let timer;
let failures = 0;
const failuresBeforeSlowRetry = 4; // 配信担当が交代する約10秒間は通常の間隔で再試行する。
async function refresh(force = false) {
  if (syncing || document.hidden || current.reopen) return;
  globalThis.clearTimeout(timer);
  syncing = true;
  if (force) $('reload').disabled = true;
  try {
    const data = await apiRequest('/api/sessions');
    failures = data?.unreachable ? failures + 1 : 0;
    if (failures >= failuresBeforeSlowRetry) {
      data.error +=
        ' ポートを変更した場合は、VS CodeのMission Controlで地球儀ボタンを押してWebUIを開き直してください。';
    }
    $('sync').textContent = data?.error
      ? data.reopen
        ? '更新停止'
        : '再接続中'
      : '最終確認 ' + new Date().toLocaleTimeString('ja-JP');
    if (data === null) {
      if (force) refreshNotes(true);
      return;
    }
    if (data.reopen) $('reload').hidden = true;
    if (data.error) tag = null;
    current = { rows: [], projects: {}, integrations: {}, ...data };
    current.rows.sort((a, b) => priority(a) - priority(b) || (b.changed ?? 0) - (a.changed ?? 0));
    $('connection').className = data.error ? '' : 'online';
    $('connection').textContent = data.error
      ? '未接続'
      : data.connected
        ? '拡張に接続中'
        : '単独起動';
    $('windows').textContent = data.error ? '' : data.windows + 'ウィンドウ';
    const messages = [];
    if (data.pending)
      messages.push(
        '会話以外に' + data.pending + '件の回答待ちがあります。拡張で確認してください。',
      );
    if (data.skipped)
      messages.push(data.skipped + '件のファイルまたは会話を読み取れませんでした。');
    $('notice').hidden = !messages.length;
    $('notice').textContent = messages.join(' ');
    const names = [
      ...new Set(
        [
          ...Object.keys(current.projects),
          ...Object.keys(current.integrations.forge ?? {}),
          ...current.rows.map((row) => row.project),
          project.value,
        ].filter(Boolean),
      ),
    ].sort((a, b) => a.localeCompare(b, 'ja'));
    if (JSON.stringify(names) !== JSON.stringify(projectList)) {
      const value = project.value;
      project.replaceChildren(
        new Option('全プロジェクト', ''),
        ...names.map((name) => new Option(name, name)),
      );
      project.value = value;
      projectList = names;
    }
    syncDraftRecovery();
    render();
    refreshNotes(force);
  } finally {
    syncing = false;
    $('reload').disabled = false;
    if (!document.hidden && !current.reopen) {
      const delay = failures >= failuresBeforeSlowRetry ? 30000 : 5000;
      timer = globalThis.setTimeout(() => refresh(), delay);
    }
  }
}
for (const button of buttons)
  button.onclick = () => {
    mode = button.dataset.mode;
    render();
  };
$('query').oninput = render;
$('agent').onchange = render;
project.onchange = () => {
  render();
  refreshNotes();
};
$('reload').onclick = () => refresh(true);
$('message').oninput = () => {
  if (!selected) return;
  const text = $('message').value;
  if (text.trim()) drafts.set(selected.id, { text, recipient: $('recipient').textContent });
  else drafts.delete(selected.id);
};
$('compose').onsubmit = (event) => {
  event.preventDefault();
  const text = $('message').value;
  if (text.trim()) run('send', { text });
};
document.onkeydown = (event) => {
  if ($('confirm').open || event.isComposing) return;
  if (event.target === $('query') && event.key === 'Enter' && visible.length && !event.repeat) {
    event.preventDefault();
    openConversation(visible[0]);
    return;
  }
  if (event.target === $('message') && (event.ctrlKey || event.metaKey) && event.key === 'Enter')
    $('compose').requestSubmit();
  if (
    event.target.matches('textarea,input,select') ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey
  )
    return;
  if (event.key === '/') {
    event.preventDefault();
    $('query').focus();
  }
  if (
    ['ArrowUp', 'ArrowDown'].includes(event.key) &&
    event.target.matches('#sessions .row') &&
    visible.length
  ) {
    event.preventDefault();
    const index =
      visible.findIndex((row) => row.id === event.target.dataset.id) +
      (event.key === 'ArrowUp' ? -1 : 1);
    select(visible[Math.max(0, Math.min(index, visible.length - 1))], true);
  }
};
document.documentElement.classList.toggle('light', localStorage.getItem('theme') === 'light');
$('theme').onclick = () =>
  localStorage.setItem(
    'theme',
    document.documentElement.classList.toggle('light') ? 'light' : 'dark',
  );
document.addEventListener('visibilitychange', () => {
  if (document.hidden) globalThis.clearTimeout(timer);
  else refresh();
});
refresh();
