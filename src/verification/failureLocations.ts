import { stripVTControlCharacters } from 'node:util';
import { sanitizeInlineText } from '../orchestrator/untrustedText';

const TYPESCRIPT_DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): (?:error|warning)\b/u;
const STACK_LOCATION = /^(?:at |❯ )(?:(?:[^()]+) \()?([^()]+):(\d+):(\d+)\)?$/u;
const MAX_LOCATIONS = 3;
const MAX_LINE_LENGTH = 300;

/** マスク済みの検証出力にある位置を抜き出す。リンクやファイル操作には使わない。 */
export function verificationFailureLocations(maskedOutput: string): string[] {
  const locations = new Set<string>();
  for (const line of stripVTControlCharacters(maskedOutput).split('\n')) {
    const text = line.trim();
    if (text.length > MAX_LINE_LENGTH) continue;
    const match = TYPESCRIPT_DIAGNOSTIC.exec(text) ?? STACK_LOCATION.exec(text);
    if (match === null) continue;
    locations.add(sanitizeInlineText(`${match[1]}:${match[2]}:${match[3]}`, MAX_LINE_LENGTH));
    if (locations.size === MAX_LOCATIONS) break;
  }
  return [...locations];
}
