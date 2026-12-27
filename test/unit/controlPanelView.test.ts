import { afterEach, describe, expect, it, vi } from 'vitest';
import { noDefaults } from '../../src/codex/configToml';
import { noClaudeDefaults } from '../../src/claude/settingsJson';
import type { Logger } from '../../src/log';
import {
  APPROVAL_LEVELS,
  APPROVAL_LEVEL_DESCRIPTIONS,
  APPROVAL_LEVEL_LABELS,
  isUnsafeLevel,
} from '../../src/provider/approvalLevel';
import { chatCsp } from '../../src/view/chatCsp';
import { SECTION_ICONS } from '../../src/view/controlPanelIcons';
import { ControlPanelViewProvider } from '../../src/view/controlPanelView';
import type { SettingsProvider } from '../../src/view/settingsProvider';
import { window as fakeWindow } from '../mocks/vscode';

/**
 * 設定処理と入力フォーカスの監視が同じWebviewを購読するため、
 * メッセージと破棄は登録された全リスナーに届ける。
 */
function fakeWebviewView(): {
  view: {
    webview: Record<string, unknown>;
    visible: boolean;
    onDidChangeVisibility: () => { dispose: () => void };
    onDidDispose: (listener: () => void) => { dispose: () => void };
  };
  sent: unknown[];
  simulateMessage: (message: unknown) => Promise<void>;
  simulateDispose: () => void;
} {
  const sent: unknown[] = [];
  const handlers: ((message: unknown) => void)[] = [];
  const disposeListeners: (() => void)[] = [];
  const webview = {
    options: {},
    html: '',
    cspSource: 'https://fake-webview.test',
    onDidReceiveMessage: (listener: (message: unknown) => void) => {
      handlers.push(listener);
      return { dispose: () => undefined };
    },
    postMessage: (message: unknown) => {
      sent.push(message);
      return Promise.resolve(true);
    },
  };
  return {
    view: {
      webview,
      visible: true,
      onDidChangeVisibility: () => ({ dispose: () => undefined }),
      // `vscode.WebviewView.onDidDispose`の最小フェイク。破棄をテストから起こせるように
      // 登録されたlistenerを`simulateDispose`から呼べるようにしておく
      onDidDispose: (listener: () => void) => {
        disposeListeners.push(listener);
        return { dispose: () => undefined };
      },
    },
    sent,
    // handleMessageは非同期なので、送出したメッセージへの反応を待ちたいテスト側は
    // このヘルパーの返すPromiseを待つ
    simulateMessage: async (message: unknown) => {
      for (const handler of handlers) handler(message);
      await flushAsync();
    },
    simulateDispose: () => {
      for (const listener of disposeListeners) listener();
    },
  };
}

/**
 * 非同期の解決を待つ（issue #741）。
 *
 * もとは`await Promise.resolve()`を2回並べていたが、これは実装側のawaitの段数と
 * ちょうど一致していることに依存する。hooksの先読み（issue #741）で段数が増えたときに
 * 4本まとめて落ちたため、段数に依存しないタイマー待ちへ替える。
 */
