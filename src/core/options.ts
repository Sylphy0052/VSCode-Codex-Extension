/** 会話を作るときに渡す物。 */
import type { Item } from '../shared/model';
import type { AgentProvider, ServerLink, ToolLink } from './agent';
import type { Heir } from './handoff/box';
import type { ServerPlace } from './onDemand/link';
import type { Allowed } from './publish/allowed';
import type { Speaker } from './peers/tools';
import type { Undelivered } from './requests';
import type { Base } from './snapshot';
import type { ConversationMeta, ConversationStore } from './store';
import type { UsageEntry } from './usageLog';
import type { WorkLine } from './workLog';

export type NewConversation = Pick<ConversationMeta, 'cli' | 'cwd' | 'choice'>;

export interface ConversationOptions {
  store: ConversationStore;
  provider: AgentProvider | undefined;
  /** このウィンドウの印。 */
  owner: string;
  onChange(changed: Item[]): void;
  /** 新しい計画が届いた。 */
  onPlan(version: number): void;
  /** ほかのウィンドウから、会話のタブを前に出すよう頼まれた。 */
  onReveal?(): void;
  /** ほかのウィンドウへ頼んだことが、できなかった。 */
  onUndelivered?(failure: Undelivered): void;
  /** 会話の始めの、作業場所の控えを取る。取れなくても投げない。無ければ取らない。 */
  takeBase?(cwd: string, id: string, isLate: boolean): Promise<Base>;
  /** 題を自動で付けるか。 */
  canRename?(): boolean;
  /** Autoモードか。無ければ、いつもオフとみなす。 */
  isAuto?(): boolean;
  /** 長くなった会話を、自動で引き継ぐか。無ければ、引き継がない。 */
  isAutoHandoff?(): boolean;
  /** 利用者が事前に許した公開の範囲。無ければ、何も許していないとみなす。 */
  allowedPublishing?(): readonly Allowed[];
  /** 日報の記録に1行を足す。投げない。無ければ書かない。 */
  log?(line: WorkLine): void;
  /** 使った量を記録する。投げない。無ければ記録しない。 */
  spend?(entry: UsageEntry): void;
  /** このウィンドウを閉じる知らせ。会話のCLIとは別に動かしている用事も、これで止める。 */
  closing?: AbortSignal;
  /** AIが使う、会話間のツールを作る。無ければ渡さない。 */
  makeTools?(speaker: Speaker): ToolLink;
  /** 都度起動のMCPサーバーの受け口を作る。利用者が設定に書いていなければ無い。 */
  makeServers?(place: ServerPlace): ServerLink | undefined;
  /** 引き継ぎ先の会話を作り、始めの文を渡す（handoff/handoff.ts）。written: 移した指示の、伏せる前の文。 */
  passOn?(heir: Heir, isLate: boolean, written: ReadonlyMap<string, string>): boolean;
  /** 引き継ぎ先へ渡し終えた。isAuto: 利用者が頼まずに、自動で始めた物か。 */
  onPassed?(heirId: string, isAuto: boolean): void;
}
