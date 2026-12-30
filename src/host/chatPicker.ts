import { realpathSync } from 'node:fs';
import * as vscode from 'vscode';
import { withoutLinks } from '../core/notices';
import { readOverview, type SeenConversation } from '../core/overview';
import { isAhead, isOutdated, pastId, pastTitle, type PastSession } from '../core/past';
import { redact } from '../core/redact';
import { CLI_NAMES, STATUS_NAMES, type CliId } from '../shared/model';
import type { ConversationHub } from './hub';
import { warnUnreadable } from './place';

/** 最後に動いてからこれより短ければ、ほかの画面で開いているかを確かめさせる。 */
const JUST_USED_MS = 2 * 60_000;

/** 選ばれた会話がよそで進んでいないかを、一覧が届くまで待って確かめる長さの上限。 */
const WAIT_MS = 5_000;

interface Row extends vscode.QuickPickItem {
  /** 並べ直しても、選んでいる行を保つための番号。 */
  key: string;
  at: string;
  run?: () => void | Promise<void>;
}
interface PastRow {
  cli: CliId;
  past: PastSession;
}

/**
 * このフォルダーの会話を、新しく動いた順に並べて選ばせる。
 * 作り直し版の会話はすぐに出し、CLIの側に残っている会話は、読めたCLIの分から足す。
 */
export function pickConversation(hub: ConversationHub, open: (id: string) => void): void {
  const folders = vscode.workspace.workspaceFolders?.map(({ uri }) => uri.fsPath) ?? [];
  const { conversations, unreadable } = readOverview(hub.store);
  warnUnreadable(unreadable.length);
  const stored = conversations.filter(({ id, cwd }) => folders.includes(cwd) || hub.isOpen(id));
  const found: PastRow[] = [];
  const notes: Row[] = [];
  const loading = new Map<CliId, Promise<void>>();
  const picker = vscode.window.createQuickPick<Row>();
  let isClosed = false;

  const show = (): void => {
    if (isClosed) return;
    const { rows, replaced, elsewhere } = pastRows(found, conversations, hub);
    const [active] = picker.activeItems;
    const all = [
      ...stored
        .filter(({ id }) => !replaced.has(id))
        .map((meta) => storedRow(meta, hub, elsewhere.get(meta.id), () => openStored(meta))),
      ...rows.map((row) => toRow(row, () => openPast(hub, row, open))),
    ].sort((a, b) => b.at.localeCompare(a.at));
    picker.items = [...all, ...notes];
    const kept = picker.items.find(({ key }) => key === active?.key);
    if (kept !== undefined) picker.activeItems = [kept];
    if (all.length > 0 || picker.busy) picker.placeholder = '開く会話を選ぶ';
    else if (notes.length > 0) picker.placeholder = '読めた範囲に、このフォルダーの会話は無い';
    else picker.placeholder = 'このフォルダーの会話は、まだ無い';
  };
  const openStored = async (meta: SeenConversation): Promise<void> => {
    const { id, cli, title } = meta;
    const load = loading.get(cli);
    const isIdle = meta.owner === undefined && !hub.isOpen(id) && meta.sessionRef !== undefined;
    if (load !== undefined && isIdle) {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'ほかで続けていないかを確かめている',
        },
        () => Promise.race([load, new Promise<void>((done) => setTimeout(done, WAIT_MS))]),
      );
    }
    const { replaced, elsewhere } = pastRows(found, conversations, hub);
    const newer = replaced.get(id);
    if (newer !== undefined) return openPast(hub, newer, open);
    const past = elsewhere.get(id);
    if (past === undefined || (await mayOpen(past, title))) open(id);
  };
  const load = async (cli: CliId): Promise<void> => {
    const name = CLI_NAMES[cli];
    try {
      const { sessions, hasMore } = await hub.listPast(cli, folders.flatMap(namesOf));
      found.push(...sessions.map((past) => ({ cli, past: inFolder(past, folders) })));
      if (hasMore) notes.push(noteRow(cli, `$(info) ${name}の、これより古い会話は省いた`));
    } catch (error) {
      notes.push(noteRow(cli, `$(warning) ${name}の前の会話を読めない`, reasonOf(error)));
    }
    loading.delete(cli);
    show();
  };

  picker.title = '前の会話';
  picker.matchOnDescription = true;
  picker.keepScrollPosition = true;
  picker.onDidAccept(() => {
    const [picked] = picker.selectedItems;
    if (picked?.run === undefined) return;
    picker.hide();
    void picked.run();
  });
  picker.onDidHide(() => {
    isClosed = true;
    picker.dispose();
  });
  if (folders.length > 0) {
    picker.busy = true;
    for (const cli of Object.keys(CLI_NAMES) as CliId[]) loading.set(cli, load(cli));
    void Promise.all(loading.values()).then(() => {
      if (isClosed) return;
      picker.busy = false;
      show();
    });
  }
  show();
  picker.show();
}

/**
 * CLIの履歴として出す物。作り直し版の会話になっている物は除く。
 * 写しただけの会話で、その後にCLIの側だけが進んだ物は、写し直すために履歴として出す（replaced）。
 * ここでは動かしておらず、よその画面で開いているか、進んだかもしれない物も返す（elsewhere）。
 */
