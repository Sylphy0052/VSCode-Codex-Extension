import { REGISTER_CURRENT_ACCOUNT_LABEL } from '../claude/accountStore';
import { CHAT_INPUT_FOCUS_SOURCE } from './chatInputFocusScript';
import { STATE_ICON_PATHS } from './controlPanelIcons';

/**
 * 設定パネルのWebviewで動くスクリプト。
 *
 * テンプレートリテラルの中身なので型検査もlintも効かない。壊れるとパネルが黙って
 * 動かなくなるため、`controlPanelScript.test.ts` で構文だけは機械的に確かめている。
 */
export function controlPanelScript(approvalLevelMetaJson: string): string {
  return `
  const vscode = acquireVsCodeApi();
  ${CHAT_INPUT_FOCUS_SOURCE}
  const el = (id) => document.getElementById(id);
  let models = [];

  // 承認レベル（3段階）の表示名・説明・プロバイダごとの実効値。拡張機能側の
  // src/provider/approvalLevel.ts が唯一の定義元で、ここへは組み立て済みの値が入る
  const APPROVAL_LEVEL_META = ${approvalLevelMetaJson};

  // 空・エラーのアイコンの形（issue #745）。定義元は src/view/controlPanelIcons.ts。
  // SVGの文字列ではなくpathのdだけを受け取り、DOM APIで組む（HTML文字列の流し込みはしない）
  const STATE_ICON_PATHS = ${JSON.stringify(STATE_ICON_PATHS)};

  /**
   * 一覧の「読み込み中」「0件」「取得に失敗」を見分けられる形で描く（issue #745）。
   *
   * 3つとも同じ小さい灰色の1行で出していたため、失敗したのか元から無いのかが
   * 読み取れなかった。組み立てを1か所へ集約し、セクションごとに書式がずれないようにする。
   *
   * 返り値は組み立てた要素。呼び出し側が再試行ボタンなどを足せるようにしている。
   */
  function appendState(container, kind, message) {
    const box = document.createElement('div');
    box.className = 'stateBlock state-' + kind;

    if (kind === 'loading') {
      // 読み込み中は形ではなく動く帯で示す。動きを減らす設定では
      // reducedMotionStyles() が止めるので、帯は止まったまま残る
      const bar = document.createElement('span');
      bar.className = 'stateBar';
      box.appendChild(bar);
    } else {
      box.appendChild(stateIcon(kind));
    }

    const text = document.createElement('span');
    text.className = 'stateText';
    text.textContent = message;
    box.appendChild(text);

    container.appendChild(box);
    return box;
  }

  /** STATE_ICON_PATHS から <svg> を組む。色は currentColor で親の文字色に従う */
  function stateIcon(kind) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.3');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of STATE_ICON_PATHS[kind] || []) {
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    const wrap = document.createElement('span');
    wrap.className = 'stateIcon';
    wrap.appendChild(svg);
    return wrap;
  }

  /**
   * 取得に失敗したときの表示。メッセージに加えて再試行ボタンを出す。
   *
   * どのセクションを読み直すかは、描き込む先の要素idから引く（SECTION_CONTAINERS の逆引き）。
   * 描画関数へsectionIdを配って回ると、渡し忘れた1つだけ再試行できない状態になりうる。
   */
  function appendError(container, message) {
    const box = appendState(container, 'error', message);
    const sectionId = SECTION_OF_CONTAINER[container.id];
    if (!sectionId) return box;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'stateRetry';
    retry.textContent = '再試行';
    retry.addEventListener('click', () => {
      // ホストからの応答は取得が終わってから届くので、押した瞬間の手応えはここで出す。
      // 出さないと、押しても何も変わらないまま数秒エラーが残る
      for (const containerId of SECTION_CONTAINERS[sectionId]) {
        renderLoading(containerId);
      }
      vscode.postMessage({ type: 'retrySection', id: sectionId });
    });
    box.appendChild(retry);
    return box;
  }

  /**
   * 承認レベルの選択と補足を現在の設定に合わせる。
   *
   * 選択肢はラジオボタンの並び（issue #744）。表示名と1行説明はHTML側に入っているので、
   * ここで入れるのはプロバイダごとに変わる「実際に効く値」と、選択中の印だけ。
   *
   * どのレベルとも一致しない設定（承認の詳細で個別に指定した状態）では、どのラジオも
   * 選ばない。以前の <select> では「カスタム」という選択肢を足して表していたが、
   * ラジオでは「どれも選ばれていない」がそのまま同じ意味になる。
   */
  function applyApprovalLevel(groupId, hintId, provider, level) {
    const inputs = el(groupId).querySelectorAll('input[type="radio"]');
    for (const input of inputs) {
      const checked = input.value === level;
      input.checked = checked;
      const effective = input.parentNode.querySelector('.levelOption-effective');
      const meta = APPROVAL_LEVEL_META[input.value];
      if (effective) {
        effective.textContent = checked && meta ? meta.effective[provider] : '';
      }
    }
    // どのレベルにも一致しないとき（承認の詳細で個別に指定された状態）は、
    // どのラジオも選ばれていない状態にして、その旨を下に出す
    el(hintId).textContent = level ? '' : '承認の詳細で個別に指定されています';
  }

  function defaultLabel(value) {
    return value ? '既定: ' + value : '既定 (CLI側に指定なし)';
  }

  function setDefaultLabel(select, value) {
    const opt = select.querySelector('option[value=""]');
    if (opt) opt.textContent = defaultLabel(value);
  }

  function fill(select, values, current, defaultText, labelOf) {
    select.replaceChildren();
    const def = document.createElement('option');
    def.value = '';
    def.textContent = defaultText;
    select.appendChild(def);
    for (const v of values) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = labelOf ? labelOf(v) : v;
      select.appendChild(o);
    }
    // 設定値がカタログに無い場合でも失わないよう選択肢として補う
    if (current !== '' && !values.includes(current)) {
      const o = document.createElement('option');
      o.value = current;
      o.textContent = current + ' (一覧外)';
      select.appendChild(o);
    }
    select.value = current;
  }

  // 折りたたまれたセクションの見出しに出す集計（issue #740）。
  // 何をどう数えるかはホスト側（controlPanelSummaries.ts）が済ませており、ここは
  // 受け取った文字列を置くだけ。まだ読み込んでいないセクションは載ってこないので、
  // 「読んでいないのに0件」と出ることはない
  function applySectionSummaries(summaries) {
    // 集計を出すセクションはHTML側のid="count-*"で決まる。ここを母数にすれば、
    // 集計が消えた（未読込へ戻った）セクションを消し忘れることが無い
    const targets = document.querySelectorAll('.sectionCount');
    for (const target of targets) {
      const sectionId = target.id.slice('count-'.length);
      const summary = summaries && summaries[sectionId];
      target.textContent = summary ? summary : '';
    }
  }

  // 帯（異常のまとめ、issue #741）を押したときの飛び先。applyAlertが最後に受け取った値を持つ
  let alertSectionId = '';
  // 折りたたまれたセクションの中にしか出ていない異常のまとめ（issue #741）。
  // 何を出すか・どれを優先するかの判定はホスト側（controlPanelAlerts.ts）が済ませており、
  // ここは受け取った1件を描くだけ。押すと該当セクションを開いてそこまで運ぶ
  function applyAlert(alert) {
    const banner = el('alertBanner');
    if (!banner) return;
    if (!alert) {
      banner.hidden = true;
      banner.className = '';
      banner.textContent = '';
      // 異常が消えたら飛び先も捨てる（帯は隠れているので押せないが、状態を残さない）
      alertSectionId = '';
      return;
    }
    banner.hidden = false;
    banner.className = alert.severity;
    banner.textContent = alert.message;
    alertSectionId = alert.sectionId;
  }
  function applyUsage(u) {
    const box = el('usage');
    if (!u) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    el('usageLabel').textContent = u.windowLabel;
    el('usagePercent').textContent = u.percent + '%';
    const fill = el('usageFill');
    fill.style.width = Math.min(100, u.percent) + '%';
    fill.className = 'fill' + (u.severity === 'normal' ? '' : ' ' + u.severity);
    const meta = [];
    if (u.windows.length > 0) meta.push(u.windows.join(' / '));
    if (u.resets) meta.push('リセット ' + u.resets);
    if (u.plan) meta.push(u.plan);
    if (u.credits) meta.push('クレジット ' + u.credits);
    if (u.capturedAt) meta.push(u.capturedAt + ' 時点');
    el('usageMeta').textContent = meta.join(' ・ ');
  }

  function mcpBadgeLabel(state) {
    if (state === 'connected') return '接続済み';
    if (state === 'disabled') return '無効';
    return '起動していません';
  }

  function renderMcpServer(cli, server) {
    const row = document.createElement('div');
    row.className = 'mcpServer';

    const head = document.createElement('div');
    head.className = 'mcpServer-head';

    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = server.state !== 'disabled';
    checkbox.addEventListener('change', () => {
      vscode.postMessage({
        type: 'toggleMcp',
        cli: cli,
        name: server.name,
        enabled: checkbox.checked,
      });
    });
    const name = document.createElement('span');
    name.className = 'mcpServer-name';
    name.textContent = server.name;
    label.appendChild(checkbox);
    label.appendChild(name);

    const badge = document.createElement('span');
    badge.className = 'mcpBadge mcpBadge-' + server.state;
    badge.textContent = mcpBadgeLabel(server.state);

    head.appendChild(label);
    head.appendChild(badge);
    row.appendChild(head);

    const bits = [];
    if (server.state === 'connected') {
      bits.push(server.toolCount + '個のツール');
      if (server.version) bits.push('v' + server.version);
    }
    if (server.state === 'unavailable') {
      bits.push(
        server.reason
          ? server.reason
          : '起動状況を確認できませんでした（無効化はされていません）',
      );
    }
    if (bits.length > 0) {
      const meta = document.createElement('div');
      meta.className = 'mcpServer-meta';
      meta.textContent = bits.join(' ・ ');
      row.appendChild(meta);
    }

    return row;
  }

  function renderMcp(cli, elId, snapshot) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'MCPサーバー一覧を取得できませんでした: ' + reason);
      return;
    }

    if (snapshot.servers.length === 0) {
      appendState(container, 'empty', 'MCPサーバーは設定されていません');
      return;
    }

    for (const server of snapshot.servers) {
      container.appendChild(renderMcpServer(cli, server));
    }
  }

  function hookTrustLabel(trust) {
    if (trust === 'trusted') return '信頼済み';
    if (trust === 'untrusted') return '未信頼';
    if (trust === 'modified') return '変更あり(再信頼が必要)';
    if (trust === 'managed') return '管理者設定';
    return '';
  }

  function renderHook(hook) {
    const row = document.createElement('div');
    row.className = 'hookItem';

    const head = document.createElement('div');
    head.className = 'hookItem-head';

    const name = document.createElement('span');
    name.className = 'hookItem-name';
    name.textContent = hook.eventName + (hook.matcher ? ' (' + hook.matcher + ')' : '');
    head.appendChild(name);

    if (hook.trust && hook.trust !== 'unsupported') {
      const badge = document.createElement('span');
      badge.className = 'hookBadge hookBadge-' + hook.trust;
      badge.textContent = hookTrustLabel(hook.trust);
      head.appendChild(badge);
    }

    if (hook.enabled === false) {
      const disabledBadge = document.createElement('span');
      disabledBadge.className = 'hookBadge hookBadge-disabled';
      disabledBadge.textContent = '無効';
      head.appendChild(disabledBadge);
    }

    row.appendChild(head);

    if (hook.command) {
      const command = document.createElement('pre');
      command.className = 'hookItem-command';
      command.textContent = hook.command;
      row.appendChild(command);
    } else {
      const kind = document.createElement('div');
      kind.className = 'hookItem-meta';
      kind.textContent = '種別: ' + hook.handlerType;
      row.appendChild(kind);
    }

    const origin = document.createElement('div');
    origin.className = 'hookItem-meta';
    const originText = ['出どころ: ' + hook.origin];
    if (hook.originDetail) originText.push(hook.originDetail);
    if (hook.pluginId) originText.push('plugin: ' + hook.pluginId);
    origin.textContent = originText.join(' / ');
    row.appendChild(origin);

    if ((hook.trust === 'untrusted' || hook.trust === 'modified') && hook.trustHash) {
      const trustBtn = document.createElement('button');
      trustBtn.type = 'button';
      trustBtn.className = 'hookTrustButton';
      trustBtn.textContent = '信頼する';
      trustBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'trustHook', key: hook.key, hash: hook.trustHash });
      });
      row.appendChild(trustBtn);
    }

    return row;
  }

  function renderHooks(elId, snapshot) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'hooks一覧を取得できませんでした: ' + reason);
      return;
    }

    for (const warning of snapshot.warnings || []) {
      const w = document.createElement('p');
      w.className = 'hooksWarning';
      w.textContent = warning;
      container.appendChild(w);
    }

    if (snapshot.hooks.length === 0) {
      appendState(container, 'empty', 'hookは設定されていません');
      return;
    }

    for (const hook of snapshot.hooks) {
      container.appendChild(renderHook(hook));
    }
  }

  function skillOriginLabel(origin) {
    if (origin === 'user') return 'ユーザー';
    if (origin === 'project') return 'プロジェクト';
    if (origin === 'plugin') return 'プラグイン';
    if (origin === 'system') return '同梱';
    if (origin === 'admin') return '管理者配布';
    if (origin === 'extension') return '拡張機能';
    return '不明';
  }

  // 画面から追加した利用者skill（Issue #1820）。CLIの一覧とは別に、拡張機能が持つ
  // ディレクトリの中身を出し、追加・削除の操作を置く。Codex・Claude Codeで同じものを共有する
  function renderUserSkills(elId, names) {
    const container = el(elId);
    container.replaceChildren();

    const title = document.createElement('div');
    title.className = 'userSkills-title';
    title.textContent = '画面から追加したskill';
    container.appendChild(title);

    const list = names || [];
    if (list.length === 0) {
      appendState(container, 'empty', 'まだ追加していません');
    }
    for (const name of list) {
      const row = document.createElement('div');
      row.className = 'userSkills-row';
      const label = document.createElement('span');
      label.className = 'skillItem-name';
      label.textContent = 'codex-ext-user:' + name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'userSkills-remove';
      remove.textContent = '削除';
      remove.addEventListener('click', () => {
        vscode.postMessage({ type: 'removeUserSkill', name: name });
      });
      row.appendChild(label);
      row.appendChild(remove);
      container.appendChild(row);
    }

    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'userSkills-add';
    add.textContent = 'フォルダからskillを追加';
    add.addEventListener('click', () => {
      vscode.postMessage({ type: 'addUserSkill' });
    });
    container.appendChild(add);
  }

  function renderSkill(skill) {
    const row = document.createElement('div');
    row.className = 'skillItem';

    const head = document.createElement('div');
    head.className = 'skillItem-head';

    if (skill.toggleable) {
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = skill.enabled;
      checkbox.addEventListener('change', () => {
        vscode.postMessage({
          type: 'toggleSkill',
          path: skill.key,
          enabled: checkbox.checked,
        });
      });
      const name = document.createElement('span');
      name.className = 'skillItem-name';
      name.textContent = skill.name;
      label.appendChild(checkbox);
      label.appendChild(name);
      head.appendChild(label);
    } else {
      const name = document.createElement('span');
      name.className = 'skillItem-name';
      name.textContent = skill.name;
      head.appendChild(name);
      if (skill.enabled === false) {
        const disabledBadge = document.createElement('span');
        disabledBadge.className = 'skillBadge skillBadge-disabled';
        disabledBadge.textContent = '無効';
        head.appendChild(disabledBadge);
      }
    }

    const originBadge = document.createElement('span');
    originBadge.className = 'skillBadge skillBadge-' + skill.origin;
    originBadge.textContent = skillOriginLabel(skill.origin);
    head.appendChild(originBadge);

    row.appendChild(head);

    if (skill.description) {
      const desc = document.createElement('div');
      desc.className = 'skillItem-desc';
      desc.textContent = skill.description;
      row.appendChild(desc);
    }

    if (skill.originDetail) {
      const meta = document.createElement('div');
      meta.className = 'skillItem-meta';
      meta.textContent = skill.originDetail;
      row.appendChild(meta);
    }

    return row;
  }

  function renderSkills(elId, snapshot) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'skills一覧を取得できませんでした: ' + reason);
      return;
    }

    for (const warning of snapshot.warnings || []) {
      const w = document.createElement('p');
      w.className = 'skillsWarning';
      w.textContent = warning;
      container.appendChild(w);
    }

    if (snapshot.skills.length === 0) {
      appendState(container, 'empty', 'skillは設定されていません');
      return;
    }

    for (const skill of snapshot.skills) {
      container.appendChild(renderSkill(skill));
    }
  }

  function formatProvides(provides) {
    if (!provides) return '';
    const parts = [];
    const labelOf = { skills: 'skills', agents: 'agents', hooks: 'hooks', mcpServers: 'MCPサーバー' };
    for (const key of ['skills', 'agents', 'hooks', 'mcpServers']) {
      const value = provides[key];
      parts.push(labelOf[key] + ': ' + (value === undefined || value === null ? '不明' : value + '件'));
    }
    return parts.join(' ・ ');
  }

  function renderPlugin(cli, plugin) {
    const row = document.createElement('div');
    row.className = 'pluginItem';

    const head = document.createElement('div');
    head.className = 'pluginItem-head';

    if (plugin.toggleable) {
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = plugin.enabled;
      checkbox.addEventListener('change', () => {
        vscode.postMessage({
          type: 'togglePlugin',
          cli: cli,
          id: plugin.key,
          scope: plugin.scope,
          enabled: checkbox.checked,
        });
      });
      const name = document.createElement('span');
      name.className = 'pluginItem-name';
      name.textContent = plugin.name;
      label.appendChild(checkbox);
      label.appendChild(name);
      head.appendChild(label);
    } else {
      const name = document.createElement('span');
      name.className = 'pluginItem-name';
      name.textContent = plugin.name;
      head.appendChild(name);
      const badge = document.createElement('span');
      badge.className = 'pluginBadge pluginBadge-' + (plugin.enabled ? 'enabled' : 'disabled');
      badge.textContent = plugin.enabled ? '有効' : '無効';
      head.appendChild(badge);
    }

    row.appendChild(head);

    if (plugin.description) {
      const desc = document.createElement('div');
      desc.className = 'pluginItem-desc';
      desc.textContent = plugin.description;
      row.appendChild(desc);
    }

    const meta = document.createElement('div');
    meta.className = 'pluginItem-meta';
    const metaBits = ['出どころ: ' + plugin.origin];
    if (plugin.version) metaBits.push('v' + plugin.version);
    meta.textContent = metaBits.join(' ・ ');
    row.appendChild(meta);

    const provides = document.createElement('div');
    provides.className = 'pluginItem-meta';
    provides.textContent = '提供するもの ・ ' + formatProvides(plugin.provides);
    row.appendChild(provides);

    if (plugin.removable) {
      const actions = document.createElement('div');
      actions.className = 'pluginItem-actions';
      const uninstallBtn = document.createElement('button');
      uninstallBtn.type = 'button';
      uninstallBtn.textContent = 'アンインストール';
      uninstallBtn.addEventListener('click', () => {
        vscode.postMessage({
          type: 'uninstallPlugin',
          cli: cli,
          id: plugin.key,
          scope: plugin.scope,
          name: plugin.name,
        });
      });
      actions.appendChild(uninstallBtn);
      row.appendChild(actions);
    }

    return row;
  }

  function renderPlugins(elId, cli, snapshot) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'plugin一覧を取得できませんでした: ' + reason);
      return;
    }

    if (snapshot.installable) {
      const installBtn = document.createElement('button');
      installBtn.type = 'button';
      installBtn.className = 'pluginInstallButton';
      installBtn.textContent = 'plugin名を指定してインストール…';
      installBtn.addEventListener('click', () => {
        vscode.postMessage({ type: 'installPlugin', cli: cli });
      });
      container.appendChild(installBtn);
    }

    for (const warning of snapshot.warnings || []) {
      const w = document.createElement('p');
      w.className = 'pluginsWarning';
      w.textContent = warning;
      container.appendChild(w);
    }

    if (snapshot.plugins.length === 0) {
      appendState(container, 'empty', 'pluginは導入されていません');
      return;
    }

    for (const plugin of snapshot.plugins) {
      container.appendChild(renderPlugin(cli, plugin));
    }
  }

  function renderApp(app) {
    const row = document.createElement('div');
    row.className = 'appItem';

    const head = document.createElement('div');
    head.className = 'appItem-head';

    const name = document.createElement('span');
    name.className = 'appItem-name';
    name.textContent = app.name;
    head.appendChild(name);

    const badge = document.createElement('span');
    badge.className = 'appBadge appBadge-' + (app.enabled ? 'enabled' : 'disabled');
    badge.textContent = app.enabled ? '有効' : '無効';
    head.appendChild(badge);

    row.appendChild(head);

    if (app.description) {
      const desc = document.createElement('div');
      desc.className = 'appItem-desc';
      desc.textContent = app.description;
      row.appendChild(desc);
    }

    const meta = document.createElement('div');
    meta.className = 'appItem-meta';
    meta.textContent = app.callable ? '呼び出し可能' : '呼び出し不可';
    row.appendChild(meta);

    return row;
  }

  function renderApps(elId, snapshot) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'app一覧を取得できませんでした: ' + reason);
      return;
    }

    if (snapshot.apps.length === 0) {
      appendState(container, 'empty', 'appは導入されていません');
      return;
    }

    for (const app of snapshot.apps) {
      container.appendChild(renderApp(app));
    }
  }

  // 他エージェントからの設定インポート（issue #36、design.md TP-57）。
  // チェックボックスで選んだ項目のkeyだけをホストへ送る。実際に送る生データ（CLIの
  // 応答そのもの）はホスト側（SettingsProvider）に留めており、webviewは持たない
  let importSelectedKeys = new Set();

  function importDetailKindLabel(kind) {
    const labels = {
      skills: 'skills',
      hooks: 'hooks',
      mcpServers: 'MCPサーバー',
      plugins: 'plugins',
      subagents: 'サブエージェント',
      commands: 'スラッシュコマンド',
      sessions: 'セッション',
      memory: 'メモリ',
    };
    return labels[kind] || kind;
  }

  function formatImportDetail(detail) {
    let text = importDetailKindLabel(detail.kind) + '(' + detail.count + '件)';
    if (detail.sampleNames.length === 0) return text;
    let names = detail.sampleNames.join('、');
    if (detail.moreCount > 0) names += ' ほか' + detail.moreCount + '件';
    return text + ': ' + names;
  }

  function importScopeLabel(scope) {
    return scope === 'home' ? 'ユーザー' : 'プロジェクト';
  }

  function renderImportItem(item, updateButton) {
    const row = document.createElement('div');
    row.className = 'importItem';

    const head = document.createElement('div');
    head.className = 'importItem-head';

    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = importSelectedKeys.has(item.key);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) {
        importSelectedKeys.add(item.key);
      } else {
        importSelectedKeys.delete(item.key);
      }
      updateButton();
    });
    const name = document.createElement('span');
    name.className = 'importItem-name';
    name.textContent = item.label;
    label.appendChild(checkbox);
    label.appendChild(name);
    head.appendChild(label);

    const scopeBadge = document.createElement('span');
    scopeBadge.className = 'importBadge importBadge-' + item.scope;
    scopeBadge.textContent = importScopeLabel(item.scope);
    head.appendChild(scopeBadge);

    row.appendChild(head);

    if (item.description) {
      const desc = document.createElement('div');
      desc.className = 'importItem-desc';
      desc.textContent = item.description;
      row.appendChild(desc);
    }

    if (item.cwd) {
      const cwd = document.createElement('div');
      cwd.className = 'importItem-meta';
      cwd.textContent = 'プロジェクト: ' + item.cwd;
      row.appendChild(cwd);
    }

    for (const detail of item.details) {
      const meta = document.createElement('div');
      meta.className = 'importItem-meta';
      meta.textContent = formatImportDetail(detail);
      row.appendChild(meta);
    }

    return row;
  }

  function renderImport(elId, snapshot) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'インポート候補を取得できませんでした: ' + reason);
      return;
    }

    // 一覧が更新されて消えた項目の選択は捨てる
    const currentKeys = new Set(snapshot.items.map((item) => item.key));
    importSelectedKeys.forEach((key) => {
      if (!currentKeys.has(key)) importSelectedKeys.delete(key);
    });

    if (snapshot.items.length === 0) {
      appendState(container, 'empty', 'インポートできる項目は見つかりませんでした');
      return;
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'importRunButton';
    button.textContent = '選択した項目をインポート';
    const updateButton = () => {
      button.disabled = importSelectedKeys.size === 0;
    };

    for (const item of snapshot.items) {
      container.appendChild(renderImportItem(item, updateButton));
    }

    updateButton();
    button.addEventListener('click', () => {
      vscode.postMessage({ type: 'runCodexImport', keys: Array.from(importSelectedKeys) });
    });
    container.appendChild(button);
  }

  function renderImportHistoryEntry(entry) {
    const row = document.createElement('div');
    row.className = 'importHistoryItem';

    const head = document.createElement('div');
    head.className = 'importHistoryItem-head';
    const when = document.createElement('span');
    when.className = 'importHistoryItem-time';
    when.textContent = entry.completedAt || '(時刻不明)';
    head.appendChild(when);
    if (entry.providerId) {
      const provider = document.createElement('span');
      provider.className = 'importHistoryItem-provider';
      provider.textContent = entry.providerId;
      head.appendChild(provider);
    }
    row.appendChild(head);

    for (const result of entry.results) {
      const line = document.createElement('div');
      line.className = 'importHistoryItem-meta';
      line.textContent = result.label + ' ・ 成功' + result.successCount + '件 / 失敗' + result.failureCount + '件';
      row.appendChild(line);
      for (const message of result.failureMessages) {
        const failure = document.createElement('div');
        failure.className = 'importHistoryItem-failure';
        failure.textContent = message;
        row.appendChild(failure);
      }
    }

    return row;
  }

  function renderImportHistory(elId, snapshot) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'インポート履歴を取得できませんでした: ' + reason);
      return;
    }

    if (snapshot.entries.length === 0) {
      appendState(container, 'empty', 'インポートの実行履歴はありません');
      return;
    }

    for (const entry of snapshot.entries) {
      container.appendChild(renderImportHistoryEntry(entry));
    }
  }

  function renderAccount(elId, snapshot, renderActions) {
    const container = el(elId);
    container.replaceChildren();

    if (!snapshot || snapshot.ok !== true) {
      const reason = snapshot && snapshot.reason ? snapshot.reason : '不明なエラー';
      appendError(container, 'ログイン状態を取得できませんでした: ' + reason);
      return;
    }

    const view = snapshot.account;
    const status = document.createElement('div');
    status.className = 'accountStatus';

    const badge = document.createElement('span');
    badge.className = 'mcpBadge ' + (view.loggedIn ? 'mcpBadge-connected' : 'mcpBadge-disabled');
    badge.textContent = view.loggedIn ? 'ログイン済み' : '未ログイン';
    status.appendChild(badge);

    const bits = [];
    if (view.method) bits.push(view.method);
    if (view.identity) bits.push(view.identity);
    if (view.plan) bits.push(view.plan);
    if (bits.length > 0) {
      const meta = document.createElement('span');
      meta.className = 'accountMeta';
      meta.textContent = bits.join(' ・ ');
      status.appendChild(meta);
    }
    container.appendChild(status);

    const actions = document.createElement('div');
    actions.className = 'accountActions';
    container.appendChild(actions);
    renderActions(actions, view);
  }

  function addAccountButton(actions, text, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', onClick);
    actions.appendChild(button);
    return button;
  }

  function addAccountNote(actions, text) {
    const note = document.createElement('p');
    note.className = 'note';
    note.textContent = text;
    actions.appendChild(note);
  }

  function renderCodexAccount(snapshot) {
    renderAccount('accountCodex', snapshot, function (actions, view) {
      if (view.loggedIn) {
        addAccountButton(actions, 'ログアウト', function () {
          vscode.postMessage({ type: 'logoutCodex' });
        });
        return;
      }
      addAccountButton(actions, 'APIキーでログイン', function () {
        vscode.postMessage({ type: 'loginCodexApiKey' });
      });
      addAccountButton(actions, 'ターミナルでChatGPTログインを開く', function () {
        vscode.postMessage({ type: 'openLoginTerminal', cli: 'codex' });
      });
      addAccountNote(
        actions,
        'ChatGPTアカウントでのログインはブラウザでの操作が必要なため、拡張機能内では完結できません。開いたターミナルに codex login が入力されるので、内容を確認してEnterを押してください（自動では実行しません）。',
      );
    });
  }

  function renderClaudeAccount(snapshot) {
    renderAccount('accountClaude', snapshot, function (actions, view) {
      if (view.loggedIn) {
        addAccountButton(actions, 'ログアウト', function () {
          vscode.postMessage({ type: 'logoutClaude' });
        });
        return;
      }
      addAccountButton(actions, 'ターミナルでログインを開く', function () {
        vscode.postMessage({ type: 'openLoginTerminal', cli: 'claude' });
      });
      addAccountNote(
        actions,
        'ログインはブラウザでの操作が必要なため、拡張機能内では完結できません。開いたターミナルに claude auth login が入力されるので、内容を確認してEnterを押してください（自動では実行しません）。APIキーでの非対話ログインの経路は見つかりませんでした。',
      );
    });
  }

  function formatClockTime(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(d.getMonth() + 1) + '/' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // 待機中のアカウントの使用率は取りに行かない（Issue #1921）。記録したリセット時刻を
  // 過ぎた枠は、切り替えて取り直すまで実際の値が判らないため「不明」と出す。リセット後に
  // 別の場所で使われていることもあり、「リセット済み」と出すと空いていると誤解させる（Issue #1941）
  function savedLimitText(label, limit, now) {
    if (!limit) return undefined;
    if (typeof limit.resetsAt === 'number' && limit.resetsAt <= now) {
      return label + ' 不明（' + formatClockTime(limit.resetsAt) + 'のリセット以降未計測）';
    }
    // 上限で止まったアカウントは、解除時刻を100%として記録している（Issue #1937）
    if (limit.pct >= 100 && typeof limit.resetsAt === 'number') {
      return label + ' 上限（解除' + formatClockTime(limit.resetsAt) + '）';
    }
    const reset = typeof limit.resetsAt === 'number' ? ' リセット' + formatClockTime(limit.resetsAt) : '';
    return label + limit.pct + '%' + reset;
  }

  function addSavedAccountButton(actions, text, message, disabled) {
    const button = addAccountButton(actions, text, function () {
      vscode.postMessage(message);
    });
    button.className = 'savedAccount-action';
    button.disabled = disabled === true;
    return button;
  }

  function renderSavedAccount(account, index, count, now) {
    const row = document.createElement('div');
    row.className = 'savedAccount' + (account.current ? ' savedAccount-current' : '');

    const head = document.createElement('div');
    head.className = 'accountStatus';
    const name = document.createElement('span');
    name.className = 'savedAccount-name';
    name.textContent = account.name;
    head.appendChild(name);
    if (account.current) {
      const badge = document.createElement('span');
      badge.className = 'mcpBadge mcpBadge-connected';
      badge.textContent = '稼働中';
      head.appendChild(badge);
    }
    // 照合できるまでは、旧版が誤って記録したメールアドレスを出さない（Issue #1930）
    const email = document.createElement('span');
    email.className = 'accountMeta';
    email.textContent = account.email || 'メール未確認';
    head.appendChild(email);
    row.appendChild(head);

    const usage = document.createElement('div');
    usage.className = 'accountMeta';
    if (account.usage) {
      const parts = [
        savedLimitText('5時間枠', account.usage.fiveHour, now),
        savedLimitText('週次', account.usage.weekly, now),
      ].filter((t) => t !== undefined);
      usage.textContent =
        (parts.length > 0 ? parts.join(' ・ ') : '使用率の記録なし') +
        '（' + formatClockTime(account.usage.recordedAt) + '記録）';
    } else {
      usage.textContent = '使用率の記録なし';
    }
    row.appendChild(usage);

    const actions = document.createElement('div');
    actions.className = 'savedAccount-actions';
    if (!account.current) {
      addSavedAccountButton(actions, '切り替え', { type: 'switchClaudeAccount', id: account.id });
    }
    addSavedAccountButton(actions, '名前を変更', { type: 'renameClaudeAccount', id: account.id });
    addSavedAccountButton(
      actions,
      '優先度を上げる',
      { type: 'moveClaudeAccount', id: account.id, direction: 'up' },
      index === 0,
    );
    addSavedAccountButton(
      actions,
      '優先度を下げる',
      { type: 'moveClaudeAccount', id: account.id, direction: 'down' },
      index === count - 1,
    );
    if (!account.current) {
      addSavedAccountButton(actions, '登録を削除', { type: 'removeClaudeAccount', id: account.id });
    }
    row.appendChild(actions);
    return row;
  }

  // 登録したアカウントの一覧（Issue #1921）。上ほど優先度が高い
  function renderClaudeSavedAccounts(snapshot) {
    const container = el('claudeSavedAccounts');
    container.replaceChildren();
    if (!snapshot) {
      container.hidden = true;
      return;
    }
    container.hidden = false;

    const title = document.createElement('div');
    title.className = 'userSkills-title';
    title.textContent = '登録したアカウント（上ほど優先度が高い）';
    container.appendChild(title);

    if (snapshot.ok !== true) {
      appendError(container, '登録したアカウントを読めませんでした: ' + (snapshot.reason || '不明なエラー'));
    } else if (snapshot.accounts.length === 0) {
      appendState(container, 'empty', 'まだ登録していません');
    } else {
      const now = Date.now();
      snapshot.accounts.forEach((account, index) => {
        container.appendChild(renderSavedAccount(account, index, snapshot.accounts.length, now));
      });
    }

    const register = document.createElement('button');
    register.type = 'button';
    register.className = 'userSkills-add';
    register.textContent = ${JSON.stringify(REGISTER_CURRENT_ACCOUNT_LABEL)};
    register.addEventListener('click', () => {
      vscode.postMessage({ type: 'registerClaudeAccount' });
    });
    container.appendChild(register);
  }

  function apply(state) {
    // 取得中のセクションはホストがstate.loadingSectionsで知らせてくる（issue #225
    // レビュー指摘1）。複数セクションをすばやく開いたときに、別セクションの応答で
    // 「取得できませんでした」へ誤って上書きされないよう、取得中は読み込み中の表示を
    // 保つ
    const loadingSections = state.loadingSections || [];
    applyAlert(state.alert);
    applySectionSummaries(state.sectionSummaries);
    applyUsage(state.usage);
    applyClaude(state.claude, loadingSections);
    renderSection('codexAccount', loadingSections, () => renderCodexAccount(state.account));
    renderSection('codexMcp', loadingSections, () => renderMcp('codex', 'mcpListCodex', state.mcpServers));
    renderSection('codexHooks', loadingSections, () => renderHooks('hooksListCodex', state.hooks));
    renderSection('codexSkills', loadingSections, () => renderSkills('skillsListCodex', state.skills));
    renderUserSkills('userSkillsCodex', state.userSkills);
    renderUserSkills('userSkillsClaude', state.userSkills);
    renderUserSkills('userSkillsAntigravity', state.userSkills);
    renderClaudeSavedAccounts(state.claudeAccounts);
    renderSection('codexPlugins', loadingSections, () =>
      renderPlugins('pluginsListCodex', 'codex', state.plugins),
    );
    renderSection('codexApps', loadingSections, () => renderApps('appsListCodex', state.apps));
    renderSection('codexImport', loadingSections, () => {
      renderImport('importListCodex', state.importCandidates);
      renderImportHistory('importHistoryListCodex', state.importHistory);
    });
    models = state.models;
    const nameOf = (slug) => {
      const m = models.find((x) => x.slug === slug);
      return m ? m.displayName : slug;
    };
    const d = state.defaults || {};
    fill(
      el('model'),
      models.map((m) => m.slug),
      state.model,
      defaultLabel(d.model ? nameOf(d.model) : ''),
      nameOf,
    );
    fill(
      el('reasoningEffort'),
      state.efforts,
      state.reasoningEffort,
      defaultLabel(d.reasoningEffort),
    );
    setDefaultLabel(el('approvalMode'), d.approvalMode);
    setDefaultLabel(el('sandbox'), d.sandbox);
    el('approvalMode').value = state.approvalMode;
    el('sandbox').value = state.sandbox;
    applyApprovalLevel('approvalLevel', 'approvalLevelHint', 'codex', state.approvalLevel);

    el('profileNote').textContent = state.profile
      ? 'プロファイル「' + state.profile + '」の適用時は上の既定と異なる場合があります。'
      : '';

    const selected = models.find((m) => m.slug === state.model);
    el('modelHint').textContent = selected && selected.description ? selected.description : '';
    const effort = selected && selected.efforts.find((e) => e.effort === state.reasoningEffort);
    el('effortHint').textContent = effort && effort.description ? effort.description : '';
  }

  function applyClaude(c, loadingSections) {
    if (!c) return;
    renderSection('claudeAccount', loadingSections, () => renderClaudeAccount(c.account));
    renderSection('claudeMcp', loadingSections, () => renderMcp('claude', 'mcpListClaude', c.mcpServers));
    renderSection('claudeHooks', loadingSections, () => renderHooks('hooksListClaude', c.hooks));
    renderSection('claudeSkills', loadingSections, () => renderSkills('skillsListClaude', c.skills));
    renderSection('claudePlugins', loadingSections, () =>
      renderPlugins('pluginsListClaude', 'claude', c.plugins),
    );
    const d = c.defaults || {};
    const nameOf = (slug) => {
      const m = c.models.find((x) => x.slug === slug);
      return m ? m.displayName : slug;
    };
    fill(
      el('claudeModel'),
      c.models.map((m) => m.slug),
      c.model,
      defaultLabel(d.model ? nameOf(d.model) : ''),
      nameOf,
    );
    fill(el('claudeEffort'), c.efforts, c.effort, defaultLabel(d.effort));
    fill(el('claudePermissionMode'), c.permissionModes, c.permissionMode, defaultLabel(d.permissionMode));
    applyApprovalLevel('claudeApprovalLevel', 'claudeApprovalLevelHint', 'claude', c.approvalLevel);
    fill(
      el('claudeAgent'),
      (c.agents || []).map((a) => a.name),
      c.agent,
      defaultLabel(d.agent),
    );

    const selected = c.models.find((m) => m.slug === c.model);
    el('claudeModelHint').textContent = selected && selected.description ? selected.description : '';
    // effortを持たないモデル（haikuなど）では選ばせない。黙って無効にせず理由を出す
    const noEffort = !!selected && selected.supportsEffort === false;
    el('claudeEffort').disabled = noEffort;
    el('claudeEffortHint').textContent = noEffort ? 'このモデルはeffortを選べません' : '';

    const selectedAgent = (c.agents || []).find((a) => a.name === c.agent);
    el('claudeAgentHint').textContent =
      selectedAgent && selectedAgent.description ? selectedAgent.description : '';
  }

  // セクションを開いたときの読み込み中の表示（issue #225）。応答が届くまでの間、
  // そのセクションの一覧部分だけを差し替える（見出しや説明文はそのまま残す）
  function renderLoading(elId) {
    const container = el(elId);
    container.replaceChildren();
    appendState(container, 'loading', '読み込み中…');
  }

  // 取得中のセクションは読み込み中のまま留め、無関係な応答で「取得できませんでした」に
  // 化けさせない（issue #225 レビュー指摘1）。取得中でなければ渡された描画関数をそのまま呼ぶ。
  // SECTION_CONTAINERSはこの関数より後で定義されるが、実際に呼ばれるのはmessageイベント
  // 経由（スクリプト全体の実行が終わった後）なので、参照時には初期化済みになっている
  function renderSection(sectionId, loadingSections, renderFn) {
    if (loadingSections.includes(sectionId)) {
      for (const containerId of SECTION_CONTAINERS[sectionId]) {
        renderLoading(containerId);
      }
      return;
    }
    renderFn();
  }

  // セクションの開閉状態は vscode.setState へ保存する（issue #225）。プロバイダの
  // 選択状態と同じstateオブジェクトを使う。setStateは丸ごと置き換えのため、
  // 保存のたびに両方をまとめて書く（片方だけ書くと、もう片方が消える）
  const persisted = vscode.getState() || {};
  const providerTabs = Array.from(document.querySelectorAll('.tabs [data-provider]'));
  let currentProvider = providerTabs.some(tab => tab.dataset.provider === persisted.provider)
    ? persisted.provider
    : 'codex';
  const openSections =
    persisted.openSections && typeof persisted.openSections === 'object'
      ? Object.assign({}, persisted.openSections)
      : {};

  function saveState() {
    vscode.setState({ provider: currentProvider, openSections, agyModel, agyMode });
  }

  // 思考レベルはモデルごとに異なる。保存・送信するのはCLIが返した組み合わせのIDだけ。
  let agyModel = typeof persisted.agyModel === 'string' ? persisted.agyModel : '';
  const modeInputs = Array.from(el('agyMode').querySelectorAll('input'));
  let agyMode = modeInputs.some(input => input.value === persisted.agyMode) ? persisted.agyMode : '';
  for (const input of modeInputs) input.checked = input.value === agyMode;
  el('agyMode').addEventListener('change', (event) => {
    agyMode = event.target.value;
    saveState();
  });

  let agyModels;
  function loadAgyModels() {
    el('agyReload').disabled = true;
    if (!agyModels) {
      fill(el('agyModel'), [], '', agyModel || '既定（CLI）');
      fill(el('agyEffort'), [], '', agyModel ? '取得中…' : '既定（CLI）');
    }
    el('agyModelHint').textContent = 'モデル一覧を取得中…';
    el('agyModel').disabled = true;
    el('agyEffort').disabled = true;
    el('newAntigravitySession').disabled = !!agyModel;
    vscode.postMessage({ type: 'agyModels' });
  }

  function renderAgyModels(error) {
    const selected = agyModels.find(m => m.id === agyModel);
    const missing = agyModel && !selected;
    const groups = new Map();
    for (const model of agyModels) {
      if (!groups.has(model.name)) groups.set(model.name, model.id);
    }
    const modelSelect = el('agyModel');
    fill(modelSelect, Array.from(groups.values()), selected ? groups.get(selected.name) : agyModel,
      '既定（CLI）', id => agyModels.find(m => m.id === id).name);
    modelSelect.disabled = !agyModel && !agyModels.length;
    const efforts = el('agyEffort');
    efforts.replaceChildren();
    const variants = selected ? agyModels.filter(m => m.name === selected.name) : [];
    for (const variant of variants) {
      efforts.add(new Option(variant.effort || (variants.length > 1 ? variant.id : '指定なし'), variant.id));
    }
    if (!variants.length) efforts.add(new Option('既定（CLI）', ''));
    efforts.value = selected ? selected.id : '';
    efforts.disabled = variants.length < 2;
    el('newAntigravitySession').disabled = !!missing;
    el('agyModelHint').textContent = error || (missing
      ? '選択したモデルがありません。モデルを選び直してください。'
      : '会話で利用できるかは開始時に確認します。');
  }

  el('agyModel').addEventListener('change', (event) => {
    const next = agyModels.find(m => m.id === event.target.value);
    const previous = agyModels.find(m => m.id === agyModel);
    const sameEffort = next && previous && agyModels.find(m =>
      m.name === next.name && m.effort === previous.effort);
    agyModel = sameEffort ? sameEffort.id : event.target.value;
    renderAgyModels();
    saveState();
  });
  el('agyEffort').addEventListener('change', (event) => {
    agyModel = event.target.value;
    saveState();
  });
  el('agyReload').addEventListener('click', () => {
    loadAgyModels();
    if (el('agyAccount').open) loadAgySection('agyAccount');
    if (el('agyMcp').open) loadAgySection('agyMcp');
  });
  el('agyLogin').addEventListener('click', () => {
    el('agyLogin').disabled = true;
    el('agyLogin').textContent = 'ログイン中…';
    vscode.postMessage({ type: 'agyLogin' });
  });

  function changeAgyMcp(action, item) {
    if (el('agyAddMcp').disabled) return;
    el('agyAddMcp').disabled = true;
    for (const control of el('agyMcpList').querySelectorAll('input, button')) control.disabled = true;
    vscode.postMessage({ type: 'agyChangeMcp', action, ...item });
  }
  el('agyAddMcp').addEventListener('click', () => changeAgyMcp('add'));

  function renderAgyServer(item) {
    const row = document.createElement('div');
    row.className = 'mcpServer';
    const head = document.createElement('div');
    head.className = 'mcpServer-head';
    const label = document.createElement('label');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = item.enabled;
    check.addEventListener('change', () => {
      check.checked = item.enabled;
      changeAgyMcp('toggle', item);
    });
    const name = document.createElement('span');
    name.className = 'mcpServer-name';
    name.textContent = item.name;
    label.append(check, name);
    const scope = document.createElement('span');
    scope.className = 'mcpBadge';
    scope.textContent = item.scope === 'user' ? 'ユーザー' : 'ワークスペース';
    head.append(label, scope);
    const actions = document.createElement('div');
    actions.className = 'pluginItem-actions';
    const controls = [];
    if (item.connection === 'HTTP') controls.push(['connection', 'URLを変更']);
    if (item.connection === 'stdio') controls.push(['connection', '実行ファイルと引数を変更'], ['args', '引数を変更']);
    controls.push(['edit', '詳細設定'], ['remove', '削除']);
    for (const [action, text] of controls) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      button.addEventListener('click', () => changeAgyMcp(action, item));
      actions.appendChild(button);
    }
    const result = document.createElement('div');
    result.className = 'note';
    result.textContent = item.last
      ? '最終呼び出し ' + new Date(item.last.at).toLocaleString() +
        (item.last.status === 'completed' ? ' 完了' : ' 失敗')
      : '呼び出し未確認';
    row.append(head, result, actions);
    return row;
  }
  function loadAgySection(id, refresh = false) {
    const list = el(id + 'List');
    if (!refresh && list.getAttribute('aria-busy') === 'true') return;
    list.setAttribute('aria-busy', 'true');
    list.replaceChildren();
    appendState(list, 'loading', '取得中…');
    vscode.postMessage({ type: id });
  }
  for (const id of ['agyAccount', 'agyMcp', 'agySkills']) {
    const section = el(id);
    section.open = !!openSections[id];
    section.addEventListener('toggle', () => {
      if (section.open && currentProvider === 'antigravity' && id !== 'agySkills') {
        loadAgySection(id);
      }
      openSections[id] = section.open;
      saveState();
    });
  }

  // タブは1クリックで切り替える。選んだ側はリロードしても残す。
  function selectProvider(provider) {
    currentProvider = provider;
    if (provider === 'antigravity') {
      if (!agyModels && !el('agyReload').disabled) loadAgyModels();
      for (const id of ['agyAccount', 'agyMcp']) {
        if (el(id).open) loadAgySection(id);
      }
    }
    for (const tab of providerTabs) {
      const selected = tab.dataset.provider === provider;
      el(tab.getAttribute('aria-controls')).hidden = !selected;
      tab.setAttribute('aria-selected', String(selected));
    }
    saveState();
  }

  function addModelInput(id, type) {
    const select = el(id);
    if (!select) return;
    const box = document.createElement('div');
    box.className = 'modelInput';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = '一覧外のモデルID';
    input.setAttribute('aria-label', '一覧外のモデルID');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'モデルIDを適用';
    button.addEventListener('click', () => {
      const value = input.value.trim();
      if (value) vscode.postMessage({ type, key: 'model', value });
    });
    box.append(input, button);
    const anchor = select.closest('label') || select;
    anchor.after(box);
  }

  addModelInput('model', 'update');
  addModelInput('claudeModel', 'updateClaude');

  for (const tab of providerTabs) {
    tab.addEventListener('click', () => selectProvider(tab.dataset.provider));
  }

  for (const key of ['model', 'reasoningEffort', 'approvalMode', 'sandbox']) {
    el(key).addEventListener('change', (e) => {
      vscode.postMessage({ type: 'update', key, value: e.target.value });
    });
  }

  // 承認レベルは1つ選ぶと複数の設定項目へ展開される。changeはラジオからグループの
  // 要素まで伝播するので、リスナーはグループ側に1つで足りる
  for (const [id, provider] of [
    ['approvalLevel', 'codex'],
    ['claudeApprovalLevel', 'claude'],
  ]) {
    el(id).addEventListener('change', (e) => {
      if (!e.target.value) return;
      vscode.postMessage({ type: 'updateApprovalLevel', provider, level: e.target.value });
    });
  }

  for (const [id, key] of [
    ['claudeModel', 'model'],
    ['claudeEffort', 'effort'],
    ['claudePermissionMode', 'permissionMode'],
    ['claudeAgent', 'agent'],
  ]) {
    el(id).addEventListener('change', (e) => {
      vscode.postMessage({ type: 'updateClaude', key, value: e.target.value });
    });
  }

  el('newSession').addEventListener('click', () => {
    vscode.postMessage({ type: 'newSession', provider: 'codex' });
  });

  el('newClaudeSession').addEventListener('click', () => {
    vscode.postMessage({ type: 'newSession', provider: 'claude' });
  });

  el('newAntigravitySession').addEventListener('click', () => {
    vscode.postMessage({ type: 'newSession', provider: 'antigravity', model: agyModel, mode: agyMode });
  });

  el('antigravityHistory').addEventListener('click', () => {
    vscode.postMessage({ type: 'antigravityHistory' });
  });

  el('reloadClaudeSkills').addEventListener('click', () => {
    vscode.postMessage({ type: 'reloadClaudeSkills' });
  });

  // セクションごとの遅延取得（issue #225）。展開したときだけ拡張機能ホストへ
  // 識別子を送り、応答（stateメッセージ）が届くまでは読み込み中の表示を出す。
  // 一度取得した結果はホスト側（SettingsProvider）が保持するため、閉じて開き直す
  // だけではCLIを起動し直さない（取り直したいときはrefresh相当の既存操作を使う）
  const SECTION_CONTAINERS = {
    codexAccount: ['accountCodex'],
    codexMcp: ['mcpListCodex'],
    codexHooks: ['hooksListCodex'],
    codexSkills: ['skillsListCodex'],
    codexPlugins: ['pluginsListCodex'],
    codexApps: ['appsListCodex'],
    codexImport: ['importListCodex', 'importHistoryListCodex'],
    claudeAccount: ['accountClaude'],
    claudeMcp: ['mcpListClaude'],
    claudeHooks: ['hooksListClaude'],
    claudeSkills: ['skillsListClaude'],
    claudePlugins: ['pluginsListClaude'],
  };

  // 要素id → セクションid の逆引き（issue #745）。取得に失敗した一覧の再試行ボタンが、
  // どのセクションを読み直せばよいかを引くのに使う。SECTION_CONTAINERSから導くので、
  // セクションを足したときに片方だけ更新して食い違うことがない
  const SECTION_OF_CONTAINER = {};
  for (const sectionId of Object.keys(SECTION_CONTAINERS)) {
    for (const containerId of SECTION_CONTAINERS[sectionId]) {
      SECTION_OF_CONTAINER[containerId] = sectionId;
    }
  }

  for (const sectionId of Object.keys(SECTION_CONTAINERS)) {
    const details = el('section-' + sectionId);
    // SECTION_CONTAINERSとHTML側のid="section-*"がずれていると要素が見つからない
    // （issue #225 レビュー指摘3）。nullチェック無しでaddEventListenerを呼ぶと
    // ここで例外が飛び、以降のループ・プロバイダ選択・messageリスナー登録・
    // readyの送信が一切実行されずパネル全体が黙って動かなくなる。1セクション欠けても
    // 残りは初期化できるよう、警告を出して次のセクションへ進む
    if (!details) {
      console.error('設定パネルの初期化: section-' + sectionId + ' が見つかりません');
      continue;
    }
    details.addEventListener('toggle', () => {
      openSections[sectionId] = details.open;
      saveState();
      if (details.open) {
        for (const containerId of SECTION_CONTAINERS[sectionId]) {
          renderLoading(containerId);
        }
        vscode.postMessage({ type: 'toggleSection', id: sectionId });
      }
    });
    // 前回開いていたセクションを復元する。プロパティへの代入でもtoggleイベントは
    // 発火するため、上の読み込み中の表示・ホストへの要求は自然に行われる
    if (openSections[sectionId]) {
      details.open = true;
    }
  }

  // ホストからの「このセクションを開け」の要求（issue #227）。webview→ホストの
  // toggleSectionとは逆向き（ホスト→webview）で、Codex画面のインポートボタンから
  // 「設定パネルを表示し、対象セクションを展開する」経路を作るために使う。
  // プロバイダのタブを切り替えたうえで対象のdetailsをopen=trueにするだけで、
  // 既存のtoggleイベント（上のループ）がtoggleSectionの送信・読み込み中表示を
  // 引き続き担う（新しく取得ロジックを重複させない）
  function openRequestedSection(sectionId) {
    if (sectionId === 'agyAccount') {
      selectProvider('antigravity');
      el('agyAccount').open = true;
      el('agyLogin').focus();
      el('agyAccount').scrollIntoView({ block: 'nearest' });
      vscode.postMessage({ type: 'agyAccountShown' });
      return;
    }
    const details = el('section-' + sectionId);
    if (!details) {
      console.error('設定パネル: openSectionで指定されたsection-' + sectionId + ' が見つかりません');
      return;
    }
    selectProvider(sectionId.indexOf('claude') === 0 ? 'claude' : 'codex');
    details.open = true;
    // 開いただけでは画面外のことがある（issue #741）。パネルは縦に長い
    details.scrollIntoView({ block: 'nearest' });
  }

  // 異常のまとめ（issue #741）を押したら、その異常があるセクションまで運ぶ。
  // 開く処理はホストからのopenSectionと同じ関数を通す（取得の要求・読み込み中の表示は
  // 既存のtoggleイベントが引き続き担う）
  const alertBanner = el('alertBanner');
  if (alertBanner) {
    alertBanner.addEventListener('click', () => {
      if (alertSectionId) openRequestedSection(alertSectionId);
    });
  }

  window.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'state') {
      apply(event.data.state);
    }
    if (event.data && event.data.type === 'agyDone') {
      if (event.data.section === 'agyLogin') {
        el('agyLogin').disabled = false;
        el('agyLogin').textContent = 'Googleアカウントでログイン';
        loadAgySection('agyAccount', true);
        loadAgyModels();
      } else {
        el('agyAddMcp').disabled = false;
        loadAgySection('agyMcp', true);
      }
    }
    if (event.data && event.data.type === 'agyMcpChanged' && currentProvider === 'antigravity' && el('agyMcp').open &&
        !el('agyAddMcp').disabled) loadAgySection('agyMcp', true);
    if (event.data && event.data.type === 'agyModels') {
      agyModels = event.data.items || [];
      el('agyReload').disabled = false;
      renderAgyModels(event.data.error);
    }
    if (event.data && ['agyAccount', 'agyMcp'].includes(event.data.type)) {
      const list = el(event.data.type + 'List');
      list.setAttribute('aria-busy', 'false');
      list.replaceChildren();
      if (event.data.error) {
        appendError(list, event.data.error);
      } else if (!event.data.items.length) {
        appendState(list, 'empty', 'ユーザーとワークスペースのMCP設定はありません。');
      } else {
        for (const item of event.data.items) {
          if (event.data.type === 'agyMcp') {
            if (item.error) appendError(list, item.error);
            else list.appendChild(renderAgyServer(item));
            continue;
          }
          const row = document.createElement('div');
          row.className = 'mcpServer';
          row.textContent = item;
          list.appendChild(row);
        }
      }
    }
    if (event.data && event.data.type === 'claudeAccounts') {
      renderClaudeSavedAccounts(event.data.claudeAccounts);
    }
    if (event.data && event.data.type === 'openSection') {
      openRequestedSection(event.data.id);
    }
  });

  selectProvider(currentProvider);
  vscode.postMessage({ type: 'ready' });
`;
}