const flushAsync = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function fakeSettingsProvider(): {
  settings: SettingsProvider;
  ensureSectionLoadedCalls: string[];
  /** 取得に失敗した一覧の「再試行」（issue #745）が読み直しを頼んだ先。 */
  reloadSectionCalls: string[];
  /**
   * `settings.loadingSections`をテスト側から差し替える（issue #225 レビュー指摘1）。
   * `ControlPanelViewProvider.buildState()`がこの値をそのまま`state.loadingSections`
   * へ載せて送ることを確認するために使う
   */
  setLoadingSections: (ids: string[]) => void;
} {
  const ensureSectionLoadedCalls: string[] = [];
  const reloadSectionCalls: string[] = [];
  let loadingSections: string[] = [];
  const settings = {
    load: async () => undefined,
    get loadingSections() {
      return loadingSections;
    },
    /** 異常のまとめ（issue #741）が未読込と読み込み失敗を区別するのに使う。 */
    loadedSectionIds: new Set<string>(),
    snapshot: () => ({
      models: [],
      efforts: [],
      model: '',
      reasoningEffort: '',
      approvalMode: '',
      sandbox: '',
      defaults: noDefaults,
      profile: '',
      mcpServers: { ok: false, reason: 'まだ読み込んでいません' },
      hooks: { ok: false, reason: 'まだ読み込んでいません' },
      skills: { ok: false, reason: 'まだ読み込んでいません' },
      account: { ok: false, reason: 'まだ読み込んでいません' },
      plugins: { ok: false, reason: 'まだ読み込んでいません' },
      apps: { ok: false, reason: 'まだ読み込んでいません' },
      importCandidates: { ok: false, reason: 'まだ読み込んでいません' },
      importHistory: { ok: false, reason: 'まだ読み込んでいません' },
    }),
    claudeSnapshot: () => ({
      models: [],
      efforts: [],
      permissionModes: [],
      agents: [],
      model: '',
      effort: '',
      permissionMode: '',
      agent: '',
      defaults: noClaudeDefaults,
      mcpServers: { ok: false, reason: 'まだ読み込んでいません' },
      hooks: { ok: false, reason: 'まだ読み込んでいません' },
      skills: { ok: false, reason: 'まだ読み込んでいません' },
      account: { ok: false, reason: 'まだ読み込んでいません' },
      plugins: { ok: false, reason: 'まだ読み込んでいません' },
    }),
    ensureSectionLoaded: async (id: string) => {
      ensureSectionLoadedCalls.push(id);
    },
    reloadSection: async (id: string) => {
      reloadSectionCalls.push(id);
    },
  };
  return {
    settings: settings as unknown as SettingsProvider,
    ensureSectionLoadedCalls,
    reloadSectionCalls,
    setLoadingSections: (ids: string[]) => {
      loadingSections = ids;
    },
  };
}

function fakeLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  return {
    logger: {
      info: () => undefined,
      warn: (message: string) => warnings.push(message),
      error: () => undefined,
      show: () => undefined,
    },
    warnings,
  };
}

function stateMessagesOf(sent: unknown[]): unknown[] {
  return sent.filter(
    (m) => typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'state',
  );
}

describe('非表示の間の読み直し（Issue #2336）', () => {
  it('共有する値だけを読んで何も送らず、再表示のreadyで全体を読んで送る', async () => {
    const { settings, ensureSectionLoadedCalls } = fakeSettingsProvider();
    const load = vi.fn(async () => undefined);
    const loadShared = vi.fn(async () => undefined);
    const list = vi.fn(async () => undefined);
    Object.assign(settings, { load, loadShared });
    const provider = new ControlPanelViewProvider(
      settings,
      fakeLogger().logger,
      undefined,
      undefined,
      { store: { list } } as never,
    );
    const { view, sent, simulateMessage } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();
    const calls = () => [load, list].map((fn) => fn.mock.calls.length);
    const before = { calls: calls(), sent: sent.length, sections: ensureSectionLoadedCalls.length };
    expect(loadShared).not.toHaveBeenCalled();

    view.visible = false;
    await provider.refresh();
    await provider.refreshModelCatalog();
    await provider.refreshClaudeAccounts();
    provider.setUsage(undefined);
    await flushAsync();
    expect(loadShared).toHaveBeenCalledTimes(1);
    expect({
      calls: calls(),
      sent: sent.length,
      sections: ensureSectionLoadedCalls.length,
    }).toEqual(before);

    view.visible = true;
    await simulateMessage({ type: 'ready' });
    expect(calls()).toEqual(before.calls.map((n) => n + 1));
    expect(sent.length).toBe(before.sent + 1);
  });
});

