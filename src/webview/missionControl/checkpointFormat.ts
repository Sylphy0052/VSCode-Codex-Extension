import type { CheckpointView, ExcludeReason, IncompleteReason } from '../../chat/checkpointView';

/** Mission Controlの会話詳細に出す復元点の文言（#2419）。画面の部品から切り離して試せるようにする */

const EXCLUDE_LABELS: Readonly<Record<ExcludeReason, string>> = {
  outside: '作業フォルダーの外',
  link: 'リンク',
  managed: '.git配下',
  secret: '秘密情報の可能性',
  large: '1MiB超',
  binary: 'バイナリ',
  unreadable: '読み取れない',
};

const INCOMPLETE_LABELS: Readonly<Record<IncompleteReason, string>> = {
  noBefore: '操作前を記録できず',
  beforeLate: '操作前の記録が間に合わなかった疑い',
  excluded: '保存しないファイルあり',
  expired: '保持期限切れ',
  running: '記録中',
};

export function excludeReasonLabel(reason: ExcludeReason): string {
  return EXCLUDE_LABELS[reason];
}

/** 行の見出しに添える短い文言。 */
export function checkpointLabel(view: CheckpointView): string {
  if (view.complete) return `復元点 ${view.files.length}件`;
  if (view.incomplete === 'running') return '復元点 記録中';
  if (view.incomplete === 'excluded') {
    const count = view.files.filter((f) => f.reason !== undefined).length;
    return `復元点 不完全（除外${count}件）`;
  }
  return `復元点 不完全（${INCOMPLETE_LABELS[view.incomplete ?? 'excluded']}）`;
}

function clock(at: number): string {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/** 開いたときに出す明細。時刻・保存範囲・除外したファイルと理由。 */
export function checkpointDetailLines(view: CheckpointView): string[] {
  const times = [
    view.beforeAt !== undefined ? `操作前 ${clock(view.beforeAt)}` : '操作前 記録なし',
    view.afterAt !== undefined ? `操作後 ${clock(view.afterAt)}` : '操作後 未記録',
  ].join('・');
  const lines = [`復元点: ${times}`];
  if (!view.complete && view.incomplete !== undefined) {
    lines.push(`不完全: ${INCOMPLETE_LABELS[view.incomplete]}。この操作は完全には戻せません`);
  }
  for (const file of view.files) {
    lines.push(
      file.reason === undefined
        ? `保存 ${file.path}`
        : `除外（${EXCLUDE_LABELS[file.reason]}） ${file.path}`,
    );
  }
  return lines;
}
