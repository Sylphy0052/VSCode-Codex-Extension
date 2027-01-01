/** これから送るcommitの中身を見て、利用者に聞く理由を探す。 */
import { redact } from '../redact';
import { isCredential } from '../review/paths';

/** 送るだけで、リモートで動く物。リリースや本番への反映もできる。 */
const CI = /^\.github\/(?:workflows|actions)\/|^\.gitlab-ci[^/]*\.ya?ml$|^\.gitlab\/ci\//i;
const LFS = /^version https:\/\/git-lfs\.github\.com\/spec\//m;
/** リポジトリの中の場所として見る。手元でどこに置いてあるかには左右されない。 */
const INSIDE = { cwd: '/', home: '/nonexistent' };

/** `--raw -z`の出力から、消した物を除く変更の場所と、消した物の場所を読む。 */
function readRaw(raw: string): { path: string; isGone: boolean }[] {
  const tokens = raw.split('\0');
  const files: { path: string; isGone: boolean }[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const meta = tokens[i] ?? '';
    if (!meta.startsWith(':')) continue;
    i += 1;
    files.push({ path: tokens[i] ?? '', isGone: /^D+$/.test(meta.split(' ').at(-1) ?? '') });
  }
  return files;
}

/** 名前だけで、聞くと決まる物。 */
export function whyNotNames(raw: string): string | undefined {
  const files = readRaw(raw);
  const ci = files.find(({ path }) => CI.test(path));
  if (ci !== undefined) return `送るとリモートで動く、CIの定義を変える（${ci.path}）`;
  const named = files.find(({ path, isGone }) => !isGone && redact(path) !== path);
  if (named !== undefined) return 'ファイルの名前に、認証情報らしい物がある';
  const secret = files.find(({ path, isGone }) => !isGone && isCredential(path, INSIDE));
  return secret === undefined ? undefined : `認証情報のファイルを送る（${secret.path}）`;
}

interface Added {
  /** 足した行。 */
  text: string;
  /** 中身を読めないファイルがあるか。 */
  isOpaque: boolean;
}

/**
 * 差分から、足した行を読む。消した行は、もう相手にあるか、別のcommitで足した行として見ている。
 * ファイルの中身の行は必ず`+`・`-`・空白で始まるので、見出しの行と取り違えない。
 */
export function readAdded(patch: string): Added {
  const lines: string[] = [];
  let [width, isGone, isOpaque] = [0, false, false];
  for (const line of patch.split('\n')) {
    const [, marks] = /^(@@+) /.exec(line) ?? [];
    if (marks !== undefined) {
      // マージの差分は、親の数だけ印が並ぶ
      width = marks.length - 1;
    } else if (width > 0 && /^[-+ ]/.test(line)) {
      if (!line.slice(0, width).includes('-')) lines.push(line.slice(width));
    } else if (!line.startsWith('\\')) {
      width = 0;
      if (line.startsWith('diff ')) isGone = false;
      else if (line.startsWith('deleted file ')) isGone = true;
      else if (/^(?:Binary files |GIT binary patch)/.test(line) && !isGone) isOpaque = true;
    }
  }
  return { text: lines.join('\n'), isOpaque };
}

/** commitの文と差分から、聞くと決まる物。 */
export function whyNotContents(patch: string, messages: string): string | undefined {
  if (redact(messages) !== messages) return 'commitの文に、認証情報らしい物がある';
  const { text, isOpaque } = readAdded(patch);
  if (isOpaque) return '中身を確かめられないファイル（画像など）を送る';
  if (LFS.test(text)) return '中身を確かめられないファイル（Git LFS）を送る';
  return redact(text) === text ? undefined : '送る中身に、認証情報らしい物がある';
}