describe('ControlPanelViewProviderのセクション遅延取得（issue #225）', () => {
  it('パネルを開いた直後はsettings.load()を1回呼び、状態を送る', async () => {
    const { settings, ensureSectionLoadedCalls } = fakeSettingsProvider();
    const { logger } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view, sent } = fakeWebviewView();

    provider.resolveWebviewView(view as never);
    await flushAsync();

    expect(stateMessagesOf(sent).length).toBeGreaterThan(0);
    // hooksだけは折りたたまれていても読む（issue #741。未信頼のhookに気付けないまま
    // 実行されるのを避けるため、起動コスト1回と引き換えにする）。他のセクションは
    // 展開されるまで取得しに行かない
    expect(ensureSectionLoadedCalls.sort()).toEqual(['claudeHooks', 'codexHooks']);
  });

  it('toggleSectionを受け取ると、そのセクションだけensureSectionLoadedを呼び、状態を送り返す', async () => {
    const { settings, ensureSectionLoadedCalls } = fakeSettingsProvider();
    const { logger } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view, sent, simulateMessage } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();
    const before = stateMessagesOf(sent).length;

    await simulateMessage({ type: 'toggleSection', id: 'codexMcp' });

    // hooksの先読み（issue #741）とは別に、展開されたセクションだけが読まれる
    expect(ensureSectionLoadedCalls.filter((id) => !id.endsWith('Hooks'))).toEqual(['codexMcp']);
    expect(stateMessagesOf(sent).length).toBeGreaterThan(before);
  });

  it('retrySectionを受け取ると、取得済みでもそのセクションを読み直して送り返す（issue #745）', async () => {
    const { settings, reloadSectionCalls, ensureSectionLoadedCalls } = fakeSettingsProvider();
    const { logger } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view, sent, simulateMessage } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();
    const before = stateMessagesOf(sent).length;

    await simulateMessage({ type: 'retrySection', id: 'codexMcp' });

    // 失敗したセクションも取得済みとして記録されているため、ensureSectionLoadedでは
    // 何も起きない。必ず読み直す方（reloadSection）を通すこと
    expect(reloadSectionCalls).toEqual(['codexMcp']);
    expect(ensureSectionLoadedCalls).not.toContain('codexMcp');
    expect(stateMessagesOf(sent).length).toBeGreaterThan(before);
  });

  it('不正なセクション識別子のretrySectionは読み直さず警告だけ出す（issue #745）', async () => {
    const { settings, reloadSectionCalls } = fakeSettingsProvider();
    const { logger, warnings } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view, simulateMessage } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();

    await simulateMessage({ type: 'retrySection', id: 'notASection' });

    expect(reloadSectionCalls).toEqual([]);
    expect(warnings.some((w) => w.includes('notASection'))).toBe(true);
  });

  it('不正なセクション識別子は無視し、警告を出すだけでensureSectionLoadedを呼ばない', async () => {
    const { settings, ensureSectionLoadedCalls } = fakeSettingsProvider();
    const { logger, warnings } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view, simulateMessage } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();

    await simulateMessage({ type: 'toggleSection', id: 'notASection' });

    // hooksの先読み（issue #741）以外は何も読まれない
    expect(ensureSectionLoadedCalls.filter((id) => !id.endsWith('Hooks'))).toEqual([]);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it(
    '取得中のセクションはsettings.loadingSectionsからそのままstate.loadingSectionsへ' +
      '転送される（issue #225 レビュー指摘1）',
    async () => {
      const { settings, setLoadingSections } = fakeSettingsProvider();
      const { logger } = fakeLogger();
      const provider = new ControlPanelViewProvider(settings, logger);
      const { view, sent } = fakeWebviewView();

      // セクションAが取得中である状態を模す。別セクションの操作でstateが再送されても
      // Aの取得中状態が反映され続けることを確かめたいので、resolveWebviewView前に
      // セットしておく
      setLoadingSections(['codexMcp']);
      provider.resolveWebviewView(view as never);
      await flushAsync();

      const states = stateMessagesOf(sent) as { state: { loadingSections: string[] } }[];
      expect(states.length).toBeGreaterThan(0);
      const last = states[states.length - 1];
      expect(last?.state.loadingSections).toEqual(['codexMcp']);
    },
  );
});

describe('ControlPanelViewProvider.revealSection（issue #227、ホスト→webviewの逆向き経路）', () => {
  it('パネルを開いた状態でrevealSectionを呼ぶと、openSectionメッセージを対象セクションのidで送る', async () => {
    const { settings } = fakeSettingsProvider();
    const { logger } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view, sent } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();

    provider.revealSection('codexImport');

    expect(sent).toContainEqual({ type: 'openSection', id: 'codexImport' });
  });

  it('パネルを一度も開いていない（viewが無い）間は何もしない（例外を投げない）', () => {
    const { settings } = fakeSettingsProvider();
    const { logger } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);

    expect(() => provider.revealSection('codexImport')).not.toThrow();
  });
});

describe('ControlPanelViewProvider（issue #358、パネル破棄時の参照クリア）', () => {
  it('viewが破棄されると参照をクリアし、以後のrevealSection/refreshは何もしない（例外を投げない）', async () => {
    const { settings } = fakeSettingsProvider();
    const { logger } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view, sent, simulateDispose } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();
    sent.length = 0;

    simulateDispose();

    expect(() => provider.revealSection('codexImport')).not.toThrow();
    await expect(provider.refresh()).resolves.toBeUndefined();
    // 破棄後は送り先（this.view）が無いので何も送られない
    expect(sent).toEqual([]);
  });
});

