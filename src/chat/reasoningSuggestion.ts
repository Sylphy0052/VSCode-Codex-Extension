import type { ChatItem } from '../appserver/chatState';
import type { ModelInfo } from '../codex/modelCatalog';
import { readSettledCommand } from '../loop/goalLoop';
import type { ProviderId } from '../provider/id';
import type { SessionPreset } from '../sessionPresets';

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function verificationInvocation(command: string): string | undefined {
  // Codexのシェルラッパーを外してから、検証ツールの直接呼び出しだけを見る。
  const shell = /^\/\S+\/(?:bash|sh|zsh) -l?c '([^']+)'$/u.exec(command);
  const invocation = shell?.[1] ?? command;
  return !/[;&|\n`$]/u.test(invocation) &&
    /^(?:(?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|check|typecheck|build)|(?:go|cargo) test|node --test|python3? -m pytest|pytest|jest|vitest|mocha|eslint|tsc)(?:\s|$)/u.test(
      invocation,
    )
    ? invocation
    : undefined;
}

/**
 * 直近ターンで同じ検証が続けて失敗していることを確認する。以前のターンや、
 * 同じコマンドの結果が後から成功・未確定になった場合は根拠にしない。
 */
export function hasRepeatedVerificationFailure(items: readonly ChatItem[]): boolean {
  const attempts = new Map<string, boolean>();
  let repeatedFailure = false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    if (item.kind === 'userMessage') {
      return repeatedFailure;
    }
    if (item.kind !== 'commandExecution' || item.background === true) {
      continue;
    }
    const invocation = verificationInvocation(item.detail);
    if (invocation === undefined) {
      continue;
    }
    const key = JSON.stringify([item.cwd, invocation]);
    const exitCode = readSettledCommand(item)?.exitCode;
    // 126以降はシェルの起動失敗やシグナル終了にも使われるため、検証失敗の根拠にしない。
    const isFailure = exitCode !== undefined && exitCode > 0 && exitCode < 126;
    const allNewerAttemptsFailed = attempts.get(key);
    repeatedFailure ||= allNewerAttemptsFailed === true && isFailure;
    attempts.set(key, allNewerAttemptsFailed !== false && isFailure);
  }
  return false;
}

/** 現在のモデルで選べる、最も近い上位effortを持つ既存プリセットを選ぶ。 */
export function findReasoningSuggestion(
  provider: ProviderId,
  model: ModelInfo | undefined,
  effort: string | undefined,
  presets: readonly SessionPreset[],
  modelAliases: readonly string[] = [],
): SessionPreset | undefined {
  if (model?.supportsEffort !== true || effort === undefined) {
    return undefined;
  }
  const current = EFFORT_ORDER.indexOf(effort);
  if (current < 0 || !model.efforts.some((option) => option.effort === effort)) {
    return undefined;
  }
  let best: SessionPreset | undefined;
  let bestRank = EFFORT_ORDER.length;
  for (const preset of presets) {
    const rank = EFFORT_ORDER.indexOf(preset.effort);
    if (
      preset.provider === provider &&
      (preset.model === '' ||
        preset.model === model.slug ||
        preset.model === model.resolvedModel ||
        modelAliases.includes(preset.model)) &&
      rank > current &&
      rank < bestRank &&
      model.efforts.some((option) => option.effort === preset.effort)
    ) {
      best = preset;
      bestRank = rank;
    }
  }
  return best;
}
