/**
 * 担当CLIの交代（Issue #2428）で使う、Antigravityの会話の控え。`vscode`に依存しない。
 *
 * 交代元としては要約の下書きに使う発言を、交代先としては受領の応答の中身（ツールや承認を
 * 使おうとしたか）を、ACPの更新から集める。表示用の`ConversationContent`は控えを持たないため、
 * 別に持つ。
 */

import type { ChatItem } from '../appserver/chatState';

import { record, str, type Fields } from './acp';

/** 控える項目数と1項目の文字数の上限。下書きは最初と最後の発言しか使わない。 */
const MAX_ROWS = 400;
const MAX_TEXT_CHARS = 20_000;

/** 受領の応答で出てはいけない項目の種類。`transfer.ts`の許可一覧に無い名前にする。 */
export const TOOL_KIND = 'toolCall';
export const APPROVAL_KIND = 'approvalRequest';

type Role = 'userMessage' | 'agentMessage';

interface Row {
  kind: string;
  text: string;
}

export class TakeoverTranscript {
  private rows: Row[] = [];
  /** 続きの断片を足してよい発言。ツールや別の話者が挟まれば区切る。 */
  private open: Row | undefined;
  private readonly tools = new Set<string>();

  /** 会話の更新を1件控える。 */
  update(u: Fields): void {
    const kind = u.sessionUpdate;
    if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
      const block = record(u.content);
      if (block.type !== 'text') return;
      this.append(kind === 'user_message_chunk' ? 'userMessage' : 'agentMessage', str(block.text));
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = str(u.toolCallId);
      if (id !== '' && this.tools.has(id)) return;
      if (id !== '') this.tools.add(id);
      this.push({ kind: TOOL_KIND, text: str(u.title) });
    }
  }

  /** こちらから送った指示。ACPは送った本文を通知し直さない。 */
  sent(text: string): void {
    this.push({ kind: 'userMessage', text });
  }

  /** 承認を求められた。 */
  approval(title: string): void {
    this.push({ kind: APPROVAL_KIND, text: title });
  }

  /** 交代の進行役へ渡す形。 */
  items(): ChatItem[] {
    return this.rows.map((row, index) => ({
      id: String(index),
      kind: row.kind,
      text: row.text,
      detail: '',
      status: undefined,
      turnId: undefined,
      diffs: [],
    }));
  }

  private append(kind: Role, text: string): void {
    if (text === '') return;
    if (this.open?.kind === kind) {
      this.open.text = (this.open.text + text).slice(0, MAX_TEXT_CHARS);
      return;
    }
    this.push({ kind, text });
  }

  private push(row: Row): void {
    const kept = { kind: row.kind, text: row.text.slice(0, MAX_TEXT_CHARS) };
    const rows = [...this.rows, kept];
    // 最初の指示は目的の下書きに使うので、溢れても残す
    this.rows = rows.length > MAX_ROWS ? [rows[0]!, ...rows.slice(1 - MAX_ROWS)] : rows;
    this.open = kept.kind === TOOL_KIND || kept.kind === APPROVAL_KIND ? undefined : kept;
  }
}