/** `ControlPanelViewProvider` が実際に出すHTML。 */
const renderedHtml = async (): Promise<string> => {
  const { settings } = fakeSettingsProvider();
  const { logger } = fakeLogger();
  const provider = new ControlPanelViewProvider(settings, logger);
  const { view } = fakeWebviewView();
  provider.resolveWebviewView(view as never);
  await flushAsync();
  return (view.webview as { html: string }).html;
};

describe('セクション見出しのアイコン（issue #739）', () => {
  it('すべてのセクション見出しにアイコンが入っている', async () => {
    const html = await renderedHtml();
    const summaries = html.match(/<summary class="sectionTitle">[\s\S]*?<\/summary>/g) ?? [];
    // 陽性対照: 見出しが1つも拾えないとこの検査は何も確かめていない
    expect(summaries.length).toBeGreaterThan(0);
    for (const summary of summaries) {
      expect(summary.includes('<span class="sectionIcon">'), `アイコンが無い: ${summary}`).toBe(
        true,
      );
    }
  });

  it('アイコンは見出しの文字より前に置く', async () => {
    const html = await renderedHtml();
    // 後ろに付くと、見出しを縦に走査するときの手掛かりにならない
    expect(html).not.toMatch(/<summary class="sectionTitle">[^<]/);
  });

  it('codiconのwebfontや外部の画像を読み込まない', async () => {
    const html = await renderedHtml();
    // webviewのCSPは default-src 'none' で font-src も img-src も開けていない。
    // 読み込む書き方を混ぜると、アイコンが黙って出なくなる
    expect(html).not.toContain('codicon');
    expect(html).not.toContain('@font-face');
    expect(html).not.toMatch(/<img\b/);
  });

  it('アイコンの色をテーマに従わせる（currentColorのみを使う）', () => {
    for (const [name, svg] of Object.entries(SECTION_ICONS)) {
      expect(svg.includes('currentColor'), `${name} が currentColor を使っていない`).toBe(true);
      // 生の色値を書くと、テーマによっては背景と同化する
      expect(svg, `${name} に色値が直書きされている`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      // 見出しの文字が同じ情報を持つので、読み上げでは飛ばす
      expect(svg.includes('aria-hidden="true"'), `${name} が aria-hidden でない`).toBe(true);
    }
  });
});

describe('承認レベルを常時表示のラジオにする（issue #744）', () => {
  /** name属性で束ねられたラジオのvalueを、出てくる順に取り出す。 */
  const radioValues = (html: string, name: string): string[] => {
    const values: string[] = [];
    const re = new RegExp(`<input type="radio" name="${name}" value="(\\w+)">`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const value = m[1];
      if (value !== undefined) {
        values.push(value);
      }
    }
    return values;
  };

  it('Codex側とClaude Code側の両方に、全レベルのラジオが並んでいる', async () => {
    const html = await renderedHtml();
    // 並びは APPROVAL_LEVELS の宣言順（安全な順）と同じでなければならない。
    // ここがずれると、上から順に危険になっていくという読み方が崩れる
    expect(radioValues(html, 'approvalLevel')).toEqual([...APPROVAL_LEVELS]);
    expect(radioValues(html, 'claudeApprovalLevel')).toEqual([...APPROVAL_LEVELS]);
  });

  it('開かないと選択肢が見えない<select>へ戻っていない', async () => {
    const html = await renderedHtml();
    expect(html).not.toContain('<select id="approvalLevel">');
    expect(html).not.toContain('<select id="claudeApprovalLevel">');
    expect(html).toContain('<div class="levelGroup" id="approvalLevel" role="radiogroup"');
  });

  it('表示名と1行説明がHTMLに入っている（選ばなくても全部読める）', async () => {
    const html = await renderedHtml();
    for (const level of APPROVAL_LEVELS) {
      expect(html, `${level} の表示名が無い`).toContain(APPROVAL_LEVEL_LABELS[level]);
      expect(html, `${level} の説明が無い`).toContain(APPROVAL_LEVEL_DESCRIPTIONS[level]);
    }
  });

  it('保護を全て外すレベルにだけ注意用のクラスが付く', async () => {
    const html = await renderedHtml();
    const unsafe = APPROVAL_LEVELS.filter((level) => isUnsafeLevel(level));
    // 陽性対照: 対象が0件だとこの検査は何も確かめていない
    expect(unsafe.length).toBeGreaterThan(0);
    const marked = (html.match(/class="levelOption levelOption-unsafe"/g) ?? []).length;
    // Codex側とClaude Code側で2組ぶん出る
    expect(marked).toBe(unsafe.length * 2);
  });

  it('グループにラベルが結び付いている（読み上げで何の選択か分かる）', async () => {
    const html = await renderedHtml();
    expect(html).toContain('aria-labelledby="approvalLevelLabel"');
    expect(html).toContain('id="approvalLevelLabel"');
    expect(html).toContain('aria-labelledby="claudeApprovalLevelLabel"');
    expect(html).toContain('id="claudeApprovalLevelLabel"');
  });
});

describe('CSPを`chatCsp()`へ集約する（issue #420）', () => {
  it('生成されるCSP文字列は、集約前に手組みしていたものとバイト単位で変わらない', async () => {
    const { settings } = fakeSettingsProvider();
    const { logger } = fakeLogger();
    const provider = new ControlPanelViewProvider(settings, logger);
    const { view } = fakeWebviewView();

    provider.resolveWebviewView(view as never);
    await flushAsync();

    const html = (view.webview as { html: string }).html;
    const match = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/);
    expect(match).not.toBeNull();
    const actualCsp = match?.[1] ?? '';

    // nonceは`render()`のたびに乱数で変わるため、実際に埋め込まれたnonceを抜き出して
    // 期待値の組み立てに使う（値そのものの一致ではなく、組み立て方が変わっていないことを見る）
    const nonceMatch = actualCsp.match(/script-src 'nonce-([^']+)'/);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch?.[1] ?? '';

    // 集約前にこのファイルへ直接手組みしていたディレクティブ列
    // （`"default-src 'none'"`, `style-src ${cspSource} 'unsafe-inline'`,
    // `script-src 'nonce-${nonce}'`を`; `で結合）と同一の値になることを確かめる。
    // この画面は画像を扱わないため`includeImgData: false`（既定はtrueで`img-src data:`が付く）
    const expectedCsp = chatCsp('https://fake-webview.test', nonce, { includeImgData: false });

    expect(actualCsp).toBe(expectedCsp);
    expect(actualCsp).toBe(
      "default-src 'none'; style-src https://fake-webview.test 'unsafe-inline'; " +
        `script-src 'nonce-${nonce}'`,
    );
  });
});

