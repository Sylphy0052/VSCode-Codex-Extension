import { codexLoginCommand } from '../codex/spawnEnv';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { AntigravityChats } from '../antigravity/chat';
import { AGY_MODES } from '../antigravity/protocol';
import {
  describeIdentity,
  isValidAccountId,
  REGISTER_CURRENT_ACCOUNT_LABEL,
  type ClaudeAccountStore,
  type SavedAccountsSnapshot,
} from '../claude/accountStore';
import { APPROVAL_MODES, SANDBOX_MODES } from '../codex/types';
import {
  formatResetsIn,
  formatWindow,
  formatWindowLabel,
  severityOf,
  type UsageSeverity,
  type UsageSnapshot,
} from '../codex/usage';
import type { Logger } from '../log';
import {
  isValidSkillDirName,
  notifyExtensionSkillRootsChanged,
  type UserSkillStore,
} from '../provider/extensionSkills';
import {
  APPROVAL_LEVELS,
  APPROVAL_LEVEL_DESCRIPTIONS,
  APPROVAL_LEVEL_LABELS,
  approvalLevelMeta,
  isApprovalLevel,
  isUnsafeLevel,
} from '../provider/approvalLevel';
import { isProviderId } from '../provider/id';
import type { ImportHistoryItemTypeResultView, ImportHistorySnapshot } from '../provider/import';
import { chatCsp } from './chatCsp';
import { trackWebviewInputFocus } from './chatInputFocus';
import { sectionIcon } from './controlPanelIcons';
import { buildPanelAlert, type PanelAlert } from './controlPanelAlerts';
import { controlPanelScript } from './controlPanelScript';
import { controlPanelStyles } from './controlPanelStyles';
import { buildSectionSummaries, type SectionSummaries } from './controlPanelSummaries';
import { formatAbsoluteTime } from './relativeTime';
import { typeLoginCommand } from './loginTerminal';
import {
  isClaudeEditableKey,
  isEditableKey,
  isSectionId,
  type ClaudeSettingsSnapshot,
  type SectionId,
  type SettingsProvider,
  type SettingsSnapshot,
} from './settingsProvider';

interface UsageView {
  percent: number;
  windowLabel: string;
  resets: string;
  /** 窓が2つ以上あるときの内訳（issue #1212）。1つならバーと重複するので空。 */
  windows: string[];
  plan: string;
  credits: string;
  capturedAt: string;
  severity: UsageSeverity;
}

/** インポート履歴の表示用整形（`completedAtMs` を文字列にする）。issue #36。 */
interface ImportHistoryEntryDisplay {
  importId: string;
  completedAt: string;
  providerId: string | undefined;
  results: ImportHistoryItemTypeResultView[];
}

type ImportHistoryDisplaySnapshot =
  { ok: true; entries: ImportHistoryEntryDisplay[] } | { ok: false; reason: string };

interface PanelState extends Omit<SettingsSnapshot, 'importHistory'> {
  usage: UsageView | undefined;
  claude: ClaudeSettingsSnapshot;
  importHistory: ImportHistoryDisplaySnapshot;
  /**
   * 取得中のセクション（issue #225 レビュー指摘1）。webview側はここに載っている
   * セクションを「取得できませんでした」ではなく「読み込み中」として描画する
   * （応答待ちの間に別セクションの操作で先に`state`が届いても、誤って失敗表示に
   * 化けないようにするため）。
   */
  loadingSections: SectionId[];
  /**
   * 先頭に出す異常のまとめ（issue #741）。無ければ`undefined`＝帯を出さない。
   * 判定は`controlPanelAlerts.ts`。
   */
  alert: PanelAlert | undefined;
  /**
   * 折りたたまれたセクションの見出しに出す集計（issue #740）。
   * 載っていないセクションは何も出さない。集計は`controlPanelSummaries.ts`。
   */
  sectionSummaries: SectionSummaries;
  /**
   * 画面から追加した利用者skillのディレクトリ名（Issue #1820）。CLIの一覧とは別に、
   * 拡張機能が持つディレクトリを直接読む。削除ボタンはここに載るものにだけ出す。
   */
  userSkills: string[];
  /**
   * 登録したClaude Codeのアカウント（Issue #1921）。トークンは含まない。
   * 保存先を渡されていなければ `undefined` で、一覧も登録ボタンも出さない。
   */
  claudeAccounts: SavedAccountsSnapshot | undefined;
}

/** アカウントの切り替えに要るもの（Issue #1921）。 */
export interface ClaudeAccountDeps {
  store: ClaudeAccountStore;
  /**
   * 手動で切り替える直前に呼ぶ。切り替え前のアカウントの使用率を取り直す（Issue #1955）。
   * 使用率は稼働中のアカウントでしか取れないので、切り替えはこの完了を待つ。
   */
  beforeSwitch?(): Promise<void>;
  /** 手動で切り替えた後に呼ぶ。切り替え後のアカウントの使用率を取り直す（Issue #1955）。 */
  onSwitched?(): Promise<void>;
}

/**
 * サイドバーの操作パネル。モデル・reasoning effort・承認方法・sandboxを切り替える。
 *
 * ここでの変更は「次に開くセッション」に効く。実行中のセッションはCodex TUI側の
 * スラッシュコマンドで変更する（描画をTUIに委ねる構成上の帰結）。
 */
