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

/** 表示中の選択欄。次は、これが閉じてから出す。 */
let picking: Promise<unknown> = Promise.resolve();

/**
 * 選択欄を1つずつ出す。後から出した選択欄は前のものを取り消しとして閉じるので、ウィンドウの
 * 再読み込みで複数のタブが同時に復元されたときに、選ぶ前のタブが閉じてしまう（Issue #2882）。
 */
function pickInTurn<T extends vscode.QuickPickItem>(
  items: T[],
  options: vscode.QuickPickOptions,
  signal: AbortSignal,
): Promise<T | undefined> {
  const run = picking.then(async () => {
    // 会話のタブを閉じたら、選択欄も閉じる。先に閉じていれば出さない
    if (signal.aborted) return undefined;
    const source = new vscode.CancellationTokenSource();
    const settled = new AbortController();
    const closed = new Promise<undefined>((resolve) => {
      const cancel = () => {
        source.cancel();
        resolve(undefined);
      };
      signal.addEventListener('abort', cancel, { once: true, signal: settled.signal });
    });
    try {
      return await Promise.race([
        vscode.window.showQuickPick(items, options, source.token),
        closed,
      ]);
    } finally {
      settled.abort();
      source.dispose();
    }
  });
  picking = run.catch(() => undefined);
  return run;
}

function choiceItems(choices: State['modes']) {
  return choices.map(({ id, name, description }) => ({ label: name || id, description, id }));
}

/**
 * 実行モードを使えなかった会話で、使うモードを選ばせる（Issue #2882）。取り消しは`undefined`。
 * 復元の直後はフォーカスが移りやすいので、外れても閉じない。
 */
export async function pickMode(
  conversation: string,
  mode: string,
  choices: State['modes'],
  signal: AbortSignal,
): Promise<string | undefined> {
  const picked = await pickInTurn(
    choiceItems(choices),
    {
      title: `${conversation}: 実行モード「${mode}」を使えません`,
      placeHolder: 'この会話で使う実行モードを選んでください。取り消すと会話を閉じます',
      ignoreFocusOut: true,
    },
    signal,
  );
  return signal.aborted ? undefined : picked?.id;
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
    const items = choiceItems(choices);
    if (!items.length && key === 'mode') {
      items.push({
        label: 'CLIの既定で続行',
        description: '実行モードの指定には未対応です',
        id: '',
      });
    }
    if (!items.length) throw new Error('会話で利用できるモデルがありません。' + loginHint);
    const picked = await pickInTurn(
      items,
      {
        title: '指定した' + label + 'はこの会話では使えません',
        placeHolder: 'この会話で使う' + label + 'を選んでください',
      },
      signal,
    );
    if (signal.aborted || !picked) return;
    target[key] = picked.id;
  }
  return target;
}
