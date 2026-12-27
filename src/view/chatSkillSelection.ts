import * as vscode from 'vscode';
import { formatReflexProbability } from '../reflex/reflexAnswer';
import type { ReflexJudgeDeps } from '../reflex/reflexJudge';
import {
  selectSkill,
  type SkillCandidate,
  type SkillSelectResult,
  type SkillSelectSettings,
} from '../reflex/skillSelect';

/** nullは今回の送信の取り消し。空配列はskillを付けずに送る。 */
export async function chooseChatSkills(
  text: string,
  candidates: readonly SkillCandidate[],
  settings: SkillSelectSettings,
  deps: ReflexJudgeDeps,
  signal: AbortSignal,
  note: (message: string) => void,
): Promise<readonly SkillCandidate[] | null> {
  const judging = selectSkill(deps, text, candidates, settings.threshold);
  vscode.window.setStatusBarMessage('$(sync~spin) skillを選んでいます…', judging);
  let result: SkillSelectResult;
  try {
    result = await judging;
  } catch (error) {
    deps.logWarn?.(`skill選択に失敗しました: ${error instanceof Error ? error.message : error}`);
    result = { kind: 'unavailable' };
  }
  if (signal.aborted) return null;
  const recommended = result.kind === 'selected' ? result.recommendations.map((r) => r.skill) : [];
  const skillLabel = (skill: SkillCandidate) =>
    skill.path && candidates.some((other) => other.name === skill.name && other.path !== skill.path)
      ? `${skill.name} (${skill.path})`
      : skill.name;
  const description =
    result.kind === 'selected'
      ? result.recommendations
          .map(
            ({ skill, probability }) =>
              `${skillLabel(skill)} ${formatReflexProbability(probability)}`,
          )
          .join('、')
      : undefined;
  if (!settings.confirmBeforeSend || candidates.length === 0) {
    if (description) note(`Reflex判定（skill選択）: ${description} を読み込ませます`);
    return recommended;
  }

  const items = candidates.map((skill) => ({
    label: skill.name,
    description: [skill.origin, skill.path].filter(Boolean).join(' · '),
    detail: skill.description,
    picked: recommended.includes(skill),
    skill,
  }));
  const source = new vscode.CancellationTokenSource();
  const cancel = () => source.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const picked = await vscode.window.showQuickPick(
      items,
      {
        canPickMany: true,
        title: `送信するskillの確認 — ${text.trim().split(/\s+/u).join(' ').slice(0, 80)}`,
        placeHolder:
          (deps.provider === 'claude' ? '手動専用のskillは単独で送信してください。' : '') +
          '全解除でskillなし、Escで入力欄に戻ります。',
        ignoreFocusOut: true,
        matchOnDescription: true,
        matchOnDetail: true,
      },
      source.token,
    );
    if (!picked || signal.aborted) return null;
    const selected = picked.map((item) => item.skill);
    // 送信を取り消さずに判定だけ止めるのは、省リソースへ切り替えたとき（Issue #2337）
    const noRecommendation =
      result.kind !== 'unavailable'
        ? 'なし'
        : deps.signal?.aborted === true
          ? '省リソースのため判定なし'
          : '判定失敗';
    note(
      `Reflex推薦: ${description ?? noRecommendation} / 今回の指定: ${selected.map(skillLabel).join('、') || 'なし'}`,
    );
    return selected;
  } finally {
    signal.removeEventListener('abort', cancel);
    source.dispose();
  }
}