export class ControlPanelViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'codex.controlPanel';

  private view: vscode.WebviewView | undefined;
  private pendingAgyAccount = false;
  private usage: UsageSnapshot | undefined;
  private readonly agyRequests = new Map<string, AbortController>();

  constructor(
    private readonly settings: SettingsProvider,
    private readonly log: Logger,
    /** ビューのタイトル横に出す拡張のバージョン（issue #1364）。未指定なら何も出さない。 */
    private readonly version?: string,
    /** 利用者skillの置き場（Issue #1820）。未指定なら追加・削除の操作を受け付けない。 */
    private readonly userSkills?: UserSkillStore,
    /** Claude Codeのアカウントの保存先（Issue #1921）。未指定なら切り替えの操作を受け付けない。 */
    private readonly claudeAccounts?: ClaudeAccountDeps,
    private readonly antigravity?: Pick<AntigravityChats, 'sidebarData' | 'sidebarAction' | 'open'>,
    /** 設定`codexHome`の解決後のホーム。空なら`codex login`をそのまま入力する（Issue #2427）。 */
    private readonly codexLoginHome?: () => string | undefined,
  ) {}

  refreshAgyMcp(): void {
    void this.view?.webview.postMessage({ type: 'agyMcpChanged' });
  }

  /** 使用量が更新されたときに外から差し込む。読み取りはUsageReaderの責務。 */
  setUsage(snapshot: UsageSnapshot | undefined): void {
    this.usage = snapshot;
    void this.post();
  }

  /**
   * 指定したセクションを展開させる（issue #227、design.md §14.34）。
   *
   * webview→ホストの`toggleSection`（セクションを展開したときの遅延取得、issue #225）とは
   * 逆向き（ホスト→webview）の経路がこれまで無かったため、新しく`openSection`メッセージを
   * 追加した。webview側（`controlPanelScript.ts`）はこれを受けてプロバイダのタブを
   * 切り替え、対象の`<details>`を`open = true`にする。それが`toggle`イベントを起こし、
   * 既存の`toggleSection`往復（→`ensureSectionLoaded`）へそのまま合流する。
   *
   * Agyの会話タブから初めて設定を開く場合は、Webviewの準備が済むまで要求を保留する。
   * 呼び出し側（`extension.ts`）は`codex.controlPanel.focus`コマンドで先にパネル自体を
   * 開いてから呼ぶ（`codex.showUsage`コマンドと同じ順序）。
   */
  revealSection(id: SectionId | 'agyAccount'): void {
    // 非表示中にWebviewが再生成される場合にも、表示の確認が届くまでreadyで再送する。
    if (id === 'agyAccount') this.pendingAgyAccount = true;
    void this.view?.webview.postMessage({ type: 'openSection', id });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    if (this.version !== undefined) {
      view.description = `v${this.version}`;
    }
    view.webview.options = { enableScripts: true };
    trackWebviewInputFocus(view);
    view.webview.html = this.render(view.webview);

    view.webview.onDidReceiveMessage((message: unknown) => {
      void this.handleMessage(message);
    });

    // パネルが破棄されたら参照をクリアする。chatView.tsのteardown（entry.panel = undefined）と
    // 同じく、破棄後にrevealSection/postが古いviewへpostMessageし続けないようにする。
    view.onDidDispose(() => {
      for (const request of this.agyRequests.values()) request.abort();
      this.agyRequests.clear();
      this.pendingAgyAccount = false;
      this.view = undefined;
    });

    void this.refresh();
  }

  /** 設定やカタログの変化をパネルへ反映する。 */
  async refresh(): Promise<void> {
    if (this.view === undefined) {
      return;
    }
    // 非表示の間はチャットと共有する値だけ読み直す（Issue #2336）。残りは、再表示で
    // 作り直されるwebviewの`ready`がここを呼び直して読む
    if (this.view.visible === false) {
      await this.settings.loadShared();
      return;
    }
    await this.settings.load();
    await this.loadHooksForAlert();
    await this.post();
  }

  /**
   * hooksは折りたたまれていても読む（issue #741）。
   *
   * 他のセクションは開いたときにだけ読む（issue #225。パネルを開いた直後にCLIを
   * いくつも起動しないため）が、hooksだけは例外にする。hooksは任意のコマンドを実行する
   * 仕組みで、未信頼のものがあることに気付けないまま実行されるのが最悪の結果になる。
   * 起動コスト1回と引き換えにしてよい。
   *
   * `ensureSectionLoaded`は既に取得済みなら何もしないため、2回目以降の`refresh`で
   * 余計な起動は増えない（`load()`が展開済みセクションとして読み直す対象にはなる）。
   */
  private async loadHooksForAlert(): Promise<void> {
    await Promise.all([
      this.settings.ensureSectionLoaded('codexHooks'),
      this.settings.ensureSectionLoaded('claudeHooks'),
    ]);
  }

  async refreshModelCatalog(): Promise<void> {
    await this.post();
  }

  /** 記録したアカウントの使用率を一覧へ反映する（Issue #1955）。設定は読み直さない。 */
  async refreshClaudeAccounts(): Promise<void> {
    // 2分ごとのポーリングから呼ばれる。設定パネル全体は組み立てず、アカウント一覧だけを送る
    if (this.view?.visible === false) return;
    const claudeAccounts = await this.claudeAccounts?.store.list();
    await this.view?.webview.postMessage({ type: 'claudeAccounts', claudeAccounts });
  }

  private async post(): Promise<void> {
    // 非表示のwebviewは残らないため、送っても届かない
    if (this.view?.visible === false) return;
    const [userSkills, claudeAccounts] = await Promise.all([
      this.userSkills?.list() ?? Promise.resolve([]),
      this.claudeAccounts?.store.list(),
    ]);
    await this.view?.webview.postMessage({
      type: 'state',
      state: this.buildState(userSkills, claudeAccounts),
    });
  }

  private buildState(
    userSkills: string[],
    claudeAccounts: SavedAccountsSnapshot | undefined,
  ): PanelState {
    const snapshot = this.settings.snapshot();
    const claude = this.settings.claudeSnapshot();
    return {
      ...snapshot,
      usage: buildUsageView(this.usage),
      claude,
      importHistory: buildImportHistoryView(snapshot.importHistory),
      loadingSections: this.settings.loadingSections,
      // 折りたたまれたセクションの中にしか出ていない異常を最上部へ引き上げる（issue #741）。
      // 判定はホスト側で行い、webviewへは結果だけを渡す
      alert: buildPanelAlert({
        codexHooks: snapshot.hooks,
        claudeHooks: claude.hooks,
        codexMcp: snapshot.mcpServers,
        claudeMcp: claude.mcpServers,
        loadedSections: this.settings.loadedSectionIds,
      }),
      // 閉じたままでも中身の状態が読めるようにする（issue #740）
      sectionSummaries: buildSectionSummaries({
        codexMcp: snapshot.mcpServers,
        codexHooks: snapshot.hooks,
        codexSkills: snapshot.skills,
        codexPlugins: snapshot.plugins,
        codexApps: snapshot.apps,
        claudeMcp: claude.mcpServers,
        claudeHooks: claude.hooks,
        claudeSkills: claude.skills,
        claudePlugins: claude.plugins,
        loadedSections: this.settings.loadedSectionIds,
      }),
      userSkills,
      claudeAccounts,
    };
  }

  /** 利用者skillをフォルダから追加する（Issue #1820）。フォルダは写して持つ。 */
  private async addUserSkill(): Promise<void> {
    if (this.userSkills === undefined) {
      return;
    }
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'skillとして追加',
      title: 'SKILL.mdを含むフォルダを選ぶ',
    });
    const folder = picked?.[0];
    if (folder === undefined) {
      return;
    }
    // 写した中身は以後すべての会話へ読み込まれる。ホームのskillと同じ信頼で扱うため確かめる
    const consent = await vscode.window.showWarningMessage(
      `${folder.fsPath} をskillとして追加しますか？SKILL.mdと同じフォルダのファイルは、拡張機能から開く全ての会話でCodex・Claude Codeへ読み込まれます。信頼できるフォルダだけを追加してください。`,
      { modal: true },
      '追加',
    );
    if (consent !== '追加') {
      return;
    }
    const result = await this.userSkills.add(folder.fsPath);
    if (!result.ok) {
      void vscode.window.showErrorMessage(`skillを追加できませんでした: ${result.reason}`);
      return;
    }
    notifyExtensionSkillRootsChanged();
    void vscode.window.showInformationMessage(
      `skill「${result.name}」を追加しました。次に開く会話から使えます`,
    );
    await this.refresh();
  }

  /** 利用者skillを消す（Issue #1820）。取り消せないため確認してから消す。 */
  private async removeUserSkill(name: string): Promise<void> {
    // webviewから来た名前をダイアログへ出す前に形を確かめる
    if (this.userSkills === undefined || !isValidSkillDirName(name)) {
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      `skill「${name}」を削除しますか？拡張機能が持つ写しを消します（元のフォルダは消しません）。`,
      { modal: true },
      '削除',
    );
    if (choice !== '削除') {
      return;
    }
    const result = await this.userSkills.remove(name);
    if (!result.ok) {
      void vscode.window.showErrorMessage(`skillを削除できませんでした: ${result.reason}`);
      return;
    }
    notifyExtensionSkillRootsChanged();
    await this.refresh();
  }

  private async handleMessage(message: unknown): Promise<void> {
    if (typeof message !== 'object' || message === null) {
      return;
    }
    const m = message as Record<string, unknown>;

    if (m['type'] === 'agyAccountShown') {
      this.pendingAgyAccount = false;
      return;
    }

    if (m['type'] === 'ready') {
      if (this.pendingAgyAccount) this.revealSection('agyAccount');
      await this.refresh();
      return;
    }

    if (m['type'] === 'toggleSection') {
      // セクションを展開したときの遅延取得（issue #225）。未取得なら取得し、
      // 取得済みならCLIを起動し直さずに現在の状態をそのまま送り返す
      // （webview側は応答を待つあいだ読み込み中の表示を出している）
      const id = m['id'];
      if (!isSectionId(id)) {
        this.log.warn(`セクションの展開要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.settings.ensureSectionLoaded(id);
      await this.post();
      return;
    }

    if (m['type'] === 'retrySection') {
      // 取得に失敗した一覧の「再試行」（issue #745）。失敗したセクションも取得済みとして
      // 記録されているため、`ensureSectionLoaded` ではなく必ず読み直す方を呼ぶ
      const id = m['id'];
      if (!isSectionId(id)) {
        this.log.warn(`セクションの再取得要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.settings.reloadSection(id);
      await this.post();
      return;
    }

    const section = m['type'];
    if (
      this.antigravity &&
      (section === 'agyModels' || section === 'agyAccount' || section === 'agyMcp')
    ) {
      this.agyRequests.get(section)?.abort();
      const request = new AbortController();
      this.agyRequests.set(section, request);
      const webview = this.view?.webview;
      try {
        const items = await this.antigravity.sidebarData(section, request.signal);
        if (!request.signal.aborted) await webview?.postMessage({ type: section, items });
      } catch {
        if (!request.signal.aborted) {
          const errors = {
            agyModels:
              'モデル一覧を取得できません。信頼済みのフォルダーで「アカウント」のログイン状態を確認してください。',
            agyAccount:
              'ログイン状態を確認できません。信頼済みのフォルダーとCLIを確認してください。',
            agyMcp: 'MCP設定を読み込めません。作業フォルダーとmcp_config.jsonを確認してください。',
          };
          await webview?.postMessage({ type: section, error: errors[section] });
        }
      } finally {
        if (this.agyRequests.get(section) === request) this.agyRequests.delete(section);
      }
      return;
    }

    if (this.antigravity && (section === 'agyLogin' || section === 'agyChangeMcp')) {
      if (this.agyRequests.has(section)) return;
      const request = new AbortController();
      this.agyRequests.set(section, request);
      const webview = this.view?.webview;
      try {
        await this.antigravity.sidebarAction(m, request.signal);
      } catch (e) {
        if (!request.signal.aborted) {
          const message =
            section === 'agyLogin'
              ? 'ログインを確認できませんでした。'
              : 'MCP設定を変更できませんでした。';
          void vscode.window.showErrorMessage(
            e instanceof Error && !('code' in e) ? e.message : message,
          );
        }
      } finally {
        if (this.agyRequests.get(section) === request) this.agyRequests.delete(section);
        if (!request.signal.aborted) await webview?.postMessage({ type: 'agyDone', section });
      }
      return;
    }

    if (m['type'] === 'newSession' || m['type'] === 'antigravityHistory') {
      const provider = m['provider'];
      try {
        if (m['type'] === 'antigravityHistory') {
          await vscode.commands.executeCommand('antigravity.history');
        } else if (provider === 'antigravity' && this.antigravity) {
          const model = m['model'];
          const mode = m['mode'];
          if (
            typeof model !== 'string' ||
            typeof mode !== 'string' ||
            !AGY_MODES.some(([id]) => id === mode)
          )
            return;
          this.antigravity.open(undefined, {
            kind: 'new',
            ...(model || mode ? { sidebar: { model, mode } } : {}),
          });
        } else if (isProviderId(provider)) {
          await vscode.commands.executeCommand(`${provider}.newChat`);
        }
      } catch (e) {
        void vscode.window.showErrorMessage(
          `会話を開けませんでした: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return;
    }

    if (m['type'] === 'updateApprovalLevel') {
      // 承認レベル（3段階）はCodexでは3項目、Claude Codeでは1項目へ展開して書く。
      // どちらのプロバイダを触っているかはwebview側が渡す
      const provider = m['provider'];
      const level = m['level'];
      if (!isProviderId(provider) || !isApprovalLevel(level)) {
        this.log.warn(`承認レベルの変更要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.saveSetting(() => this.settings.updateApprovalLevel(provider, level));
      return;
    }

    if (m['type'] === 'updateClaude') {
      const key = m['key'];
      const value = m['value'];
      if (!isClaudeEditableKey(key) || typeof value !== 'string') {
        this.log.warn(`変更を許可していないキーです: ${String(key)}`);
        return;
      }
      await this.saveSetting(() => this.settings.updateClaude(key, value));
      return;
    }

    if (m['type'] === 'toggleMcp') {
      const cli = m['cli'];
      const name = m['name'];
      const enabled = m['enabled'];
      if ((cli !== 'codex' && cli !== 'claude') || typeof name !== 'string' || name === '') {
        this.log.warn(`MCPサーバーの切替要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.settings.toggleMcpServer(cli, name, enabled === true);
      // 成功/失敗にかかわらず、実際の状態を読み直してから表示する
      await this.refresh();
      return;
    }

    if (m['type'] === 'trustHook') {
      // Codex専用（issue #28）。Claude Codeには信頼を書き込む経路が無い
      const key = m['key'];
      const hash = m['hash'];
      if (typeof key !== 'string' || key === '' || typeof hash !== 'string' || hash === '') {
        this.log.warn(`hookの信頼要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.settings.trustCodexHook(key, hash);
      await this.refresh();
      return;
    }

    if (m['type'] === 'toggleSkill') {
      // Codex専用（issue #35）。Claude Codeには有効/無効を切り替える経路が無い
      const path = m['path'];
      const enabled = m['enabled'];
      if (typeof path !== 'string' || path === '') {
        this.log.warn(`skillの切替要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.settings.toggleCodexSkill(path, enabled === true);
      await this.refresh();
      return;
    }

    if (m['type'] === 'addUserSkill') {
      await this.addUserSkill();
      return;
    }

    if (m['type'] === 'removeUserSkill') {
      const name = m['name'];
      if (typeof name !== 'string' || name === '') {
        this.log.warn(`skillの削除要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.removeUserSkill(name);
      return;
    }

    if (m['type'] === 'reloadClaudeSkills') {
      // Claude Code専用（issue #202、design.md TP-90）。Codexには`reload_skills`に
      // 相当する制御要求が無く、一覧の取得自体は`refresh()`のたびに毎回新しく読んでいる
      // ため「読み直す」操作を別途持つ意味が無い（`skills/list`はforceReloadを渡さない
      // 限り単なる再読込であり、専用ボタンはClaude Codeにしか無い理由になる）
      await this.settings.reloadClaudeSkills();
      // 開いている会話があれば、そちらのプロセスへも送る。設定パネルの
      // `ClaudeSkillsProbe`は単発プロセスで、既に開いている会話には触れられないため、
      // VS Codeコマンド経由で`ClaudeChatViewManager`へ橋渡しする（`newSession`と同じ形）
      await vscode.commands.executeCommand('claude.reloadSkills');
      await this.post();
      return;
    }

    if (m['type'] === 'togglePlugin') {
      // Claude Code専用（issue #32）。Codexには有効/無効を切り替える経路が無い
      const cli = m['cli'];
      const id = m['id'];
      const scope = m['scope'];
      const enabled = m['enabled'];
      if (cli !== 'claude' || typeof id !== 'string' || id === '') {
        this.log.warn(`pluginの切替要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.settings.toggleClaudePlugin(
        id,
        typeof scope === 'string' ? scope : undefined,
        enabled === true,
      );
      await this.refresh();
      return;
    }

    if (m['type'] === 'uninstallPlugin') {
      const cli = m['cli'];
      const id = m['id'];
      const name = m['name'];
      const scope = m['scope'];
      if (
        (cli !== 'codex' && cli !== 'claude') ||
        typeof id !== 'string' ||
        id === '' ||
        typeof name !== 'string' ||
        name === ''
      ) {
        this.log.warn(`pluginのアンインストール要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      const result =
        cli === 'codex'
          ? await this.settings.uninstallCodexPlugin(id, name)
          : await this.settings.uninstallClaudePlugin(
              id,
              typeof scope === 'string' ? scope : undefined,
              name,
            );
      if (!result.ok && result.error !== undefined) {
        void vscode.window.showErrorMessage(
          `pluginをアンインストールできませんでした: ${result.error}`,
        );
      }
      await this.refresh();
      return;
    }

    if (m['type'] === 'installPlugin') {
      const cli = m['cli'];
      if (cli !== 'codex' && cli !== 'claude') {
        this.log.warn(`pluginのインストール要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      await this.installPlugin(cli);
      return;
    }

    if (m['type'] === 'runCodexImport') {
      // Codex専用（issue #36、design.md TP-57）。設定を書き換えうる操作のため、
      // `SettingsProvider.runCodexImport` 側で確認ダイアログを必ず挟む
      const keys = m['keys'];
      if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string')) {
        this.log.warn(`インポート実行要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      const result = await this.settings.runCodexImport(keys as string[]);
      if (!result.ok) {
        if (result.error !== undefined) {
          void vscode.window.showErrorMessage(`インポートを実行できませんでした: ${result.error}`);
        }
        await this.refresh();
        return;
      }
      if (result.results === undefined) {
        void vscode.window.showInformationMessage(
          `インポートを開始しました（importId: ${result.importId}）。完了の通知が届かなかったため、結果は下の履歴一覧で後から確認してください。`,
        );
      } else {
        const failed = result.results.filter((r) => r.failureCount > 0);
        if (failed.length > 0) {
          void vscode.window.showWarningMessage(
            `インポートが完了しましたが、一部失敗しました: ${failed.map((r) => r.label).join('、')}`,
          );
        } else {
          void vscode.window.showInformationMessage('インポートが完了しました。');
        }
      }
      await this.refresh();
      return;
    }

    if (m['type'] === 'logoutCodex') {
      await this.runAccountAction(() => this.settings.logoutCodex(), 'Codexからログアウト');
      return;
    }

    if (m['type'] === 'logoutClaude') {
      await this.runAccountAction(() => this.settings.logoutClaude(), 'Claude Codeからログアウト');
      return;
    }

    if (m['type'] === 'registerClaudeAccount') {
      await this.registerClaudeAccount();
      return;
    }

    if (
      m['type'] === 'switchClaudeAccount' ||
      m['type'] === 'renameClaudeAccount' ||
      m['type'] === 'moveClaudeAccount' ||
      m['type'] === 'removeClaudeAccount'
    ) {
      await this.claudeAccountAction(m);
      return;
    }

    if (m['type'] === 'loginCodexApiKey') {
      const apiKey = await vscode.window.showInputBox({
        title: 'OpenAIのAPIキーでログイン',
        prompt: 'APIキーを入力してください。値は画面にもログにも表示されません。',
        password: true,
        ignoreFocusOut: true,
      });
      // 空文字も含め未入力なら中止する（誤って空キーでログインを試みない）
      if (apiKey === undefined || apiKey === '') {
        return;
      }
      await this.runAccountAction(
        () => this.settings.loginCodexApiKey(apiKey),
        'CodexへAPIキーでログイン',
      );
      return;
    }

    if (m['type'] === 'openLoginTerminal') {
      const cli = m['cli'];
      if (cli !== 'codex' && cli !== 'claude') {
        this.log.warn(`ログイン用ターミナルの要求が不正です: ${JSON.stringify(m)}`);
        return;
      }
      openLoginTerminal(cli, this.codexLoginHome?.());
      return;
    }

    if (m['type'] !== 'update') {
      return;
    }

    const key = m['key'];
    const value = m['value'];
    if (!isEditableKey(key) || typeof value !== 'string') {
      this.log.warn(`変更を許可していないキーです: ${String(key)}`);
      return;
    }

    await this.saveSetting(() => this.settings.update(key, value));
  }

  /**
   * 設定を保存し、画面を今の値で描き直す。取り消したときも失敗したときも、選び直した表示を
   * 実際に効いている値へ戻す必要がある。失敗を捨てると、変わったように見えたまま前の設定で動く
   * （Issue #2848）。
   */
  private async saveSetting(save: () => Promise<boolean>): Promise<void> {
    try {
      await save();
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.log.error(`設定を保存できませんでした: ${reason}`);
      void vscode.window.showErrorMessage(`設定を変えられませんでした: ${reason}`);
    }
    await this.post();
  }

  /**
   * pluginをインストールする（issue #32）。
   *
   * どちらも名前をテキスト入力で受ける（既存の `loginCodexApiKey` と同じ
   * `showInputBox` パターン）。Codexは `plugin/install` が名前だけでは対象を特定できない
   * （マーケットプレイスの指定が要る。スキーマ根拠）ため、続けてマーケットプレイスを
   * `showQuickPick` で選ばせる。確認ダイアログ（「何をどこから入れるか」の明示）は
   * `SettingsProvider.installCodexPlugin` / `installClaudePlugin` 側で必ず挟む。
   */
  private async installPlugin(cli: 'codex' | 'claude'): Promise<void> {
    const pluginName = await vscode.window.showInputBox({
      title: 'pluginをインストール',
      prompt:
        cli === 'codex'
          ? 'インストールするpluginの名前を入力してください（例: github）'
          : 'インストールするpluginを入力してください（例: name または name@marketplace）',
      ignoreFocusOut: true,
    });
    if (pluginName === undefined || pluginName === '') {
      return;
    }

    if (cli === 'claude') {
      await this.runAccountAction(
        () => this.settings.installClaudePlugin(pluginName),
        'pluginのインストール',
      );
      return;
    }

    const snapshot = this.settings.snapshot().plugins;
    const marketplaces = snapshot.ok ? snapshot.marketplaces : [];
    if (marketplaces.length === 0) {
      void vscode.window.showErrorMessage(
        'マーケットプレイスの一覧を取得できていないため、インストールできません。',
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      marketplaces.map((m) => ({
        label: m.displayName ?? m.name,
        description: m.name,
        marketplace: m,
      })),
      { title: 'インストール元のマーケットプレイスを選択', ignoreFocusOut: true },
    );
    if (picked === undefined) {
      return;
    }
    await this.runAccountAction(
      () =>
        this.settings.installCodexPlugin(pluginName, {
          name: picked.marketplace.name,
          path: picked.marketplace.path,
        }),
      'pluginのインストール',
    );
  }

  /** 今の `.credentials.json` を表示名を付けて登録する（Issue #1921）。 */
  private async registerClaudeAccount(): Promise<void> {
    if (this.claudeAccounts === undefined) {
      return;
    }
    const { store } = this.claudeAccounts;
    const name = await vscode.window.showInputBox({
      title: '今のClaude Codeのアカウントを登録',
      prompt: '一覧に出す表示名を入力してください（日本語も使えます）',
      value: (await store.liveEmail()) ?? '',
      ignoreFocusOut: true,
    });
    if (name === undefined) {
      return;
    }
    await this.runStoreAction(() => store.register(name), 'アカウントの登録');
  }

  /**
   * 登録済みアカウントへの操作（Issue #1921）。webviewから来た `<id>` は形と登録済みかを
   * 確かめてから使う（パスの組み立てに `..` などを通さない）。
   */
  private async claudeAccountAction(m: Record<string, unknown>): Promise<void> {
    if (this.claudeAccounts === undefined) {
      return;
    }
    const { store } = this.claudeAccounts;
    const id = m['id'];
    if (!isValidAccountId(id) || !(await store.isRegistered(id))) {
      this.log.warn(`アカウントの操作要求が不正です: ${String(m['type'])}`);
      // 別のウィンドウで削除された行などを押した場合に、一覧を今の状態へ戻す
      await this.refresh();
      return;
    }
    const name = await store.displayName(id);

    if (m['type'] === 'switchClaudeAccount') {
      const choice = await vscode.window.showWarningMessage(
        `Claude Codeのアカウントを「${name}」へ切り替えますか？切り替えは開いている全てのVS Codeウィンドウ・全ての会話に一度に効きます。`,
        { modal: true },
        '切り替え',
      );
      if (choice !== '切り替え') {
        return;
      }
      await this.runAccountAction(
        () => this.switchClaudeAccount(store, id),
        'アカウントの切り替え',
      );
      return;
    }

    if (m['type'] === 'renameClaudeAccount') {
      const next = await vscode.window.showInputBox({
        title: 'アカウントの表示名を変更',
        prompt: '一覧に出す表示名を入力してください（日本語も使えます）',
        value: name,
        ignoreFocusOut: true,
      });
      if (next === undefined) {
        return;
      }
      await this.runStoreAction(() => store.rename(id, next), '表示名の変更');
      return;
    }

    if (m['type'] === 'moveClaudeAccount') {
      const direction = m['direction'];
      if (direction !== 'up' && direction !== 'down') {
        return;
      }
      await this.runStoreAction(() => store.move(id, direction), '優先度の変更');
      return;
    }

    const choice = await vscode.window.showWarningMessage(
      `アカウント「${name}」の登録を削除しますか？退避した認証ファイルを消します。もう一度使うにはログインし直して登録する必要があります。`,
      { modal: true },
      '削除',
    );
    if (choice !== '削除') {
      return;
    }
    await this.runStoreAction(() => store.remove(id), '登録の削除');
  }

  /**
   * 切り替える。稼働中のアカウントに同一性の記録が無く照合できないときは、今ログインして
   * いるアカウントが稼働中のアカウントのものかを利用者に確かめ、記録してから切り替え直す。
   */
  private async switchClaudeAccount(
    store: ClaudeAccountStore,
    id: string,
  ): Promise<{ ok: true } | { ok: false; error: string | undefined }> {
    if ((await store.currentId()) !== id) {
      // 取得できなくても切り替えは続ける
      await this.claudeAccounts
        ?.beforeSwitch?.()
        .catch((e: unknown) =>
          this.log.warn(
            `切り替え前のアカウントの使用率を取得できませんでした: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
    }
    // 取得の後に自動切り替えが走っていることがあるので、稼働中のアカウントを取り直す
    const previousId = await store.currentId();
    let result = await store.switchTo(id);
    if (!result.ok && result.confirmCurrent !== undefined) {
      const { id: currentId, name: currentName, live, plan } = result.confirmCurrent;
      const who =
        plan === undefined ? describeIdentity(live) : `${describeIdentity(live)}・${plan}`;
      const choice = await vscode.window.showWarningMessage(
        `今ログインしているアカウント（${who}）は、稼働中として記録した「${currentName}」と同じアカウントですか？同じなら「${currentName}」に記録してから切り替えます。違う場合は取り消し、先に「${REGISTER_CURRENT_ACCOUNT_LABEL}」で登録してください。`,
        { modal: true },
        '同じアカウント',
      );
      if (choice !== '同じアカウント') {
        return { ok: false, error: undefined };
      }
      // 確認を待つ間に別の端末で /login されていたら記録しない（`adoptCurrent` が照合し直す）
      const adopted = await store.adoptCurrent(currentId, live);
      result = adopted.ok ? await store.switchTo(id) : adopted;
    }
    if (!result.ok) {
      return { ok: false, error: result.reason };
    }
    if (result.warning !== undefined) {
      this.log.warn(result.warning);
      void vscode.window.showWarningMessage(`アカウントは切り替えました。${result.warning}`);
    }
    // 計測は20秒ほどかかるので待たない。終わり次第、一覧を描き直す
    if (previousId !== id) {
      void this.claudeAccounts
        ?.onSwitched?.()
        .catch((e: unknown) =>
          this.log.warn(
            `切り替え後のアカウントの使用率を取得できませんでした: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
    }
    return { ok: true };
  }

  private async runStoreAction(
    action: () => Promise<{ ok: true } | { ok: false; reason: string }>,
    label: string,
  ): Promise<void> {
    await this.runAccountAction(async () => {
      const result = await action();
      return result.ok ? result : { ok: false, error: result.reason };
    }, label);
  }

  /**
   * ログイン/ログアウト操作を実行し、結果にかかわらず実際の状態を読み直して表示する
   * （issue #29）。確認ダイアログでの取り消し（`error` が `undefined`）は静かに終える。
   * 失敗時だけエラーを通知する。
   */
  private async runAccountAction(
    action: () => Promise<{ ok: true } | { ok: false; error: string | undefined }>,
    label: string,
  ): Promise<void> {
    const result = await action();
    if (!result.ok && result.error !== undefined) {
      void vscode.window.showErrorMessage(`${label}に失敗しました: ${result.error}`);
    }
    await this.refresh();
  }

  private render(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    // #376で集約したCSP組み立てへ揃える（issue #420）。この画面は画像を扱わないため
    // `chatView.ts`/`claudeChatView.ts`と同じく`includeImgData: false`を渡す。値は
    // ここに手組みしていたディレクティブ列と同一（バイト単位で変わらないことをテストで確認）
    const csp = chatCsp(webview.cspSource, nonce, { includeImgData: false });

    const approvalOptions = APPROVAL_MODES.map((m) => `<option value="${m}">${m}</option>`).join(
      '',
    );
    const sandboxOptions = SANDBOX_MODES.map((m) => `<option value="${m}">${m}</option>`).join('');
    // 承認レベル（3段階）の選択肢。CodexとClaude Codeで同じ語彙・同じ並びを使う
    const codexLevelChoices = levelChoices('approvalLevel');
    const claudeLevelChoices = levelChoices('claudeApprovalLevel');

    return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
${controlPanelStyles()}
</style>
</head>
<body>
  <!-- 折りたたまれたセクションの中にしか出ていない異常のまとめ（issue #741）。
       タブより上に置き、どのプロバイダを見ていても目に入るようにする -->
  <button type="button" id="alertBanner" hidden></button>

  <div class="tabs" role="tablist">
    <button id="tabCodex" data-provider="codex" aria-controls="panelCodex" type="button" role="tab" aria-selected="true">Codex</button>
    <button id="tabClaude" data-provider="claude" aria-controls="panelClaude" type="button" role="tab" aria-selected="false">Claude Code</button>
    <button id="tabAntigravity" data-provider="antigravity" aria-controls="panelAntigravity" type="button" role="tab" aria-selected="false">Agy</button>
  </div>

  <div id="panelCodex" role="tabpanel" aria-labelledby="tabCodex">
  <div class="usage" id="usage" hidden>
    <div class="usage-head">
      <span id="usageLabel"></span><span class="percent" id="usagePercent"></span>
    </div>
    <div class="bar"><div class="fill" id="usageFill"></div></div>
    <div class="usage-meta" id="usageMeta"></div>
  </div>

  <div class="row">
    <label for="model">モデル</label>
    <select id="model"></select>
    <div class="hint" id="modelHint"></div>
  </div>

  <div class="row">
    <label for="reasoningEffort">Reasoning effort</label>
    <select id="reasoningEffort"></select>
    <div class="hint" id="effortHint"></div>
  </div>

  <div class="row">
    <span class="fieldLabel" id="approvalLevelLabel">承認</span>
    <div class="levelGroup" id="approvalLevel" role="radiogroup" aria-labelledby="approvalLevelLabel">
      ${codexLevelChoices}
    </div>
    <div class="hint" id="approvalLevelHint"></div>
  </div>

  <details class="section subsection">
  <summary class="sectionTitle">${sectionIcon('approval')}承認の詳細</summary>
  <div class="sectionBody">
  <div class="row">
    <label for="approvalMode">承認方法</label>
    <select id="approvalMode">
      <option value="">既定 (config.toml)</option>
      ${approvalOptions}
    </select>
  </div>

  <div class="row">
    <label for="sandbox">サンドボックス</label>
    <select id="sandbox">
      <option value="">既定 (config.toml)</option>
      ${sandboxOptions}
    </select>
  </div>
  </div>
  </details>

  <button id="newSession" type="button">この設定で新しい会話を開く</button>

  <p class="note">「既定」はCodex側の <code>config.toml</code> の値を使います。ここでの変更は次に開くセッションに適用されます。実行中のセッションはタブ内のCodexで変更してください。</p>
  <p class="note" id="profileNote"></p>

  <details class="section" id="section-codexAccount">
  <summary class="sectionTitle">${sectionIcon('account')}アカウント</summary>
  <div class="sectionBody">
  <div class="accountBox" id="accountCodex"></div>
  </div>
  </details>

  <details class="section" id="section-codexMcp">
  <summary class="sectionTitle">${sectionIcon('mcp')}MCPサーバー<span class="sectionCount" id="count-codexMcp"></span></summary>
  <div class="sectionBody">
  <div class="mcpList" id="mcpListCodex"></div>
  </div>
  </details>

  <details class="section" id="section-codexHooks">
  <summary class="sectionTitle">${sectionIcon('hooks')}hooks<span class="sectionCount" id="count-codexHooks"></span></summary>
  <div class="sectionBody">
  <p class="note">hooksは任意のコマンドを実行する仕組みです。特にプロジェクト側で定義されたhookは、cloneしただけで任意コマンドが動く経路になりえます。何が実行されるかを確認してから信頼してください。</p>
  <div class="hooksList" id="hooksListCodex"></div>
  </div>
  </details>

  <details class="section" id="section-codexSkills">
  <summary class="sectionTitle">${sectionIcon('skills')}skills<span class="sectionCount" id="count-codexSkills"></span></summary>
  <div class="sectionBody">
  <p class="note">skillsはモデルへ渡す指示（プロンプト）です。特にプロジェクト側で定義されたskillは、cloneしただけで効く経路になりえます。どこ由来かを確認してから使ってください。</p>
  <div class="skillsList" id="skillsListCodex"></div>
  <p class="note">拡張機能のskill（同梱は<code>codex-ext:</code>、画面から追加したものは<code>codex-ext-user:</code>で始まる名前）は、ホームのskillディレクトリへ書き込まず会話ごとに読み込ませています。同梱skillは設定<code>agent.bundledSkills.enabled</code>で止められます。画面から追加したskillはCodexとClaude Codeで利用できます。Antigravityでは「Skill」から選ぶと、同梱・追加したskillの本文を入力欄で確認して送れます。</p>
  <div class="userSkills" id="userSkillsCodex"></div>
  </div>
  </details>

  <details class="section" id="section-codexPlugins">
  <summary class="sectionTitle">${sectionIcon('plugins')}plugins<span class="sectionCount" id="count-codexPlugins"></span></summary>
  <div class="sectionBody">
  <p class="note">pluginは任意のコード（hookやMCPサーバーなど）を持ち込む仕組みです。中身を確認してから使ってください。Codexには有効/無効を切り替える経路がありません（実測。導入済みかどうかはインストール/アンインストールで扱います）。</p>
  <div class="pluginsList" id="pluginsListCodex"></div>
  </div>
  </details>

  <details class="section" id="section-codexApps">
  <summary class="sectionTitle">${sectionIcon('apps')}apps<span class="sectionCount" id="count-codexApps"></span></summary>
  <div class="sectionBody">
  <p class="note">appはChatGPTに接続されたコネクタです。この一覧は閲覧のみです。Codexには有効/無効・インストール/アンインストールを拡張機能から操作する確定した経路がありません。</p>
  <div class="appsList" id="appsListCodex"></div>
  </div>
  </details>

  <details class="section" id="section-codexImport">
  <summary class="sectionTitle">${sectionIcon('import')}他エージェントからの設定インポート</summary>
  <div class="sectionBody">
  <p class="note">Claude Codeの設定・skills・plugins・最近のセッションなどをCodexへ取り込みます。既存の設定を上書きすることがあるため、実行前に必ず内容を確認してください。</p>
  <div class="importList" id="importListCodex"></div>
  <h3 class="sectionSubTitle">インポート履歴</h3>
  <div class="importHistoryList" id="importHistoryListCodex"></div>
  </div>
  </details>
  </div>

  <div id="panelClaude" role="tabpanel" aria-labelledby="tabClaude" hidden>
    <div class="row">
      <label for="claudeModel">モデル</label>
      <select id="claudeModel"></select>
      <div class="hint" id="claudeModelHint"></div>
    </div>

    <div class="row">
      <label for="claudeEffort">Effort</label>
      <select id="claudeEffort"></select>
      <div class="hint" id="claudeEffortHint"></div>
    </div>

    <div class="row">
      <span class="fieldLabel" id="claudeApprovalLevelLabel">承認</span>
      <div class="levelGroup" id="claudeApprovalLevel" role="radiogroup" aria-labelledby="claudeApprovalLevelLabel">
        ${claudeLevelChoices}
      </div>
      <div class="hint" id="claudeApprovalLevelHint"></div>
    </div>

    <details class="section subsection">
    <summary class="sectionTitle">${sectionIcon('approval')}承認の詳細</summary>
    <div class="sectionBody">
    <div class="row">
      <label for="claudePermissionMode">承認方法</label>
      <select id="claudePermissionMode"></select>
    </div>

    <div class="row">
      <label for="claudeAgent">エージェント</label>
      <select id="claudeAgent"></select>
      <div class="hint" id="claudeAgentHint"></div>
    </div>
    </div>
    </details>

    <button id="newClaudeSession" type="button">この設定で新しい会話を開く</button>

    <p class="note">「既定」はClaude Code側の <code>settings.json</code> の値を使います。使用量はチャット画面に表示されます（ステータスバーはCodex専用）。</p>

    <details class="section" id="section-claudeAccount">
    <summary class="sectionTitle">${sectionIcon('account')}アカウント</summary>
    <div class="sectionBody">
    <div class="accountBox" id="accountClaude"></div>
    <div class="savedAccounts" id="claudeSavedAccounts" hidden></div>
    </div>
    </details>

    <details class="section" id="section-claudeMcp">
    <summary class="sectionTitle">${sectionIcon('mcp')}MCPサーバー<span class="sectionCount" id="count-claudeMcp"></span></summary>
    <div class="sectionBody">
    <div class="mcpList" id="mcpListClaude"></div>
    </div>
    </details>

    <details class="section" id="section-claudeHooks">
    <summary class="sectionTitle">${sectionIcon('hooks')}hooks<span class="sectionCount" id="count-claudeHooks"></span></summary>
    <div class="sectionBody">
    <p class="note">hooksは任意のコマンドを実行する仕組みです。特にプロジェクト側で定義されたhookは、cloneしただけで任意コマンドが動く経路になりえます。Claude Codeにはこの拡張機能から信頼状態を確認・操作する経路がありません（実測。CLI側の挙動に委ねます）。</p>
    <div class="hooksList" id="hooksListClaude"></div>
    </div>
    </details>

    <details class="section" id="section-claudeSkills">
    <summary class="sectionTitle">${sectionIcon('skills')}skills<span class="sectionCount" id="count-claudeSkills"></span></summary>
    <div class="sectionBody">
    <p class="note">skillsはモデルへ渡す指示（プロンプト）です。特にプロジェクト側で定義されたskillは、cloneしただけで効く経路になりえます。Claude Codeにはこの拡張機能から有効/無効を切り替える経路がありません（実測。出どころの表示はCLIの説明文からの推測です）。</p>
    <button id="reloadClaudeSkills" type="button">skillsを読み直す</button>
    <p class="note">会話中にディスク上へ増減したskillを読み直します。開いている会話があれば、そちらのスラッシュコマンド候補も入れ替わります。</p>
    <div class="skillsList" id="skillsListClaude"></div>
    <p class="note">拡張機能のskill（同梱は<code>codex-ext:</code>、画面から追加したものは<code>codex-ext-user:</code>で始まる名前）は、ホームのskillディレクトリへ書き込まず会話ごとに読み込ませています。同梱skillは設定<code>agent.bundledSkills.enabled</code>で止められます。画面から追加したskillはCodexとClaude Codeで利用できます。Antigravityでは「Skill」から選ぶと、同梱・追加したskillの本文を入力欄で確認して送れます。</p>
    <div class="userSkills" id="userSkillsClaude"></div>
    </div>
    </details>

    <details class="section" id="section-claudePlugins">
    <summary class="sectionTitle">${sectionIcon('plugins')}plugins<span class="sectionCount" id="count-claudePlugins"></span></summary>
    <div class="sectionBody">
    <p class="note">pluginは任意のコード（hookやMCPサーバーなど）を持ち込む仕組みです。中身を確認してから使ってください。Claude Codeは <code>claude plugin</code> CLI経由で有効/無効・インストール/アンインストールをすべて操作できます。</p>
    <div class="pluginsList" id="pluginsListClaude"></div>
    </div>
    </details>
  </div>

  <div id="panelAntigravity" role="tabpanel" aria-labelledby="tabAntigravity" hidden>
    <div class="row">
      <label for="agyModel">モデル</label>
      <select id="agyModel"></select>
      <div class="hint" id="agyModelHint" role="status"></div>
    </div>
    <div class="row">
      <label for="agyEffort">思考レベル</label>
      <select id="agyEffort"></select>
    </div>
    <div class="row">
      <span class="fieldLabel" id="agyModeLabel">承認・実行モード</span>
      <div class="levelGroup" id="agyMode" role="radiogroup" aria-labelledby="agyModeLabel">
        ${AGY_MODES.map(
          ([id, label, description]) => `<label class="levelOption">
          <input type="radio" name="agyMode" value="${id}">
          <span class="levelOption-text">
            <span class="levelOption-label">${label}</span>
            <span class="levelOption-desc">${description}</span>
          </span>
        </label>`,
        ).join('')}
      </div>
    </div>
    <button id="newAntigravitySession" type="button">この設定で新しい会話を開く</button>
    <button id="antigravityHistory" type="button">履歴から再開</button>
    <button id="agyReload" type="button">モデル一覧と表示中の情報を更新</button>
    <p class="note">設定はここから開く新しい会話に適用します。履歴から再開するときには適用しません。</p>
    <details class="section" id="agyAccount">
      <summary class="sectionTitle">${sectionIcon('account')}アカウント</summary>
      <div class="sectionBody">
        <div id="agyAccountList" class="accountBox" role="status"></div>
        <button type="button" id="agyLogin">Googleアカウントでログイン</button>
        <p class="note">ブラウザーで認証すると、利用枠とモデル一覧を更新します。</p>
      </div>
    </details>
    <details class="section" id="agyMcp">
      <summary class="sectionTitle">${sectionIcon('mcp')}MCPサーバー</summary>
      <div class="sectionBody">
        <div id="agyMcpList" class="mcpList" role="status"></div>
        <button type="button" id="agyAddMcp">MCPサーバーを追加</button>
        <p class="note">追加時は無効です。「詳細設定」で内容を確認してから有効にしてください。ヘッダーや環境変数などがある場合は「詳細設定」で編集します。</p>
        <p class="note">チェックは設定上の有効・無効です。最終呼び出しは、このフォルダーで開いているAgyの会話タブで同名のサーバーを使った結果です。現在の接続状態は分かりません。CLIによってはワークスペース設定を読み込みません。</p>
      </div>
    </details>
    <details class="section" id="agySkills">
      <summary class="sectionTitle">${sectionIcon('skills')}skills</summary>
      <div class="sectionBody">
        <p class="note">会話画面の「Skill」で同梱・追加したskillを選び、送信前に本文を確認できます。追加と削除は3つのタブに共通です。</p>
        <div class="userSkills" id="userSkillsAntigravity"></div>
      </div>
    </details>
  </div>

<script nonce="${nonce}">
${controlPanelScript(JSON.stringify(approvalLevelMeta()))}
</script>
</body>
</html>`;
  }
}

/**
 * 承認レベルの選択肢をラジオボタンの並びとして組み立てる（issue #744）。
 *
 * `<select>` は開くまで他の選択肢が見えない。承認レベルは「どこまで確認なしで実行してよいか」を
 * 決める設定なので、全部の選択肢を開かずに読めるようにする。
 *
 * 素の `<input type="radio">` を同じ `name` で並べているのは、矢印キーでの移動と
 * Tabでのグループ単位の出入りをブラウザに任せるため（`role="radio"` を自分で組むと
 * roving tabindex を手で実装することになる）。
 *
 * 表示名と1行説明はここ（TypeScript側）で埋める。プロバイダごとに変わる「実際に効く値」だけは
 * `controlPanelScript.ts` が `APPROVAL_LEVEL_META` から選択中の行へ入れる——タブを切り替えても
 * HTMLは組み直さないため、プロバイダに依存する文言をここへ埋めると片方が嘘になる。
 */
function levelChoices(name: string): string {
  return APPROVAL_LEVELS.map((level) => {
    const unsafe = isUnsafeLevel(level) ? ' levelOption-unsafe' : '';
    return `<label class="levelOption${unsafe}">
        <input type="radio" name="${name}" value="${level}">
        <span class="levelOption-text">
          <span class="levelOption-label">${APPROVAL_LEVEL_LABELS[level]}</span>
          <span class="levelOption-desc">${APPROVAL_LEVEL_DESCRIPTIONS[level]}</span>
          <span class="levelOption-effective"></span>
        </span>
      </label>`;
  }).join('');
}

/** 表示用の整形はここで済ませ、Webview側のスクリプトを単純に保つ。 */
function buildUsageView(snapshot: UsageSnapshot | undefined): UsageView | undefined {
  if (snapshot?.usedPercent === undefined) {
    return undefined;
  }
  const now = Date.now();
  return {
    percent: Math.round(snapshot.usedPercent),
    windowLabel: formatWindow(snapshot.windowMinutes) || '制限',
    resets: formatResetsIn(snapshot.resetsAt, now),
    windows:
      snapshot.windows.length < 2
        ? []
        : snapshot.windows.map((window) => {
            const resets = formatResetsIn(window.resetsAt, now);
            return `${formatWindowLabel(window, snapshot.windows)} ${Math.round(window.usedPercent)}%${resets === '' ? '' : ` (${resets})`}`;
          }),
    plan: snapshot.planType ?? '',
    credits: snapshot.creditsBalance ?? '',
    capturedAt: snapshot.capturedAt === undefined ? '' : formatAbsoluteTime(snapshot.capturedAt),
    severity: severityOf(snapshot.usedPercent),
  };
}

/** インポート履歴の `completedAtMs`（epoch ms）を表示用の文字列にする（issue #36）。 */
function buildImportHistoryView(snapshot: ImportHistorySnapshot): ImportHistoryDisplaySnapshot {
  if (!snapshot.ok) {
    return snapshot;
  }
  return {
    ok: true,
    entries: snapshot.entries.map((entry) => ({
      importId: entry.importId,
      completedAt: formatAbsoluteTime(new Date(entry.completedAtMs).toISOString()),
      providerId: entry.providerId,
      results: entry.results,
    })),
  };
}

/** ブラウザでのOAuthを要するログインコマンド。両方ともCLIの`--help`で確認済み。 */
const LOGIN_COMMANDS: Record<'codex' | 'claude', string> = {
  codex: 'codex login',
  claude: 'claude auth login',
};

/** ブラウザでの操作が必要なログインをターミナルへ委ねる（issue #29）。自動実行はしない。 */
function openLoginTerminal(cli: 'codex' | 'claude', codexHome?: string): void {
  // 設定`codexHome`があるときは、app-serverと同じホームへログインさせる
  typeLoginCommand(
    cli === 'codex' && codexHome !== undefined ? codexLoginCommand(codexHome) : LOGIN_COMMANDS[cli],
  );
}
