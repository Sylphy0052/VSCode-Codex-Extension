import { readAnswererJudgeConfig, readAutoReplyReflexConfig, readReflexEnabled } from '../config';
import {
  judgeRoadmapQuestion,
  type RoadmapQuestionVerdict,
} from '../orchestrator/roadmapQuestionMcp';
import { judgeStageQuestion, type StageQuestionVerdict } from '../orchestrator/stageQuestionJudge';
import type { StageReconsiderContext } from '../orchestrator/stageQuestionReconsider';
import type { GateJudgeQuestion } from '../orchestrator/taskRunGates';
import type { TaskRunEngine } from '../orchestrator/taskRunState';
import {
  ANSWERER_USER_FALLBACK,
  judgeQuestionAnswerer,
  type AnswererQuestion,
  type AnswererVerdict,
} from '../reflex/answererJudge';
import type { ReflexJudgeDeps } from '../reflex/reflexJudge';

export interface StageReflexJudgeDeps {
  /** 判定に使うCLIの依存。判定しないときは呼ばない。 */
  reflexDeps: (engine: TaskRunEngine) => ReflexJudgeDeps;
  /** runのOrchestratorが回答を引き受けられるか。 */
  canDecide: (runId: string) => boolean;
  /** 回答者判定の結果を1行ずつ出す口（Issue #1819）。 */
  logInfo?: (message: string) => void;
}

export interface StageReflexJudges {
  /** 関門の判定。 */
  judgeByReflex: (
    engine: TaskRunEngine,
    question: GateJudgeQuestion,
    reflexEnabled: boolean | undefined,
  ) => Promise<RoadmapQuestionVerdict>;
  /**
   * 工程の質問の判定（Issue #2237）。`reconsider`が無ければ`judgeByReflex`と同じ判定をする。
   */
  judgeStageQuestionByReflex: (
    engine: TaskRunEngine,
    question: GateJudgeQuestion,
    reflexEnabled: boolean | undefined,
    reconsider?: StageReconsiderContext,
  ) => Promise<StageQuestionVerdict>;
  judgeAnswerer: (
    runId: string,
    engine: TaskRunEngine,
    question: AnswererQuestion,
    reflexEnabled: boolean | undefined,
  ) => Promise<AnswererVerdict>;
}

/**
 * 工程セッションの質問・関門を判定する口を作る。`setupTaskRun`から切り出し、タブのReflex設定で
 * 人へ回す分岐を単体テストできるようにした（Issue #1731）。
 */
export function createStageReflexJudges(deps: StageReflexJudgeDeps): StageReflexJudges {
  return {
    // 関門の自動回答。工程セッションのタブのReflex（`reflexEnabled`。`undefined`なら
    // グローバル設定）と`agent.chat.autoReply.reflex.enabled`のどちらかが無効ならユーザーへ回す（Issue #1727）
    judgeByReflex: async (engine, question, reflexEnabled) => {
      const settings = readAutoReplyReflexConfig(reflexEnabled ?? readReflexEnabled());
      return settings.enabled
        ? judgeRoadmapQuestion(deps.reflexDeps(engine), question, settings.answerThreshold)
        : { kind: 'human', summary: undefined };
    },
    // 工程の質問の自動回答。Reflexの設定の扱いは`judgeByReflex`と同じ
    judgeStageQuestionByReflex: async (engine, question, reflexEnabled, reconsider) => {
      const settings = readAutoReplyReflexConfig(reflexEnabled ?? readReflexEnabled());
      return settings.enabled
        ? judgeStageQuestion(
            deps.reflexDeps(engine),
            question,
            settings.answerThreshold,
            reconsider,
          )
        : { kind: 'human', summary: undefined };
    },
    // 回答者判定（Issue #1708）。無効、またはOrchestratorへ任せられないならすべてユーザーへ回す。
    // 工程セッションからの問いなので、そのタブのReflexに従う（Issue #1727）
    judgeAnswerer: async (runId, engine, question, reflexEnabled) => {
      const settings = readAnswererJudgeConfig(reflexEnabled ?? readReflexEnabled());
      return settings.enabled && deps.canDecide(runId)
        ? judgeQuestionAnswerer(deps.reflexDeps(engine), question, settings.threshold, deps.logInfo)
        : ANSWERER_USER_FALLBACK;
    },
  };
}
