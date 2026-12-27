import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';

import { ChatConversationTracker } from '../chat/chatConversationTracker';
import { createChatSegmentRecorder } from '../chat/chatRetrospective';
import { readChatRetrospectiveSettingsRaw, readSelfImproveSourcesRaw } from '../config';
import { normalizeChatRetrospectiveSettings } from '../orchestrator/retrospectiveMetrics/chat';
import type { RunRetrospective } from '../orchestrator/runRetrospective';
import { RUN_METRICS_DIR_NAME } from '../orchestrator/runMetricsStore';
import type { RunNotesStore } from '../orchestrator/runNotes';
import { normalizeRetrospectiveSources } from '../orchestrator/runSummary';

/** 終了時に記録を待つ上限。VS Codeは`deactivate`を約5秒で打ち切るので、それより短くする。 */
const FLUSH_LIMIT_MS = 3_000;

/** 今の組み立ての、記録を待つ口。`deactivate`から呼ぶ（`flushChatRetrospective`）。 */
let flushActive: (() => Promise<void>) | undefined;

/** 会話の区切りを追わせる画面（`BaseChatViewManager`）。 */
export interface ChatConversationHost {
  setConversationTracker(tracker: ChatConversationTracker): void;
}

export interface ChatRetrospectiveSetupDeps {
  hosts: readonly ChatConversationHost[];
  retrospective: Pick<RunRetrospective, 'onRunFinished' | 'resolveOwnRepo'>;
  runNotes: RunNotesStore | undefined;
  globalStorageDir: string;
  extensionVersion: string;
  log(message: string): void;
}

/**
 * 通常チャットの会話を区切って振り返る（Issue #2123）。Codex・Claudeの画面で1つの追跡器を共有し、
 * 区切りを指標・教訓・振り返りへ渡す。返したDisposableは途中の会話を区切って渡し、タイマーを止める。
 * 書き込みは待たないので、終了時は先に`flushChatRetrospective`で待つ（Issue #2892）。
 */
export function setupChatRetrospective(deps: ChatRetrospectiveSetupDeps): vscode.Disposable {
  const settings = (): ReturnType<typeof normalizeChatRetrospectiveSettings> =>
    normalizeChatRetrospectiveSettings(readChatRetrospectiveSettingsRaw());
  let stopping = false;
  const record = createChatSegmentRecorder({
    metricsDir: path.join(deps.globalStorageDir, RUN_METRICS_DIR_NAME),
    extensionVersion: deps.extensionVersion,
    claudeHome: path.join(os.homedir(), '.claude'),
    sources: () => normalizeRetrospectiveSources(readSelfImproveSourcesRaw()),
    settings,
    runNotes: deps.runNotes,
    retrospective: deps.retrospective,
    isStopping: () => stopping,
    log: deps.log,
  });
  const pending = new Set<Promise<unknown>>();
  const tracker = new ChatConversationTracker({
    idleMs: () => settings().idleMinutes * 60_000,
    onSegment: (segment, finishedAt) => {
      const recording = record(segment, finishedAt).catch((e: unknown) => {
        deps.log(
          `[chat retrospective] 会話を記録できませんでした: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
      pending.add(recording);
      void recording.finally(() => pending.delete(recording));
    },
  });
  for (const host of deps.hosts) {
    host.setConversationTracker(tracker);
  }
  const flush = async (): Promise<void> => {
    stopping = true;
    tracker.dispose();
    await Promise.all(pending);
  };
  flushActive = flush;
  return {
    dispose: () => {
      if (flushActive === flush) {
        flushActive = undefined;
      }
      tracker.dispose();
    },
  };
}

/**
 * 終了時に、途中の会話を区切って指標と教訓の記録が終わるのを待つ（Issue #2892）。VS Codeが終了を待つ時間には
 * 限りがあるので、`limitMs`で諦める。間に合わなかった分は捨てる（Issue #2128）。
 */
export async function flushChatRetrospective(limitMs = FLUSH_LIMIT_MS): Promise<void> {
  if (flushActive === undefined) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  try {
    await Promise.race([flushActive(), limit]);
  } finally {
    clearTimeout(timer);
  }
}