describe('設定の保存（Issue #2848）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const messages = [
    { type: 'update', key: 'model', value: 'x' },
    { type: 'updateClaude', key: 'effort', value: 'high' },
    { type: 'updateApprovalLevel', provider: 'codex', level: APPROVAL_LEVELS[0] },
  ];

  const change = async (message: unknown, save: () => Promise<boolean>) => {
    const { settings } = fakeSettingsProvider();
    // 保存より前に描き直しても、選び直した表示は戻らない。保存を始めた時点から数える
    let before = Number.NaN;
    const counted = () => {
      before = stateMessagesOf(sent).length;
      return save();
    };
    const provider = new ControlPanelViewProvider(
      Object.assign(settings, {
        update: counted,
        updateClaude: counted,
        updateApprovalLevel: counted,
      }),
      fakeLogger().logger,
    );
    const { view, sent, simulateMessage } = fakeWebviewView();
    provider.resolveWebviewView(view as never);
    await flushAsync();
    const showError = vi.spyOn(fakeWindow, 'showErrorMessage');
    await simulateMessage(message);
    return { showError, posted: stateMessagesOf(sent).length - before };
  };

  it.each(messages)('$type: 失敗したら理由を出し、今の値で描き直す', async (message) => {
    const { showError, posted } = await change(message, () =>
      Promise.reject(new Error('ENOSPC: no space left on device, write')),
    );
    expect(showError.mock.calls.map((c) => c[0])).toEqual([
      '設定を変えられませんでした: ENOSPC: no space left on device, write',
    ]);
    expect(posted).toBe(1);
  });

  it.each(messages)('$type: 保存できたら、エラーを出さずに描き直す', async (message) => {
    const { showError, posted } = await change(message, () => Promise.resolve(true));
    expect(showError).not.toHaveBeenCalled();
    expect(posted).toBe(1);
  });
});