function pastRows(
  found: PastRow[],
  conversations: SeenConversation[],
  hub: ConversationHub,
): { rows: PastRow[]; replaced: Map<string, PastRow>; elsewhere: Map<string, PastSession> } {
  // 続けたときにCLIが番号を変えても、写した番号で見分ける
  const byRef = new Map(conversations.map((c) => [`${c.cli}:${c.sessionRef}`, c]));
  const byId = new Map(conversations.map((c) => [c.id, c]));
  const replaced = new Map<string, PastRow>();
  const elsewhere = new Map<string, PastSession>();
  const rows = found.filter((row) => {
    const { cli, past } = row;
    const copy = byRef.get(`${cli}:${past.ref}`) ?? byId.get(pastId(cli, past.ref));
    if (copy === undefined) return true;
    if (copy.owner !== undefined || hub.isOpen(copy.id)) return false;
    if (isOutdated(copy, past)) {
      replaced.set(copy.id, row);
      return true;
    }
    // ここで続けた会話は、CLIの記録の時刻も進む。写しただけの会話なら、動かしたのはよその画面
    const isCopy = copy.copiedAt !== undefined;
    if (past.isLive === true || isCopy || isAhead(copy, past)) elsewhere.set(copy.id, past);
    return false;
  });
  return { rows, replaced, elsewhere };
}

/** CLIは、リンクをたどった先の名前で記録することがある。 */
function namesOf(folder: string): string[] {
  try {
    return [...new Set([folder, realpathSync(folder)])];
  } catch {
    return [folder]; // 開いた後に消えたフォルダー。前の会話は、元の名前で探せる
  }
}
function inFolder(past: PastSession, folders: string[]): PastSession {
  const cwd = folders.find((folder) => namesOf(folder).includes(past.cwd));
  return cwd === undefined ? past : { ...past, cwd };
}

function storedRow(
  meta: SeenConversation,
  hub: ConversationHub,
  elsewhere: PastSession | undefined,
  run: () => Promise<void>,
): Row {
  const isElsewhere = meta.owner !== undefined && !hub.isHere(meta.owner);
  const past = elsewhere !== undefined && isAhead(meta, elsewhere) ? elsewhere : undefined;
  const at = past?.updatedAt ?? meta.lastActiveAt;
  return {
    key: meta.id,
    at,
    label: meta.title,
    description: [
      CLI_NAMES[meta.cli],
      STATUS_NAMES[meta.status],
      isElsewhere ? '別のウィンドウ' : '',
      elsewhere?.isLive === true ? 'ほかで開いている' : '',
    ]
      .filter((text) => text !== '')
      .join('｜'),
    detail: `${toTime(at)}${past === undefined ? '' : '　この後の続きは、CLIの側にだけある'}`,
    run,
  };
}

function toRow({ cli, past }: PastRow, run: () => Promise<void>): Row {
  return {
    key: `${cli}:${past.ref}`,
    at: past.updatedAt,
    label: pastTitle(past),
    description: [CLI_NAMES[cli], 'CLIの履歴', past.isLive === true ? 'ほかで開いている' : '']
      .filter((text) => text !== '')
      .join('｜'),
    detail: toTime(past.updatedAt),
    run,
  };
}

function noteRow(cli: CliId, label: string, detail?: string): Row {
  return {
    ...{ key: `note:${cli}`, at: '', label, alwaysShow: true },
    ...(detail === undefined ? {} : { detail }),
  };
}

/** CLIの失敗の文には、認証情報や、押せる形のリンクが入りうる。 */
const reasonOf = (error: unknown): string =>
  withoutLinks(redact(error instanceof Error ? error.message : String(error)));

const toTime = (at: string): string => new Date(at).toLocaleString('ja-JP');

/** ほかの画面で開いていそうな会話なら、ここでも開くかを確かめる。 */
async function mayOpen(past: PastSession, title: string): Promise<boolean> {
  const isRecent = Date.now() - Date.parse(past.updatedAt) < JUST_USED_MS;
  if (past.isLive !== true && !isRecent) return true;
  const go = '開く';
  const detail =
    'ターミナルや旧版で開いたまま、ここでも続けると、片方のやり取りが記録から抜けることがある。続けるのは、ほかの画面を閉じてからにする。';
  const text = `「${withoutLinks(title)}」は、ほかの画面でも開いているかもしれない`;
  return (await vscode.window.showWarningMessage(text, { modal: true, detail }, go)) === go;
}

/** CLIの前の会話を開く。読めないときは理由を出し、空の会話を開かない。 */
async function openPast(
  hub: ConversationHub,
  { cli, past }: PastRow,
  open: (id: string) => void,
): Promise<void> {
  if (!(await mayOpen(past, pastTitle(past)))) return;
  try {
    const id = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '前のやり取りを読んでいる' },
      () => hub.openPast(cli, past),
    );
    open(id);
  } catch (error) {
    void vscode.window.showErrorMessage(`前の会話を開けない: ${reasonOf(error)}`);
  }
}
