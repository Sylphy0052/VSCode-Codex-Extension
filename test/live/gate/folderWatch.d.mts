/** folderWatch.mjsの型。TypeScriptの場面から使うために置く。 */
export interface WatchReport {
  /** 見たファイルの数と、書き込みの回数。 */
  files: number;
  writes: number;
  /** 書き終わってから、もう一度書かれたファイル。 */
  rewritten: string[];
  /** 書き足すだけのファイルのうち、同じ行が2つ以上ある物。 */
  repeated: string[];
  /** CLIの囲いが置いた、空のファイルの数。書き込みには数えない。 */
  placed: number;
  blindMs: number;
}
export function watchFolder(
  folder: string,
  appends?: readonly string[],
  edits?: Readonly<Record<string, readonly string[]>>,
): Promise<() => Promise<WatchReport>>;
