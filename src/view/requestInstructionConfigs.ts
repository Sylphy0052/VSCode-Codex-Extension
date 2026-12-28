/** 依頼単位の指定（Issue #2340）が上書きする、任意指示2つの設定を読む。 */

import { readChatProsConsConfig, readChatTurnSummaryConfig } from '../config';
import type { RequestInstructionConfigs } from './requestInstructions';

export function readRequestInstructionConfigs(): RequestInstructionConfigs {
  return { prosCons: readChatProsConsConfig(), turnSummary: readChatTurnSummaryConfig() };
}
