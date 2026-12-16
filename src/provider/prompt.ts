// 共通画面の会話操作でも使うため、拡張ホストの実装に依存させない。
// Webviewと共有ディレクトリを通る回答の上限。
export const MAX_ANSWER_KEYS = 20;
export const MAX_ANSWER_VALUES = 20;
export const MAX_ANSWER_VALUE_CHARS = 2_000;

/** 選択肢1つ。 */
export interface PromptOption {
  value: string;
  label: string;
  description: string;
}

/** 入力欄の種類。未知のスキーマはテキストとして扱う（画面を壊さないため）。 */
export type PromptInput = 'text' | 'number' | 'boolean';

export interface PromptField {
  id: string;
  /** 見出し。 */
  label: string;
  /** 補足。質問文やスキーマの description。 */
  description: string;
  /** 選択肢。空なら自由入力。 */
  options: PromptOption[];
  /** 複数選べるか。 */
  multiple: boolean;
  /** 選択肢に加えて自由入力も許すか。 */
  allowOther: boolean;
  /** 伏せ字にするか。**ログにも出さない**。 */
  secret: boolean;
  input: PromptInput;
  required: boolean;
  /** 既定値。空なら未入力で始める。 */
  defaultValue: string;
  /**
   * 整数だけを受けるか（JSON Schemaの `integer`）。
   *
   * `input` は画面の見た目を決めるだけなので `number` と `integer` を畳んでいる。
   * 検証はこちらで見分ける。
   */
  integer: boolean;
  /** 下限・上限。スキーマにあるときだけ入る。読まない制約は持たない。 */
  minimum: number | undefined;
  maximum: number | undefined;
}

export interface PendingPrompt {
  requestId: number | string;
  kind: 'userInput' | 'elicitation';
  title: string;
  /**
   * 要求の出どころ。elicitationはMCPサーバ名を入れる。
   * **外部のプログラムからの要求**なので、誰が聞いているかを必ず画面に出す。
   */
  source: string;
  /** 本文。 */
  message: string;
  /** ターンを止める要求か。 */
  blocking: boolean;
  fields: PromptField[];
  /**
   * 検証で止めた理由。項目idごとの文言。
   *
   * 空でない間はカードを消さずに残し、画面がここの文言を該当項目へ出す。
   */
  errors: Record<string, string>;
  /**
   * `url` モードのelicitationで示された行き先。
   *
   * **自動では開かない**。MCPサーバが渡してくる外部URLなので、行き先を全部見せて
   * ユーザーに判断させる。
   */
  url: string | undefined;
  /**
   * Codexの非同期の質問（`agentMessage`の`delivery: "async"`）から作った問い合わせのときの、元の項目id。
   *
   * サーバー要求ではないので応答の返し先が無い。答えは普通の利用者入力として送る（Issue #2533）。
   */
  asyncItemId?: string | undefined;
}

/** 画面から返ってくる回答。 */
export interface PromptSubmission {
  action: 'submit' | 'decline' | 'cancel';
  /** フィールドidごとの値。選択肢は選んだ value、自由入力は入力そのもの。 */
  values: Record<string, string[]>;
}
