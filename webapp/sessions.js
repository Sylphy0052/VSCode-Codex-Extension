import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const defaultStorage =
  process.env.EXTENSION_STORAGE ||
  join(homedir(), '.vscode-server/data/User/globalStorage/sylphy0052.vscode-codex-extension');

const filename = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/i;
const activities = ['approvalPending', 'handoffPending', 'running', 'backgroundRunning', 'idle'];
const providers = ['codex', 'claude', 'antigravity'];
const staleMs = 45_000;

function locationLabels(cwd) {
  if (!cwd) return { project: '場所未設定' };
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  const index = parts.findIndex((part) => part === '.worktree' || part === '.agents');
  const folder = parts.at(-1);
  const project = (index < 0 ? folder : parts[index - 1]) || '場所未設定';
  return { project, folder: folder !== project ? folder : undefined };
}

// src/htmlReport.tsと同じ会話キーを使い、引き継ぎ時は.linkが指す報告を参照する。
// 報告のファイルの位置を返す。無い・形が違う・リンクなら null。
async function reportFile(storage, provider, threadId) {
  const dir = join(storage, 'html-reports');
  let id = createHash('sha256')
    .update(JSON.stringify([provider, threadId]))
    .digest('hex');
  const link = join(dir, id + '.link');
  try {
    const stat = await lstat(link);
    if (!stat.isFile() || stat.size !== 64) return null;
    id = await readFile(link, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(id)) return null;
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  try {
    if (!(await lstat(join(dir, id))).isDirectory()) return null;
    const file = join(dir, id, 'report.html');
    const report = await lstat(file);
    return report.isFile() ? { file, mtimeMs: report.mtimeMs } : null;
  } catch {
    return null;
  }
}

async function reportTime(storage, provider, threadId) {
  return (await reportFile(storage, provider, threadId))?.mtimeMs ?? null;
}

async function summary(session, windowId, storage) {
  const { title, provider, activity, cwd, threadId, branch } = session ?? {};
  if (
    typeof title !== 'string' ||
    typeof threadId !== 'string' ||
    !providers.includes(provider) ||
    !activities.includes(activity) ||
    (cwd !== undefined && typeof cwd !== 'string')
  )
    return null;
  return {
    title: title.slice(0, 180) || '無題',
    ...locationLabels(cwd),
    branch: typeof branch === 'string' ? branch.slice(0, 120) : '',
    provider,
    activity,
    id: createHash('sha256')
      .update(JSON.stringify([windowId, provider, threadId]))
      .digest('hex'),
    reportAt: await reportTime(storage, provider, threadId),
    model: typeof session.model === 'string' ? session.model.slice(0, 80) : '',
    tokens: Number.isFinite(session.tokens) ? session.tokens : null,
    cost: Number.isFinite(session.costUsd) ? session.costUsd : null,
    purpose: typeof session.purpose === 'string' ? session.purpose.slice(0, 160) : '',
    output: typeof session.lastOutput === 'string' ? session.lastOutput.slice(0, 200) : '',
    changed: Number.isFinite(session.lastOutputAt) ? session.lastOutputAt : null,
    unread: session.unread === true && !session.handoffKept && !session.taskManaged,
    handoffKept: session.handoffKept === true,
    taskManaged: session.taskManaged === true,
    loop: session.loop?.running ? (session.loop.paused ? 'paused' : 'running') : null,
  };
}

async function readWindow(directory, name, now, storage) {
  const file = await open(
    join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (now - stat.mtimeMs > staleMs) return null;
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Invalid snapshot');
    const data = JSON.parse(await file.readFile('utf8'));
    if (
      data?.windowId !== name.slice(0, -5) ||
      !Number.isFinite(data.updatedAt) ||
      !Array.isArray(data.sessions)
    ) {
      throw new Error('Unknown session format');
    }
    if (Math.abs(now - data.updatedAt) > staleMs) return null;
    const rows = [];
    for (const session of data.sessions) {
      const row = await summary(session, data.windowId, storage);
      if (row) rows.push(row);
    }
    const pending = Array.isArray(data.pending)
      ? data.pending.filter(
          (item) => typeof item?.id === 'string' && typeof item?.kind === 'string',
        ).length
      : 0;
    return { rows, pending, skipped: data.sessions.length - rows.length };
  } finally {
    await file.close();
  }
}

export async function sessions(storage = defaultStorage) {
  const directory = join(storage, 'session-hub', 'sessions');
  // 初回の共有ファイルがまだない場合も、外部連携を含む一覧を表示できるようにする。
  const files = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const now = Date.now();
  const rows = [];
  let windows = 0;
  let pending = 0;
  let skipped = 0;
  for (const file of files) {
    if (!file.isFile() || !filename.test(file.name)) continue;
    try {
      const state = await readWindow(directory, file.name, now, storage);
      if (!state) continue;
      windows++;
      pending += state.pending;
      skipped += state.skipped;
      rows.push(...state.rows);
    } catch (error) {
      if (error.code !== 'ENOENT') skipped++;
    }
  }
  return { rows, windows, skipped, pending };
}

/**
 * ブラウザー版MCの会話（ウィンドウ・提供元・会話）から、その会話のHTML報告のファイルを求める
 * （Issue #2519）。共有ファイルに今ある会話だけを対象にし、報告の位置は呼び出し側から画面へ返さない。
 */
export async function sessionReport(target, storage = defaultStorage) {
  const { windowId, provider, threadId } = target ?? {};
  if (
    typeof windowId !== 'string' ||
    !filename.test(windowId + '.json') ||
    !providers.includes(provider) ||
    typeof threadId !== 'string' ||
    threadId === '' ||
    threadId.length > 512
  )
    return null;
  const file = await open(
    join(storage, 'session-hub', 'sessions', windowId + '.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => undefined);
  if (!file) return null;
  try {
    const stat = await file.stat();
    const now = Date.now();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || now - stat.mtimeMs > staleMs) return null;
    const data = JSON.parse(await file.readFile('utf8'));
    if (data?.windowId !== windowId || !Array.isArray(data.sessions)) return null;
    if (!Number.isFinite(data.updatedAt) || Math.abs(now - data.updatedAt) > staleMs) return null;
    if (!data.sessions.some((s) => s?.provider === provider && s?.threadId === threadId))
      return null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
  return (await reportFile(storage, provider, threadId))?.file ?? null;
}
