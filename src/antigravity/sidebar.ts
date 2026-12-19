import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { cliModels, executable, loginHint, record, rows, str } from './acp';
import type { State } from './protocol';

export async function sidebarModels(cwd: string, signal: AbortSignal) {
  const models = await cliModels(executable(), cwd, signal);
  // CLIの表示名だけを分け、送信するIDは必ず取得した組み合わせを使う。
  return Array.from(models, ([id, name]) => {
    const match = /^(.+) \((None|Low|Medium|High|XHigh|Extra|Max)\)$/i.exec(name);
    return { id, name: match?.[1] ?? name, effort: match?.[2] ?? '' };
  });
}

async function signedIn(signal: AbortSignal) {
  try {
    await promisify(execFile)(executable(), ['login', '--status'], {
      cwd: homedir(),
      signal,
      timeout: 15000,
      windowsHide: true,
    });
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

// OAuthのURL・コード・認証情報はCLIに任せ、出力もログやWebviewに転送しない。
export async function loginAgy(signal: AbortSignal) {
  const file = executable();
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Antigravityへのログインをブラウザーで完了してください',
      cancellable: true,
    },
    async (_, token) => {
      const cancel = new AbortController();
      const subscription = token.onCancellationRequested(() => cancel.abort());
      const combined = AbortSignal.any([signal, cancel.signal]);
      try {
        await promisify(execFile)(file, ['acp', '--login'], {
          cwd: homedir(),
          signal: combined,
          timeout: 180000,
          windowsHide: true,
        });
        if (!(await signedIn(combined))) throw new Error('未ログイン');
      } catch {
        if (!combined.aborted)
          throw new Error(
            'ログインを確認できませんでした。ブラウザーとCLIの状態を確認してください。',
          );
      } finally {
        subscription.dispose();
      }
    },
  );
}

export async function sidebarAccount(cwd: string, signal: AbortSignal) {
  if (!(await signedIn(signal))) return ['未ログイン'];
  try {
    return ['ログイン済み', ...(await sidebarUsage(cwd, signal))];
  } catch (e) {
    if (signal.aborted) throw e;
    return ['ログイン済み', '利用枠を取得できませんでした。'];
  }
}

async function sidebarUsage(cwd: string, signal: AbortSignal) {
  const { stdout } = await promisify(execFile)(executable(), ['usage', '--json'], {
    cwd,
    signal,
    timeout: 30000,
    windowsHide: true,
  });
  const command = record(record(JSON.parse(stdout)).command);
  const limits = rows(record(command.data).groups).flatMap((group) =>
    rows(group.buckets).flatMap((bucket) => {
      const left = bucket.remaining_fraction;
      const name = str(bucket.name) || str(group.name);
      if (!name || typeof left !== 'number' || left < 0 || left > 1) return [];
      return [name + '　残り' + Math.round(left * 100) + '%'];
    }),
  );
  if (!limits.length) throw new Error('利用枠が見つかりません。');
  return limits;
}

// agy modelsにはCLI専用のモデルも含まれる。会話用の候補は開始時のACP応答で確定する。
export async function resolveSidebarSettings(
  state: State,
  requested: Pick<State, 'model' | 'mode'>,
  signal: AbortSignal,
) {
  const target = { model: requested.model || state.model, mode: requested.mode || state.mode };
  for (const key of ['model', 'mode'] as const) {
    const choices = key === 'model' ? state.models : state.modes;
    if (!requested[key] || choices.some((choice) => choice.id === target[key])) continue;
    const label = key === 'model' ? 'モデル' : '実行モード';
    const items = choices.map(({ id, name, description }) => ({
      label: name || id,
      description,
      id,
    }));
    if (!items.length && key === 'mode') {
      items.push({
        label: 'CLIの既定で続行',
        description: '実行モードの指定には未対応です',
        id: '',
      });
    }
    if (!items.length) throw new Error('会話で利用できるモデルがありません。' + loginHint);
    // 会話のタブを閉じたら、選択欄も閉じる。先に閉じていれば出さない
    if (signal.aborted) return;
    const source = new vscode.CancellationTokenSource();
    const cancel = () => source.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    const picked = await Promise.resolve(
      vscode.window.showQuickPick(
        items,
        {
          title: '指定した' + label + 'はこの会話では使えません',
          placeHolder: 'この会話で使う' + label + 'を選んでください',
        },
        source.token,
      ),
    ).finally(() => {
      signal.removeEventListener('abort', cancel);
      source.dispose();
    });
    if (signal.aborted || !picked) return;
    target[key] = picked.id;
  }
  return target;
}
