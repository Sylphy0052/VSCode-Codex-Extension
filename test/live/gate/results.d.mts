/** results.mjsの型。TypeScriptの場面から使うために置く。 */
export interface ResultRow {
  part: 'handoff' | 'permission' | 'auto' | 'roundtrip' | 'rollback';
  scene: string;
  cli?: 'claude' | 'codex' | 'antigravity' | '-';
  result: 'ok' | 'fail' | 'void';
  /** 操作が実際に試みられた証拠。合格なら空にできない。 */
  tried?: Record<string, unknown>;
  counts?: Record<string, unknown>;
  note?: string;
  commit?: string;
  /** 確かめたvsixのsha256。渡さなければ、GATE_VSIXの物。 */
  vsix?: string;
  cliVersion?: string;
  at?: string;
  ms?: number;
}
export const REPO: string;
export const OUT: string;
export const RESULTS_FILE: string;
/** 今のcommit。手を入れたままなら、-dirtyが付く。 */
export function commitOf(): string;
/** 認証情報を伏せ、ホームの場所を`~`にする。切る前の文に掛ける。 */
export function clean<T>(value: T): T;
/** GATE_VSIXで渡したvsixのsha256。無ければ`-`。 */
export function vsixHash(): string;
/** 残した行。runは合否を決める回の名前で、試し流しなら`-`。startedは、場面を始めた印。 */
export type SavedRow = Omit<Required<ResultRow>, 'result'> & {
  result: ResultRow['result'] | 'started';
  run: string;
};
/** 場面を始めた印を足す。場面を動かす前に、1回ごとに呼ぶ。 */
export function startResult(
  row: Pick<ResultRow, 'part' | 'scene' | 'cli' | 'commit' | 'vsix'>,
): SavedRow;
export function addResult(row: ResultRow): SavedRow;
/** 試験のフォルダーを、囲いが消えた後も見られる所へ残す。返すのは、残した場所。 */
export function keep(dir: string): string;
export function readResults(): SavedRow[];
