import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { nodeFileSystem } from '../session/nodeFileSystem';
import * as vscode from 'vscode';
import { MAX_IMAGE_BYTES, mediaTypeForPath } from '../provider/imageRefs';
import { SUPPORTED_MEDIA_TYPES } from '../provider/attachments';
import { MAX_CONVERSATION_IMAGE_BYTES, record, rows, str, type Fields } from './acp';
import { MAX_EDIT_BYTES, type EditSnapshot } from './restore';
import { childIdOf } from './childId';
import type { Event } from './protocol';

export function toolText(tool: Fields) {
  const lines = [str(tool.title), str(tool.status)];
  for (const item of rows(tool.content)) {
    if (item.type === 'diff') {
      lines.push('変更元 ' + str(item.path), str(item.oldText), '変更後', str(item.newText));
    } else if (item.type === 'content') lines.push(str(record(item.content).text));
    else if (item.type === 'terminal') lines.push('ターミナル ' + str(item.terminalId));
  }
  return lines.filter(Boolean).join('\n');
}

export async function permission(params: Fields) {
  const tool = record(params.toolCall);
  const options = rows(params.options);
  const allow = options.find((o) => o.kind === 'allow_once');
  const reject = options.find((o) => o.kind === 'reject_once');
  if (!allow) return str(reject?.optionId);
  const detail = [toolText(tool), JSON.stringify(tool.rawInput, null, 2)]
    .filter(Boolean)
    .join('\n');
  if (!detail) return undefined;
  const answer = await vscode.window.showWarningMessage(
    'Antigravityの操作を今回だけ許可しますか？',
    { modal: true, detail },
    '今回だけ許可',
    '拒否',
  );
  return answer === '今回だけ許可' ? str(allow.optionId) : str(reject?.optionId);
}

