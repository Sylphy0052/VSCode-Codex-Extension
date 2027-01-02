import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { readChanges } from '../core/changeList';
import type { Conversation } from '../core/conversation';
import {
  type ChangedFile,
  CLI_NAMES,
  type ChatMeta,
  type CliId,
  type CliOption,
  type FromChat,
  type HandoffOp,
  type Item,
  type Start,
  type ToChat,
} from '../shared/model';
import { parseFromChat } from '../shared/parse';
import { pasteImage, pickFiles, readSelection, type Insert } from './attachments';
import { browse, canBrowse, copyPlace } from './browser';
import type { Diffs } from './diffs';
import { FileList } from './fileList';
import type { ConversationHub } from './hub';
import { openLink } from './links';
import { currentFolder, focusWindow, folderName, readBranch } from './place';
import { webviewHtml, webviewOptions } from './webviewHtml';

export const CHAT_VIEW_TYPE = 'agentSessions.chat';
/** 届いた文字ごとに画面へ送ると重いので、まとめて送る。 */
const FLUSH_MS = 50;
const EMPTY_TITLE = '新しい会話';

export interface ChatPanelsOptions {
  extensionUri: vscode.Uri;
  hub: ConversationHub;
  openPlan(conversationId: string, version: number): void;
  onPlan(conversationId: string, version: number): void;
  openHtml(path: string, conversationId: string | undefined): void;
  diffs: Diffs;
  /** 送れなかったことを、画面の外で知らせる。 */
  warnUndelivered(title: string, reason: string, draft: string | undefined): void;
}

interface Tab {
  /** 会話の番号。始める前の会話には無い。 */
  id(): string | undefined;
  folder(): string | undefined;
  /** 入力欄に書きかけの文があるか、付けるファイルを選んでいる途中か。 */
  isDrafting(): boolean;
  /** 閉じると失われる文があるか。書きかけの文のほか、画面が隠れていて、まだ見せていない物も含む。 */
  hasUnsaved(): boolean;
  /** 入力欄に入れる。 */
  insert(part: Insert): void;
  /** 今の状態を、全部送り直す。 */
  refresh(): void;
}

/** 会話のタブ。1つの会話につき1枚。 */
export class ChatPanels {
  private readonly open = new Map<string, vscode.WebviewPanel>();
  private readonly tabs = new Map<vscode.WebviewPanel, Tab>();
  /** 最後に前に出ていたタブ。 */
  private lastActive: vscode.WebviewPanel | undefined;
  private readonly files = new FileList();

  constructor(private readonly options: ChatPanelsOptions) {}

