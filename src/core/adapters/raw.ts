/** 届いたJSONを、形を確かめながら読み、見せるための小さな道具。 */
import { isAbsolute, relative } from 'node:path';
import { redactValue } from '../redact';

export type Raw = Record<string, unknown>;

export const isRecord = (value: unknown): value is Raw =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const record = (value: unknown): Raw => (isRecord(value) ? value : {});
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');
export const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter(isRecord) : []);
/** 頁の中の並び。並びでなければ、0件にせず投げる。 */
export function pageOf(page: Raw, key: string): Raw[] {
  const rows = page[key];
  if (!Array.isArray(rows)) throw new Error(`CLIの返事に${key}が無い`);
  return rows.map(record);
}
export const oneLine = (value: string): string => value.trim().split('\n')[0] ?? '';

/** 作業場所の中なら、そこからの短い道筋にする。 */
export function near(path: string, cwd: string): string {
  const short = isAbsolute(path) ? relative(cwd, path) : path;
  return short === '' || short.startsWith('..') ? path : short;
}

/** 決まった見せ方が無い物の中身。組み立てた後では形が変わって見落とすので、先に値ごとに伏せる。 */
export const showInput = (input: Raw): string => JSON.stringify(redactValue(input), null, 2);

/** 許可の要求に付ける、確認の理由と種類。空なら付けない。 */
export const toReason = (reason: string, type = ''): { reason?: string; reasonType?: string } => ({
  ...(reason === '' ? {} : { reason }),
  ...(type === '' ? {} : { reasonType: type }),
});
