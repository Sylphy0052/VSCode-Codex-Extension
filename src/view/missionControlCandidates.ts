/**
 * Mission Controlから届く、複数案の比較の要求を確かめて実行する（Issue #2439）。
 *
 * 画面は信頼境界の外側として扱う。作業フォルダー・基点・差分は画面から受けず、保存した記録のIDと、
 * 内容を見せたときの印だけを受ける。
 */

import type { CandidateComparisons } from '../candidates/service';
import { CITATION_ELSEWHERE_ERROR, hasCitationMarker } from '../provider/sharedReferences';
import {
  MAX_CANDIDATES,
  MIN_CANDIDATES,
  type CandidateRequest,
  type CandidateResult,
  type CandidateSpec,
  type CandidateStart,
} from '../webview/missionControl/candidateProtocol';
import { parseLaunchRequest } from './missionControlLaunch';

export type CandidatePort = Pick<
  CandidateComparisons,
  'list' | 'start' | 'resume' | 'inspect' | 'verify' | 'stopVerify' | 'prepare' | 'apply' | 'forget'
>;

const MAX_COMMAND_CHARS = 2_000;
const UNREADABLE = '複数案の操作を読み取れませんでした。';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= 200;

/** 不正なら理由の文を返す。 */
function parseStart(raw: Record<string, unknown>): CandidateStart | string {
  const { candidates, parallel, tokenLimit, command } = raw;
  if (
    !Array.isArray(candidates) ||
    candidates.length < MIN_CANDIDATES ||
    candidates.length > MAX_CANDIDATES
  ) {
    return `案は${MIN_CANDIDATES}〜${MAX_CANDIDATES}個にしてください。`;
  }
  const specs: CandidateSpec[] = [];
  let shared: { cwd: string; prompt: string } | undefined;
  for (const candidate of candidates as unknown[]) {
    if (!isRecord(candidate) || !isRecord(candidate.settings)) return UNREADABLE;
    // 会話1件の起動と同じ検証を通す
    const launch = parseLaunchRequest({
      ...candidate.settings,
      provider: candidate.provider,
      cwd: raw.cwd,
      prompt: raw.prompt,
      worktree: false,
    });
    if (typeof launch === 'string') return launch;
    if (launch.provider === 'antigravity') {
      shared = { cwd: launch.cwd, prompt: launch.prompt };
      // 指定した項目だけを持たせる。無い項目は保存せず、CLIの既定にする
      specs.push({
        provider: 'antigravity',
        settings: {
          ...(launch.model === undefined ? {} : { model: launch.model }),
          ...(launch.mode === undefined ? {} : { mode: launch.mode }),
        },
      });
      continue;
    }
    const { provider, cwd, prompt, model, effort, approval, profile } = launch;
    if (launch.preset !== undefined || launch.localEndpoint !== undefined) {
      return '案では、プリセットとローカルの推論先を使えません。';
    }
    shared = { cwd, prompt };
    specs.push({ provider, settings: { model, effort, approval, profile } });
  }
  if (shared === undefined || shared.prompt.trim() === '') return '課題を入力してください。';
  if (hasCitationMarker(shared.prompt)) return CITATION_ELSEWHERE_ERROR;
  if (
    typeof parallel !== 'number' ||
    !Number.isInteger(parallel) ||
    parallel < 1 ||
    parallel > specs.length
  ) {
    return '同時に動かす数は、1から案の数までにしてください。';
  }
  if (
    tokenLimit !== undefined &&
    (typeof tokenLimit !== 'number' || !Number.isSafeInteger(tokenLimit) || tokenLimit < 1)
  ) {
    return 'トークンの上限は1以上の整数にしてください。';
  }
  if (
    command !== undefined &&
    (typeof command !== 'string' ||
      command.trim() === '' ||
      command.length > MAX_COMMAND_CHARS ||
      // 確認の画面に見えない文字で、実行する内容を取り違えさせない
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command))
  ) {
    return `受入の確認コマンドは、改行や制御文字を含まない${MAX_COMMAND_CHARS}字以内の1行にしてください。`;
  }
  return {
    ...shared,
    candidates: specs,
    parallel,
    tokenLimit,
    command: command?.trim(),
  };
}

/** 不正なら理由の文を返す。 */
export function parseCandidateRequest(raw: unknown): CandidateRequest | string {
  if (!isRecord(raw)) return UNREADABLE;
  const { kind, id, candidateId, token } = raw;
  if (kind === 'list') return { kind };
  if (kind === 'start') {
    const start = parseStart(raw);
    return typeof start === 'string' ? start : { kind, ...start };
  }
  if (!isText(id)) return UNREADABLE;
  switch (kind) {
    case 'resume':
    case 'inspect':
    case 'verify':
    case 'stopVerify':
    case 'forget':
      return { kind, id };
    case 'prepare':
      return isText(candidateId) ? { kind, id, candidateId } : UNREADABLE;
    case 'apply':
      return isText(candidateId) && isText(token) ? { kind, id, candidateId, token } : UNREADABLE;
    default:
      return UNREADABLE;
  }
}

type Extra = Omit<CandidateResult, 'comparisons'>;

async function perform(port: CandidatePort, request: CandidateRequest): Promise<Extra> {
  switch (request.kind) {
    case 'list':
      return {};
    case 'start': {
      const startedId = await port.start(request);
      return startedId === undefined
        ? { message: '取りやめました。' }
        : { startedId, message: '案を作り始めました。この画面を閉じても続きます。' };
    }
    case 'resume':
      port.resume(request.id);
      return {};
    case 'inspect':
      await port.inspect(request.id);
      return {};
    case 'verify': {
      const { started } = await port.verify(request.id);
      return { message: started ? '受入の確認を始めました。' : '取りやめました。' };
    }
    case 'stopVerify':
      port.stopVerify(request.id);
      return {};
    case 'prepare':
      return { preparation: await port.prepare(request.id, request.candidateId) };
    case 'apply':
      return { message: await port.apply(request.id, request.candidateId, request.token) };
    case 'forget':
      return (await port.forget(request.id))
        ? { message: '一覧から外しました。作業フォルダーと会話は残っています。' }
        : { message: '取りやめました。' };
  }
}

/** 失敗は、利用者へ見せる文の`Error`で返す。 */
export async function runCandidateRequest(
  port: CandidatePort,
  raw: unknown,
  isTrusted: boolean,
): Promise<CandidateResult> {
  const request = parseCandidateRequest(raw);
  if (typeof request === 'string') throw new Error(request);
  if (!isTrusted && request.kind !== 'list') {
    throw new Error('複数案の比較には、信頼済みのワークスペースが必要です。');
  }
  const extra = await perform(port, request);
  return { comparisons: port.list(), ...extra };
}