const MAX_EDITS = 20;
export class ConversationContent {
  private readonly images: { mime: string; data: Buffer }[] = [];
  get imageCount() {
    return this.images.length;
  }
  private total = 0;
  private readonly edits = new Map<number, { edit: EditSnapshot; id: string }>();
  private nextEdit = 0;
  edit(index: number) {
    return this.edits.get(index)?.edit;
  }
  private snapshots(tool: Fields) {
    const refs: { index: number; path: string }[] = [];
    for (const { type, path, oldText, newText } of rows(tool.content)) {
      if (
        type !== 'diff' ||
        typeof path !== 'string' ||
        !path ||
        typeof oldText !== 'string' ||
        typeof newText !== 'string' ||
        !oldText ||
        !newText ||
        oldText === newText ||
        Buffer.byteLength(oldText) + Buffer.byteLength(newText) > MAX_EDIT_BYTES
      )
        continue;
      const id = str(tool.toolCallId);
      if (
        [...this.edits.values()].some(
          (entry) =>
            entry.id === id &&
            entry.edit.path === path &&
            entry.edit.oldText === oldText &&
            entry.edit.newText === newText,
        )
      )
        continue;
      const index = ++this.nextEdit;
      this.edits.set(index, { id, edit: { path, oldText, newText } });
      this.edits.delete(index - MAX_EDITS);
      refs.push({ index, path });
    }
    return refs;
  }
  private readonly tools = new Map<string, string>();
  /** 最後に届いた発言のIDと、その後に子の操作が届いたか。 */
  private messageId = '';
  private hasChildSince = false;
  constructor(private readonly post: (e: Event) => void) {}
  update(u: Fields, replay = false) {
    const kind = u.sessionUpdate;
    const block = record(u.content);
    if (
      kind === 'agent_message_chunk' ||
      kind === 'user_message_chunk' ||
      kind === 'agent_thought_chunk'
    ) {
      const messageId = str(u.messageId);
      // 子の操作では区切らないので、その間に始まった別の発言はここで区切る
      if (this.hasChildSince && messageId !== this.messageId) this.post({ type: 'end' });
      this.messageId = messageId;
      this.hasChildSince = false;
      if (block.type === 'image') {
        this.image(block);
        return;
      }
      const text = str(block.text) || str(block.uri) || str(record(block.resource).text);
      if (text)
        this.post({
          type: 'chunk',
          role:
            kind === 'user_message_chunk'
              ? 'user'
              : kind === 'agent_message_chunk'
                ? 'agent'
                : 'tool',
          text,
        });
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = str(u.toolCallId);
      if (str(u.title)) this.tools.set(id, str(u.title));
      // 子の操作は、親の発言の途中にも届く。親の発言を区切らず、失敗も親のエラーにしない
      const isChild = childIdOf(id) !== undefined;
      if (isChild) this.hasChildSince = true;
      else this.post({ type: 'end' });
      const edits = !replay && u.status !== 'failed' ? this.snapshots(u) : [];
      const title = this.tools.get(id);
      this.post({
        type: 'chunk',
        role: 'tool',
        text: toolText({ ...u, title }) || id,
        ...(title ? { title } : {}),
        ...(edits.length ? { edits } : {}),
        ...(isChild ? { isChild } : {}),
      });
      for (const c of rows(u.content)) {
        const b = record(c.content);
        if (b.type === 'image') this.image(b, isChild);
      }
      if (!replay && !isChild && u.status === 'failed')
        this.post({
          type: 'error',
          text:
            (this.tools.get(id) || 'ツール') +
            'の実行に失敗しました。利用権限と実行結果を確認してください。',
        });
    } else if (kind === 'plan') {
      this.post({
        type: 'chunk',
        role: 'tool',
        text:
          '\n' +
          rows(u.entries)
            .map((e) => str(e.status) + ' ' + str(e.content))
            .join('\n'),
      });
    } else if (kind === 'available_commands_update') {
      this.post({
        type: 'commands',
        items: rows(u.availableCommands).map((c) => ({
          id: str(c.name),
          name: '/' + str(c.name),
          description: str(c.description),
        })),
      });
    } else if (kind === 'usage_update') {
      this.post({ type: 'usage', text: '使用量 ' + String(u.used) + ' / ' + String(u.size) });
    }
  }
  private image(b: Fields, isChild = false) {
    const mime = str(b.mimeType);
    const data = Buffer.from(str(b.data), 'base64');
    if (
      !SUPPORTED_MEDIA_TYPES.some((t) => t === mime) ||
      !data.length ||
      data.length > MAX_IMAGE_BYTES ||
      this.total + data.length > MAX_CONVERSATION_IMAGE_BYTES
    ) {
      this.post({
        type: 'error',
        text: '画像を表示できません。形式または容量を確認してください（1枚10MB、会話合計50MBまで）。',
      });
      return;
    }
    this.total += data.length;
    const index = this.images.push({ mime, data }) - 1;
    this.post({
      type: 'image',
      url: 'data:' + mime + ';base64,' + data.toString('base64'),
      index,
      ...(isChild ? { isChild } : {}),
    });
  }
  async preview(sessionId: string) {
    // CLIがパスだけを返す場合も、利用者がダイアログで選んだファイルだけを読む。
    const folder = /^[a-f0-9-]{36}$/iu.test(sessionId)
      ? join(homedir(), '.gemini', 'antigravity-cli', 'brain', sessionId)
      : undefined;
    const [target] =
      (await vscode.window.showOpenDialog({
        title: '生成画像を開く（会話に表示するだけで送信しません）',
        filters: { 画像: ['png', 'jpeg', 'jpg', 'gif', 'webp'] },
        canSelectMany: false,
        ...(folder ? { defaultUri: vscode.Uri.file(folder) } : {}),
      })) ?? [];
    if (!target) return;
    const mimeType = mediaTypeForPath(target.fsPath);
    if (target.scheme !== 'file' || target.authority || !mimeType)
      throw new Error('ローカルの画像ファイルを選んでください。');
    const data = await nodeFileSystem.readBase64File(target.fsPath, MAX_IMAGE_BYTES);
    if (!data)
      throw new Error('画像を読み込めません。ファイルと容量（10MBまで）を確認してください。');
    this.image({ mimeType, data });
  }
  async save(index: number) {
    const image = this.images[index];
    if (!image) return;
    const ext = image.mime.slice(6);
    const target = await vscode.window.showSaveDialog({
      filters: { 画像: [ext] },
      saveLabel: '画像を新規保存',
    });
    if (!target) return;
    if (target.scheme !== 'file' || !target.fsPath.toLowerCase().endsWith('.' + ext))
      throw new Error('保存先には新しい.' + ext + 'ファイルを選んでください。');
    await writeFile(target.fsPath, image.data, { flag: 'wx' });
    this.post({ type: 'status', text: '「' + target.fsPath + '」に保存しました。' });
  }
}