  create(): vscode.WebviewPanel {
    const panel = vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      EMPTY_TITLE,
      vscode.ViewColumn.Active,
      webviewOptions(this.options.extensionUri),
    );
    this.attach(panel, undefined);
    return panel;
  }

  /** 開いていればそのタブを前に出し、無ければ記録から`column`へ開く。 */
  reveal(id: string, column = vscode.ViewColumn.Active, preserveFocus = false): void {
    const current = this.open.get(id);
    if (current !== undefined) {
      current.reveal(undefined, preserveFocus);
      return;
    }
    const conversation = this.options.hub.open(id);
    if (conversation === undefined) return;
    this.attach(
      vscode.window.createWebviewPanel(
        CHAT_VIEW_TYPE,
        conversation.info.title,
        preserveFocus ? { viewColumn: column, preserveFocus } : column,
        webviewOptions(this.options.extensionUri),
      ),
      conversation,
    );
  }

  isShowing(id: string): boolean {
    return this.open.get(id)?.visible === true;
  }

  /**
   * 引き継ぎ先を、引き継ぎ元のタブと同じ場所に開き、引き継ぎ元のタブを閉じる。閉じると失われる文があれば、閉じない。
   * 引き継ぎ元は、引き継ぎ先のタブの「前の会話を開く」で開き直せる。
   * isAuto: 利用者が頼まずに始まった物か。書きかけの文があれば、タブを隠さないように開かない。
   * 続きは、引き継ぎ元のタブの「続きを開く」で開ける。
   */
  follow(from: string, to: string, isAuto: boolean): void {
    const panel = this.open.get(from);
    // 引き継ぎ元のタブが無ければ、見ていない。続きは「いま」に出る
    if (panel === undefined) return;
    const tab = this.tabs.get(panel);
    if (isAuto && tab?.isDrafting() === true) return;
    this.reveal(to, panel.viewColumn, !panel.active);
    if (this.open.has(to) && tab?.hasUnsaved() === false) panel.dispose();
  }

  /** 前に出ている会話を、新しい会話へ引き継ぐ。作業中なら、区切りまで待つ。 */
  handOffActive(): void {
    const id = this.active()?.[1].id();
    const conversation = id === undefined ? undefined : this.options.hub.open(id);
    const refusal =
      conversation === undefined
        ? '先に、引き継ぐ会話のタブを開く'
        : conversation.handoff.reserve();
    if (refusal !== undefined) void vscode.window.showWarningMessage(refusal);
  }

  /** 設定が変わった。開いているタブの表示を合わせる。 */
  refreshAll(): void {
    for (const tab of this.tabs.values()) tab.refresh();
  }

  private active(): [vscode.WebviewPanel, Tab] | undefined {
    return [...this.tabs].find(([panel]) => panel.active);
  }

  /** 前に出ている会話を閉じる。 */
  async closeActive(): Promise<void> {
    const [panel, tab] = this.active() ?? [];
    const id = tab?.id();
    if (id === undefined) {
      panel?.dispose();
      return;
    }
    await this.close(id);
  }

  /** エディターで選んでいる範囲を、最後に使った会話の入力欄へ入れる。会話のタブが無ければ、新しく開く。 */
  attachSelection(): void {
    const editor = vscode.window.activeTextEditor;
    const last = this.lastActive ?? [...this.tabs.keys()].at(-1);
    const target = last === undefined ? undefined : this.tabs.get(last);
    const selected = readSelection(editor, target?.folder() ?? currentFolder());
    if (selected.text === undefined) {
      void vscode.window.showWarningMessage(selected.problem ?? '');
      return;
    }
    const panel = last ?? this.create();
    this.tabs.get(panel)?.insert(selected);
    panel.reveal();
  }

  /** 会話を閉じる。途中の作業があれば、止めてよいかを先に聞く。 */
  async close(id: string): Promise<void> {
    const { hub } = this.options;
    const conversation = hub.open(id);
    const reason = conversation?.unfinished;
    if (conversation !== undefined && reason !== undefined) {
      const stop = '止めて閉じる';
      const picked = await vscode.window.showWarningMessage(
        `「${conversation.info.title}」を閉じると、動いている作業が止まる`,
        { modal: true, detail: `${reason}。タブだけを閉じれば、作業は続く。` },
        stop,
      );
      if (picked !== stop) return;
    }
    const refusal = hub.close(id);
    if (refusal !== undefined) {
      const show = '動かしているウィンドウを開く';
      const text = `${refusal}。そのウィンドウで閉じる`;
      if ((await vscode.window.showWarningMessage(text, show)) === show) this.revealOwner(id);
    }
  }

  private revealOwner(id: string): void {
    if (!focusWindow(this.options.hub.reveal(id))) {
      const text = '会話のタブを前に出すよう頼んだ。そのウィンドウへは、自分で切り替える';
      void vscode.window.showInformationMessage(text);
    }
  }

  /** VS Codeを開き直したとき、残っていたタブへ会話を戻す。 */
  restore(panel: vscode.WebviewPanel, state: unknown): void {
    panel.webview.options = webviewOptions(this.options.extensionUri);
    const id = (state as { conversationId?: unknown } | undefined)?.conversationId;
    if (typeof id === 'string' && this.open.has(id)) {
      panel.dispose();
      return;
    }
    this.attach(panel, typeof id === 'string' ? this.options.hub.open(id) : undefined);
  }

  private attach(panel: vscode.WebviewPanel, first: Conversation | undefined): void {
    const { hub, extensionUri } = this.options;
    let conversation: Conversation | undefined;
    let stopListening: (() => void) | undefined;
    let branch: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    let isReady = false;
    let isClosed = false;
    let isDrafting = false;
    /** この画面の番号。待ち行列の指示を、どの画面で直しているかを見分ける。 */
    const by = randomUUID();
    /** この画面で直している途中の、待ち行列の指示。 */
    let editingId: string | undefined;
    /** 付けるファイルを選んでいる途中か。 */
    let isPicking = false;
    const pending = new Map<string, Item>();
    /** 画面が隠れている間に、送れなかったと分かった文。 */
    const held: { text: string; draft?: string }[] = [];
    /** 画面の用意ができていない間に、入力欄へ入れるよう頼まれた文。 */
    const inserts: string[] = [];

    const post = (message: ToChat): void => void panel.webview.postMessage(message);
    const cwd = (): string | undefined => conversation?.info.cwd ?? currentFolder();
    const meta = (): ChatMeta => ({
      ...(conversation === undefined ? {} : { conversationId: conversation.info.id }),
      title: conversation?.info.title ?? EMPTY_TITLE,
      cli: conversation?.info.cli ?? 'claude',
      mode: conversation?.info.mode ?? 'default',
      ...(conversation?.info.choice === undefined ? {} : { choice: conversation.info.choice }),
      ...(conversation?.info.profile === undefined ? {} : { profile: conversation.info.profile }),
      ...(conversation?.info.context === undefined ? {} : { context: conversation.info.context }),
      status: conversation?.status ?? 'idle',
      ...(conversation?.queue === undefined ? {} : { queue: conversation.queue }),
      isRemote: conversation?.isRemote ?? false,
      folder: folderName(cwd()),
      ...(branch === undefined ? {} : { branch }),
      ...(conversation?.info.handoff === undefined
        ? {}
        : { handoff: conversation.info.handoff.step }),
      ...(conversation?.info.origin === undefined ? {} : { isInherited: true }),
    });
    const flush = (): void => {
      timer = undefined;
      const items = [...pending.values()];
      pending.clear();
      if (isReady) post({ type: 'patch', meta: meta(), items });
    };
    const onChange = (changed: Item[]): void => {
      for (const item of changed) pending.set(item.id, item);
      if (conversation !== undefined) panel.title = conversation.info.title;
      timer ??= setTimeout(flush, FLUSH_MS);
    };
    const reset = (): void => {
      const problems: string[] = [];
      pending.clear();
      const clis = this.clis((text) => problems.push(text));
      const items = conversation?.allItems ?? [];
      post({ type: 'reset', meta: meta(), items, clis, canBrowse: canBrowse() });
      for (const text of problems) post({ type: 'refused', text });
    };
    const refresh = (): void => {
      if (isReady) reset();
    };
    const bind = (next: Conversation): void => {
      const { id } = next.info;
      conversation = next;
      this.open.set(id, panel);
      stopListening = hub.listen(id, {
        onChange,
        onPlan: (version) => this.options.onPlan(id, version),
        onUndelivered: ({ reason: text, draft }) => {
          const message = { text, ...(draft === undefined ? {} : { draft }) };
          if (panel.visible) {
            post({ type: 'refused', ...message });
            return;
          }
          // 隠れた画面には届かないので、次に開いたときに戻す。開かずに閉じることもあるので、通知からも受け取れる
          held.push(message);
          this.options.warnUndelivered(next.info.title, text, draft);
        },
        onClose: () => {
          // 会話ごと閉じた。直している印も、もう無い
          editingId = undefined;
          panel.dispose();
        },
      });
      panel.title = next.info.title;
    };
    const updateBranch = (): void => {
      const path = cwd();
      if (path === undefined) return;
      void readBranch(path).then((name) => {
        if (isClosed || name === branch) return;
        branch = name;
        onChange([]);
      });
    };
    const send = (message: Extract<FromChat, { type: 'send' }>): void => {
      if (conversation === undefined) {
        const folder = currentFolder();
        if (folder === undefined) {
          post({ type: 'refused', text: '先にフォルダーを開く', draft: message.text });
          return;
        }
        const text = hub.whyNotStart(message.cli, message.text);
        if (text !== undefined) {
          post({ type: 'refused', text, draft: message.text });
          return;
        }
        bind(hub.create(message.cli, folder, message.choice));
      }
      updateBranch();
      const refusal = conversation?.send(message.text, message.mode);
      if (refusal !== undefined) post({ type: 'refused', text: refusal, draft: message.text });
    };
    const choose = ({ cli, mode, choice }: Extract<FromChat, { type: 'choose' }>): void => {
      conversation?.choose(mode, choice);
      try {
        hub.store.starts.write(cli, mode, choice);
      } catch (error) {
        post({ type: 'refused', text: `次の会話の初めの値を残せなかった: ${reasonOf(error)}` });
      }
    };
    const sendCatalog = (cli: CliId): void => {
      const folder = cwd();
      if (folder === undefined) {
        post({ type: 'catalog', cli, problem: '先にフォルダーを開く' });
        return;
      }
      hub.catalog(cli, folder).then(
        (catalog) => post({ type: 'catalog', cli, catalog }),
        (error: unknown) => post({ type: 'catalog', cli, problem: reasonOf(error) }),
      );
    };
    const sendUsage = (cli: CliId, isForced: boolean): void => {
      const folder = cwd();
      if (folder === undefined) {
        post({ type: 'usage', cli, problem: '先にフォルダーを開く' });
        return;
      }
      hub.usage(cli, folder, isForced).then(
        (usage) => post({ type: 'usage', cli, usage }),
        (error: unknown) => post({ type: 'usage', cli, problem: reasonOf(error) }),
      );
    };
    /** 最後に出した変更。画面から届いたパスは、この中の物だけを開く。 */
    let changed: ChangedFile[] = [];
    const sendChanges = (): void => {
      const { base, cwd: folder } = conversation?.info ?? {};
      readChanges(base, conversation?.allItems ?? [], folder ?? '').then(
        (changes) => {
          changed = changes.files;
          post({ type: 'changes', changes });
        },
        (error: unknown) => post({ type: 'changes', problem: reasonOf(error) }),
      );
    };
    const openChange = (path: string | undefined): void => {
      const files = changed.filter((file) => path === undefined || file.path === path);
      if (conversation === undefined || files.length === 0) return;
      const { id, title } = conversation.info;
      this.options.diffs
        .openChanges(id, `${title}の全変更`, files)
        .catch((error: unknown) =>
          post({ type: 'refused', text: `差分を開けない: ${reasonOf(error)}` }),
        );
    };
    const insert = (part: Insert, isPasted = false): void => {
      if (isReady && panel.visible) {
        post({ type: 'insert', ...part, ...(isPasted ? { isPasted } : {}) });
        return;
      }
      if (part.text !== undefined) inserts.push(part.text);
      if (part.problem !== undefined) held.push({ text: part.problem });
    };
    const sendFiles = (query: string): void => {
      const folder = cwd();
      if (folder === undefined) {
        post({ type: 'files', query, paths: [], problem: '先にフォルダーを開く' });
        return;
      }
      this.files.find(folder, query).then(
        (found) => post({ type: 'files', query, ...found }),
        (error: unknown) => post({ type: 'files', query, paths: [], problem: reasonOf(error) }),
      );
    };
    const sendImage = (id: string): void => {
      try {
        const src = hub.store.images.dataUrl(conversation?.info.id, id);
        post({ type: 'image', id, ...(src === undefined ? { problem: '残っていない' } : { src }) });
      } catch (error) {
        post({ type: 'image', id, problem: reasonOf(error) });
      }
    };
    const pictureOf = (itemId: string): string | undefined => {
      const item = conversation?.allItems.find(({ id }) => id === itemId);
      return item?.kind === 'image' ? item.path : undefined;
    };
    const sendPicture = (itemId: string): void => {
      const path = pictureOf(itemId);
      if (conversation === undefined || path === undefined) return;
      hub.store.pictures.read(conversation.info.id, path).then(
        ({ data, mime }) => post({ type: 'picture', itemId, data, mime }),
        (error: unknown) => post({ type: 'picture', itemId, problem: reasonOf(error) }),
      );
    };
    const openPicture = async (itemId: string): Promise<void> => {
      const path = pictureOf(itemId);
      if (conversation === undefined || path === undefined) return;
      try {
        const own = hub.store.pictures.locate(conversation.info.id, path);
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(own));
      } catch (error) {
        post({ type: 'refused', text: `画像を開けない: ${reasonOf(error)}` });
      }
    };
    /** 待った後に分かった理由を出す。隠れた画面には届かないので、次に開いたときに出す。 */
    const tellLate = (text: string): void => {
      if (isClosed) void vscode.window.showWarningMessage(text);
      else if (isReady) post({ type: 'refused', text });
      else held.push({ text });
    };
    /** ブラウザーの起動を待っている資料。続けて押されても、2つ開かない。 */
    const browsing = new Set<string>();
    const openInBrowser = async (href: string): Promise<void> => {
      if (browsing.has(href)) return;
      browsing.add(href);
      post({ type: 'browsing', hrefs: [...browsing] });
      const problem = await browse(href, cwd());
      browsing.delete(href);
      if (!isClosed) post({ type: 'browsing', hrefs: [...browsing] });
      if (problem !== undefined) tellLate(problem);
    };
    const copy = async (href: string): Promise<void> => {
      const problem = await copyPlace(href, cwd());
      if (problem !== undefined) tellLate(problem);
    };
    const handoff = (op: HandoffOp): void => {
      const { handoff: next, origin } = conversation?.info ?? {};
      const id = op === 'openNext' ? next?.heir : origin?.conversationId;
      if (op === 'cancel') {
        const refusal = conversation?.handoff.cancel('引き継ぎをやめた');
        if (refusal !== undefined) post({ type: 'refused', text: refusal });
      } else if (id !== undefined && hub.open(id) !== undefined) {
        this.reveal(id, panel.viewColumn);
      } else post({ type: 'refused', text: 'その会話の記録が見つからない' });
    };
    const receive = (message: FromChat): void => {
      switch (message.type) {
        case 'choose':
          choose(message);
          break;
        case 'catalog':
          sendCatalog(message.cli);
          break;
        case 'usage':
          sendUsage(message.cli, message.isForced === true);
          break;
        case 'ready':
          isReady = true;
          reset();
          if (browsing.size > 0) post({ type: 'browsing', hrefs: [...browsing] });
          for (const message of held.splice(0)) post({ type: 'refused', ...message });
          for (const text of inserts.splice(0)) post({ type: 'insert', text });
          break;
        case 'files':
          sendFiles(message.query);
          break;
        case 'paste':
          insert(pasteImage(hub.store.images, message.data), true);
          break;
        case 'pickFiles':
          isPicking = true;
          void pickFiles(hub.store.images, cwd())
            .then((picked) => {
              if (picked !== undefined && !isClosed) insert(picked);
            })
            .finally(() => (isPicking = false));
          break;
        case 'image':
          sendImage(message.id);
          break;
        case 'picture':
          sendPicture(message.itemId);
          break;
        case 'openPicture':
          void openPicture(message.itemId);
          break;
        case 'send':
          send(message);
          break;
        case 'tell': {
          const refusal = conversation?.tell(message.text, message.mode);
          if (refusal !== undefined) post({ type: 'refused', text: refusal, draft: message.text });
          break;
        }
        case 'queue': {
          const { op } = message;
          if (op.op === 'edit') editingId = op.id;
          else if (op.op === 'save' || op.op === 'cancel') editingId = undefined;
          const refusal = conversation?.editQueue(op.op === 'resume' ? op : { ...op, by });
          if (refusal === undefined) break;
          // 直している間に送られていたら、書いた文を失わせない
          const draft = op.op === 'save' ? { draft: op.text } : {};
          post({ type: 'refused', text: refusal, ...draft });
          break;
        }
        case 'interrupt':
          conversation?.interrupt();
          break;
        case 'reveal':
          if (conversation !== undefined) this.revealOwner(conversation.info.id);
          break;
        case 'answer': {
          const refusal = conversation?.answer(message.itemId, message.answer);
          if (refusal !== undefined) post({ type: 'refused', text: refusal });
          break;
        }
        case 'redeliver': {
          const refusal = conversation?.redeliver(message.itemId, message.send);
          if (refusal !== undefined) post({ type: 'refused', text: refusal });
          break;
        }
        case 'drafting':
          isDrafting = message.isDrafting;
          break;
        case 'handoff':
          handoff(message.op);
          break;
        case 'openPlan':
          if (conversation) this.options.openPlan(conversation.info.id, message.version);
          break;
        case 'openEdit': {
          if (conversation === undefined) break;
          const opening = this.options.diffs.openEdit(
            conversation.info.id,
            message.itemId,
            message.index,
          );
          opening.then(
            (refusal) => refusal !== undefined && post({ type: 'refused', text: refusal }),
            (error: unknown) =>
              post({ type: 'refused', text: `差分を開けない: ${reasonOf(error)}` }),
          );
          break;
        }
        case 'changes':
          sendChanges();
          break;
        case 'openChange':
          openChange(message.path);
          break;
        case 'openLink':
          void openLink(message.href, cwd(), (path) =>
            this.options.openHtml(path, conversation?.info.id),
          );
          break;
        case 'browse':
          void openInBrowser(message.href);
          break;
        case 'copyPlace':
          void copy(message.href);
          break;
      }
    };

    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseFromChat(raw);
      if (message !== undefined) receive(message);
    });
    panel.onDidDispose(() => {
      isClosed = true;
      this.tabs.delete(panel);
      if (this.lastActive === panel) this.lastActive = undefined;
      clearTimeout(timer);
      if (conversation !== undefined) this.open.delete(conversation.info.id);
      // 直している印を残すと、引き継ぎが始まらなくなる
      if (editingId !== undefined) conversation?.editQueue({ op: 'leave', id: editingId, by });
      stopListening?.();
    });
    this.tabs.set(panel, {
      ...{ id: () => conversation?.info.id, folder: cwd, insert, refresh },
      isDrafting: () => isDrafting || isPicking,
      hasUnsaved: () => isDrafting || isPicking || held.length > 0 || inserts.length > 0,
    });
    if (panel.active) this.lastActive = panel;
    panel.onDidChangeViewState(() => {
      if (panel.active) this.lastActive = panel;
      // 隠れた画面は消え、次に見えたときに作り直される。用意ができたら、また知らせてくる
      if (!panel.visible) isReady = false;
    });
    if (first !== undefined) bind(first);
    updateBranch();
    panel.webview.html = webviewHtml(panel.webview, extensionUri, 'chat', {
      showsImages: true,
    });
  }

  private clis(onProblem: (text: string) => void): CliOption[] {
    const { hub } = this.options;
    const startOf = (id: CliId): Start => {
      try {
        return hub.store.starts.read(id);
      } catch (error) {
        onProblem(reasonOf(error));
        return { mode: 'default', choice: {} };
      }
    };
    return (Object.keys(CLI_NAMES) as CliId[]).map((id) => ({
      id,
      name: CLI_NAMES[id],
      ...hub.limits(id),
      start: startOf(id),
    }));
  }
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
