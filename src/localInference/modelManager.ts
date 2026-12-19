import { randomUUID } from 'node:crypto';
import { LockTimeoutError, withFileLock } from '../util/keyedStateFile';
import type { LocalInferenceEndpoint } from './endpoint';
import { reasonOf } from './errorText';
import { findModelStorage, freeBytes, remainingBytes } from './modelStorage';
import { modelLoads } from './modelState';
import { OllamaRuntime } from './ollama';
import {
  displayModelName,
  fetchModelRelease,
  modelNameKey,
  parseModelName,
  type ModelBlob,
  type ModelName,
  type ModelRelease,
} from './ollamaRegistry';
import {
  isActivePull,
  PULL_HEARTBEAT_MS,
  PULL_STALE_MS,
  PullRecordStore,
  type PullRecord,
} from './pullRecord';
import type { InstalledModel, LocalInferenceRuntime, RuntimeResult } from './runtime';
import type { ServerSession } from './server';
import { serverAddress } from './serverRecord';

/** モデルの取得・中断・再開・削除（Issue #2434）。 */

export type ModelActionResult = { ok: true; message: string } | { ok: false; message: string };

type ModelRuntime = Pick<
  LocalInferenceRuntime,
  'listInstalled' | 'listRunning' | 'pullModel' | 'deleteModel'
>;

/** 導入済みのモデル。同じ名前の中身が複数あれば、`version`へまとめる。 */
export interface ManagedModel {
  id: string;
  /** 中身を表す値。取れなければ`undefined`。 */
  version: string | undefined;
  sizeBytes: number | undefined;
}

export interface ModelInventory {
  /** モデルの保存先。分からなければ`undefined`。 */
  storage: string | undefined;
  models: ManagedModel[];
  active: PullRecord[];
  interrupted: PullRecord[];
}

export interface PullPlan {
  endpoint: LocalInferenceEndpoint;
  modelId: string;
  release: ModelRelease;
  storage: string | undefined;
  /** 取得済みの分を除いた、必要な容量。保存先が分からなければ全体の容量。 */
  neededBytes: number;
  freeBytes: number | undefined;
  /** 置き換わる、導入済みの別の版。 */
  replaces: ManagedModel | undefined;
  /** 中断した取得の記録。 */
  previous: PullRecord | undefined;
}

export interface DeletePlan {
  endpoint: LocalInferenceEndpoint;
  model: ManagedModel;
  storage: string | undefined;
}

export interface ModelManagerDeps {
  /** 取得の記録とロックの置き場所。全ウィンドウで共有する。 */
  dir: string;
  endpoints: () => readonly LocalInferenceEndpoint[];
  /** 全ウィンドウの開いている会話。 */
  sessions: () => readonly ServerSession[];
  /** 会話ごとの推論先の記録を読めないか。読めなければ、使用中の会話を確かめられない。 */
  isSessionStoreUnreadable: () => boolean;
  runtimeFor?: (endpoint: Pick<LocalInferenceEndpoint, 'baseUrl'>) => ModelRuntime;
  fetchRelease?: (name: ModelName) => Promise<RuntimeResult<ModelRelease>>;
  findStorage?: (baseUrl: string) => Promise<string | undefined>;
  freeBytes?: (dir: string) => Promise<number | undefined>;
  remainingBytes?: (dir: string, blobs: readonly ModelBlob[]) => Promise<number>;
  now?: () => number;
}

const fail = (message: string): { ok: false; message: string } => ({ ok: false, message });

export function formatByteSize(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${Math.ceil(bytes / 1024 ** 2)} MiB`;
}

/** 版の値は長いため、見分けられる長さだけを見せる。 */
export const shortVersion = (version: string | undefined): string =>
  version === undefined
    ? '不明'
    : version
        .split(',')
        .map((digest) => digest.slice(0, 12))
        .join('、');

const bareDigest = (digest: string): string => digest.replace(/^sha256:/u, '');

/** 動かす環境によって中身が変わるモデルは、一覧に同じ名前で複数回出る。 */
function groupInstalled(models: readonly InstalledModel[]): ManagedModel[] {
  const groups = new Map<string, InstalledModel[]>();
  for (const model of models) {
    groups.set(model.id, [...(groups.get(model.id) ?? []), model]);
  }
  return [...groups].map(([id, rows]) => {
    const digests = rows.flatMap(({ digest }) => (digest === undefined ? [] : bareDigest(digest)));
    const sizes = rows.flatMap(({ sizeBytes }) => (sizeBytes === undefined ? [] : sizeBytes));
    return {
      id,
      version: digests.length === rows.length ? [...digests].sort().join(',') : undefined,
      sizeBytes: sizes.length === rows.length ? sizes.reduce((a, b) => a + b, 0) : undefined,
    };
  });
}

const findModel = (models: readonly ManagedModel[], modelId: string): ManagedModel | undefined =>
  models.find(({ id }) => modelNameKey(id) === modelNameKey(modelId));

/** 取得の終わりに、記録の読み書きを待つ上限。 */
export const RECORD_FINISH_LIMIT_MS = 5_000;

/** 終わるか失敗するか、上限が来るまで待つ。保存先が応答しないときに、結果の表示まで止めないため。 */
async function settleWithin(work: Promise<void>, limitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  await Promise.race([work.catch(() => undefined), limit]);
  clearTimeout(timer);
}

export class ModelManager {
  private readonly store: PullRecordStore;
  private readonly runtimeFor: NonNullable<ModelManagerDeps['runtimeFor']>;
  private readonly findStorage: (baseUrl: string) => Promise<string | undefined>;
  private readonly now: () => number;

  constructor(private readonly deps: ModelManagerDeps) {
    this.store = new PullRecordStore(deps.dir);
    this.runtimeFor = deps.runtimeFor ?? ((endpoint) => new OllamaRuntime(endpoint));
    this.findStorage = deps.findStorage ?? findModelStorage;
    this.now = deps.now ?? Date.now;
  }

  /** 導入済みのモデルと、取得中・中断した取得。 */
  async inventory(endpoint: LocalInferenceEndpoint): Promise<RuntimeResult<ModelInventory>> {
    const [installed, storage] = await Promise.all([
      this.runtimeFor(endpoint).listInstalled(),
      this.findStorage(endpoint.baseUrl),
    ]);
    if (installed.status !== 'ok') {
      return installed;
    }
    const models = groupInstalled(installed.data);
    let all: PullRecord[];
    try {
      all = await this.store.list();
    } catch (error) {
      return { status: 'failed', message: `取得の記録を読めません（${reasonOf(error)}）` };
    }
    const key = storageKeyOf(endpoint, storage);
    const records = all.filter(({ storageKey }) => storageKey === key);
    const isActive = (record: PullRecord): boolean => isActivePull(record, this.now());
    // ターミナルなどで取得し終えたものは、再開の対象に出さない
    const isFinished = (record: PullRecord): boolean =>
      !isActive(record) && findModel(models, record.modelId)?.version === record.digest;
    // 消せなくても、次に一覧を出すときにまた試す
    await Promise.allSettled(records.filter(isFinished).map((r) => this.store.remove(r)));
    return {
      status: 'ok',
      data: {
        storage,
        models,
        active: records.filter(isActive),
        interrupted: records.filter((record) => !isActive(record) && !isFinished(record)),
      },
    };
  }

  /** 取得の前に、版・必要な容量・保存先・空きを確かめる。 */
  async planPull(
    endpoint: LocalInferenceEndpoint,
    input: string,
  ): Promise<{ ok: true; plan: PullPlan } | { ok: false; message: string }> {
    const parsed = parseModelName(input);
    if (!parsed.ok) {
      return parsed;
    }
    const [release, inventory] = await Promise.all([
      (this.deps.fetchRelease ?? fetchModelRelease)(parsed.name),
      this.inventory(endpoint),
    ]);
    if (release.status !== 'ok') {
      return fail(release.message);
    }
    if (inventory.status !== 'ok') {
      return fail(`推論先のモデルの一覧を取れません。${inventory.message}`);
    }
    const { storage, models, interrupted } = inventory.data;
    const modelId = displayModelName(parsed.name);
    const installed = findModel(models, modelId);
    if (installed?.version === release.data.digest) {
      return fail(`「${modelId}」の同じ版が導入済みです`);
    }
    const plan: PullPlan = {
      endpoint,
      modelId,
      release: release.data,
      storage,
      ...(await this.measure(storage, release.data)),
      replaces: installed,
      previous: interrupted.find((r) => modelNameKey(r.modelId) === modelNameKey(modelId)),
    };
    try {
      const refusal = await this.pullRefusal(plan);
      return refusal === undefined ? { ok: true, plan } : fail(refusal);
    } catch (error) {
      return fail(`取得できるか確かめられません（${reasonOf(error)}）`);
    }
  }

  /** 確認の済んだ取得を行う。`signal`で中断する。 */
  async pull(
    plan: PullPlan,
    onProgress: (completedBytes: number) => void,
    signal: AbortSignal,
  ): Promise<ModelActionResult> {
    let claimed: Awaited<ReturnType<ModelManager['claim']>>;
    try {
      claimed = await this.claim(plan);
    } catch (error) {
      return fail(`モデルの取得を始められません（${reasonOf(error)}）`);
    }
    return 'refusal' in claimed
      ? fail(claimed.refusal)
      : this.runPull(plan, claimed.record, onProgress, signal);
  }

  /** 中断した取得の記録を消す。途中のデータは推論先に残る。 */
  forget(record: PullRecord): Promise<void> {
    return this.store.remove(record);
  }

  /**
   * モデルを削除する。`confirm`は対象を見せて確かめる処理。確認の後に、版と使用中の会話を
   * 読み直し、変わっていれば消さない。
   */
  async delete(
    endpoint: LocalInferenceEndpoint,
    modelId: string,
    version: string | undefined,
    confirm: (plan: DeletePlan) => Promise<boolean>,
  ): Promise<ModelActionResult> {
    try {
      const shown = await this.checkDelete(endpoint, modelId, version);
      if ('refusal' in shown) {
        return fail(shown.refusal);
      }
      if (!(await confirm(shown.plan))) {
        return { ok: true, message: '削除を取りやめました。モデルは残っています' };
      }
      // 削除の間に、ファイルを共有する別のモデルの取得を始めさせない
      return await this.exclusive(async () => {
        const current = await this.checkDelete(endpoint, modelId, version);
        if ('refusal' in current) {
          return fail(current.refusal);
        }
        if (current.plan.storage !== shown.plan.storage) {
          return fail('確認の間にモデルの保存先が変わったため、削除しませんでした');
        }
        const deleted = await this.runtimeFor(endpoint).deleteModel(modelId);
        return deleted.status === 'ok'
          ? { ok: true, message: `「${modelId}」を削除しました` }
          : fail(deleted.message);
      });
    } catch (error) {
      return fail(`モデルを削除できません（${reasonOf(error)}）`);
    }
  }

  /** 取得の開始と削除を、全ウィンドウで1つずつ行う。 */
  private async exclusive<R>(body: () => Promise<R>): Promise<R> {
    await this.store.prepare();
    try {
      return await withFileLock(this.store.lockPath(), body, { keepLiveOwner: true });
    } catch (error) {
      // 大きいモデルの削除は、待つ上限より長くかかることがある
      throw error instanceof LockTimeoutError
        ? new Error(
            'ほかのウィンドウでモデルの取得の準備か削除を行っています。少し待ってからやり直してください',
            { cause: error },
          )
        : error;
    }
  }

  private async measure(
    storage: string | undefined,
    release: ModelRelease,
  ): Promise<Pick<PullPlan, 'neededBytes' | 'freeBytes'>> {
    if (storage === undefined) {
      return { neededBytes: release.totalBytes, freeBytes: undefined };
    }
    const [needed, free] = await Promise.all([
      (this.deps.remainingBytes ?? remainingBytes)(storage, release.blobs),
      (this.deps.freeBytes ?? freeBytes)(storage),
    ]);
    return { neededBytes: needed, freeBytes: free };
  }

  /** 取得を始められない理由。 */
  private async pullRefusal(plan: PullPlan): Promise<string | undefined> {
    const { endpoint, modelId, storage, replaces } = plan;
    const key = storageKeyOf(endpoint, storage);
    const active = await this.activePulls(key);
    const same = active.find(
      (r) => r.storageKey === key && modelNameKey(r.modelId) === modelNameKey(modelId),
    );
    if (same !== undefined) {
      return `「${modelId}」は取得中です（${progressText(same)}）。終わるとモデルの一覧に出ます`;
    }
    // 置き換えの終わりに、Ollamaは参照の無いファイルを消す。取得中の別のモデルと共有するファイルも
    // まだ参照されていないため、消えてしまう
    const blocking = active.find((r) => r.isReplacement || replaces !== undefined);
    if (blocking !== undefined) {
      return `「${blocking.modelId}」の取得が終わってから始めてください。同時に行うと、共有するファイルが消えることがあります`;
    }
    if (plan.freeBytes !== undefined && plan.freeBytes < plan.neededBytes) {
      return `保存先の空きが足りません。必要: ${formatByteSize(plan.neededBytes)}、空き: ${formatByteSize(plan.freeBytes)}（${storage ?? '不明'}）`;
    }
    if (replaces === undefined) {
      return undefined;
    }
    const usage = await this.usageOf(endpoint, storage, replaces);
    return usage === undefined
      ? undefined
      : `導入済みの「${replaces.id}」が別の版に置き換わるため、取得できません。${usage}`;
  }

  /** 始められるかを確かめ直して、取得中の記録を残す。同じ取得を2つ始めさせない。 */
  private async claim(plan: PullPlan): Promise<{ record: PullRecord } | { refusal: string }> {
    const { endpoint, modelId, release, replaces } = plan;
    const storageKey = storageKeyOf(endpoint, plan.storage);
    return this.exclusive(async () => {
      const [inventory, measured] = await Promise.all([
        this.inventory(endpoint),
        this.measure(plan.storage, release),
      ]);
      if (inventory.status !== 'ok') {
        return { refusal: inventory.message };
      }
      if (
        inventory.data.storage !== plan.storage ||
        findModel(inventory.data.models, modelId)?.version !== replaces?.version
      ) {
        return { refusal: '確認の間に推論先の状態が変わりました。もう一度やり直してください' };
      }
      const refusal = await this.pullRefusal({ ...plan, ...measured });
      if (refusal !== undefined) {
        return { refusal };
      }
      const record: PullRecord = {
        storageKey,
        modelId,
        digest: release.digest,
        totalBytes: release.totalBytes,
        completedBytes: 0,
        status: 'active',
        isReplacement: replaces !== undefined,
        token: randomUUID(),
        updatedAt: this.now(),
      };
      await this.store.write(record);
      return { record };
    });
  }

  private async runPull(
    plan: PullPlan,
    claimed: PullRecord,
    onProgress: (completedBytes: number) => void,
    signal: AbortSignal,
  ): Promise<ModelActionResult> {
    const completed = new Map<string, number>();
    const snapshot = (status: PullRecord['status']): PullRecord => ({
      ...claimed,
      completedBytes: [...completed.values()].reduce((sum, bytes) => sum + bytes, 0),
      status,
      updatedAt: this.now(),
    });
    // 記録を保てなくなると、別のウィンドウが同じ取得や削除を始められる。その前に自分の取得を止める
    const lost = new AbortController();
    // 終わらないか失敗の続く更新の、始めの時刻。最後の更新からの時間で測ると、スリープからの復帰で止まる
    let pendingSince: number | undefined;
    let isWriting = false;
    const stopIfOverdue = (): void => {
      if (pendingSince !== undefined && this.now() - pendingSince > PULL_STALE_MS / 2) {
        lost.abort();
      }
    };
    const heartbeat = async (): Promise<void> => {
      isWriting = true;
      pendingSince ??= this.now();
      try {
        if (!(await this.store.update(snapshot('active')))) {
          lost.abort();
        }
        pendingSince = undefined;
      } catch {
        stopIfOverdue();
      } finally {
        isWriting = false;
      }
    };
    let writing = Promise.resolve();
    const beat = setInterval(() => {
      if (isWriting) {
        stopIfOverdue();
      } else {
        writing = heartbeat();
      }
    }, PULL_HEARTBEAT_MS);
    let pulled: RuntimeResult<void>;
    try {
      pulled = await this.runtimeFor(plan.endpoint).pullModel(
        plan.modelId,
        ({ digest, completedBytes }) => {
          completed.set(digest, completedBytes);
          onProgress(snapshot('active').completedBytes);
        },
        AbortSignal.any([signal, lost.signal]),
      );
    } finally {
      clearInterval(beat);
    }
    // 終わりの記録を、遅れて届いた途中の記録で上書きしない
    const finishRecord = async (): Promise<void> => {
      await writing;
      if (pulled.status === 'ok') {
        await this.store.remove(claimed);
      } else {
        await this.store.update(snapshot('interrupted'));
      }
    };
    // 残った記録は、導入済みの版と同じなら次に一覧を出すときに消え、違えば中断した取得として出る
    await settleWithin(finishRecord(), RECORD_FINISH_LIMIT_MS);
    if (pulled.status !== 'ok') {
      if (lost.signal.aborted && !signal.aborted) {
        return fail(
          `「${plan.modelId}」の取得の記録を更新できなくなったため、取得を止めました。ほかのウィンドウで取得していないか、モデルの一覧で確かめてください`,
        );
      }
      return signal.aborted
        ? {
            ok: true,
            message: `「${plan.modelId}」の取得を中断しました。途中のデータは残っていて、続きから再開できます`,
          }
        : fail(`${pulled.message}。途中のデータは残っていて、続きから再開できます`);
    }
    return this.verify(plan);
  }

  /** 導入された版が、取得の前に確かめた版と同じかを照合する。 */
  private async verify(plan: PullPlan): Promise<ModelActionResult> {
    const installed = await this.runtimeFor(plan.endpoint).listInstalled();
    if (installed.status !== 'ok') {
      return fail(`取得は終わりましたが、導入された版を確かめられません。${installed.message}`);
    }
    const actual = findModel(groupInstalled(installed.data), plan.modelId);
    if (actual === undefined) {
      return fail(`取得は終わりましたが、「${plan.modelId}」が推論先の一覧にありません`);
    }
    return actual.version === plan.release.digest
      ? { ok: true, message: `「${plan.modelId}」を取得しました` }
      : fail(
          `「${plan.modelId}」は、確認した版（${shortVersion(plan.release.digest)}）と違う版（${shortVersion(actual.version)}）で導入されました。取得の間に配布元の版が変わった可能性があります`,
        );
  }

  private async checkDelete(
    endpoint: LocalInferenceEndpoint,
    modelId: string,
    version: string | undefined,
  ): Promise<{ plan: DeletePlan } | { refusal: string }> {
    const inventory = await this.inventory(endpoint);
    if (inventory.status !== 'ok') {
      return { refusal: `推論先のモデルの一覧を取れません。${inventory.message}` };
    }
    const { storage, models } = inventory.data;
    const model = models.find(({ id }) => id === modelId);
    if (model === undefined) {
      return { refusal: `「${modelId}」は推論先にありません` };
    }
    if (model.version === undefined) {
      return { refusal: `「${modelId}」の版を確かめられないため、削除しません` };
    }
    if (model.version !== version) {
      return { refusal: `「${modelId}」の版が変わっています。確かめてからやり直してください` };
    }
    const active = await this.activePulls(storageKeyOf(endpoint, storage));
    if (active.length > 0) {
      const names = active.map((record) => `「${record.modelId}」`).join('、');
      return {
        refusal: `${names}の取得が終わってから削除してください。同時に行うと、共有するファイルが消えることがあります`,
      };
    }
    const usage = await this.usageOf(endpoint, storage, model);
    return usage === undefined
      ? { plan: { endpoint, model, storage } }
      : { refusal: `「${modelId}」を削除できません。${usage}` };
  }

  /** 保存先を共有する取得。保存先が分からない接続先の取得は、共有しているとみなす。 */
  private async activePulls(storageKey: string): Promise<PullRecord[]> {
    return (await this.store.list()).filter(
      (record) =>
        isActivePull(record, this.now()) &&
        (record.storageKey === storageKey ||
          isUnknownStorage(record.storageKey) ||
          isUnknownStorage(storageKey)),
    );
  }

  /**
   * モデルが使われていれば、その理由。確かめられないときも、使われているものとして扱う。
   * 保存先を共有する別の接続先も見る。保存先が分からない接続先は、共有しているとみなす。
   */
  private async usageOf(
    target: LocalInferenceEndpoint,
    storage: string | undefined,
    model: ManagedModel,
  ): Promise<string | undefined> {
    if (this.deps.isSessionStoreUnreadable()) {
      return '会話ごとの推論先の記録を読めず、使っている会話を確かめられません';
    }
    const targetKey = serverAddress(target.baseUrl).key;
    const others = this.deps
      .endpoints()
      .filter(({ baseUrl }) => serverAddress(baseUrl).key !== targetKey);
    const candidates = await Promise.all(
      others.map(async (endpoint) => ({
        endpoint,
        storage: await this.findStorage(endpoint.baseUrl),
      })),
    );
    const shared = [
      { endpoint: target, isCertain: true },
      ...candidates
        .filter((c) => c.storage === undefined || storage === undefined || c.storage === storage)
        .map((c) => ({ endpoint: c.endpoint, isCertain: c.storage !== undefined })),
    ];
    const titles = this.sessionsUsing(
      model,
      new Set(shared.map(({ endpoint }) => serverAddress(endpoint.baseUrl).key)),
    );
    if (titles.length > 0) {
      return `使っている会話が開いています: ${titles.map((title) => `「${title}」`).join('、')}`;
    }
    const loaded = await Promise.all(
      shared.map(({ endpoint, isCertain }) => this.loadedReason(endpoint, isCertain, model)),
    );
    return loaded.find((reason) => reason !== undefined);
  }

  private sessionsUsing(model: ManagedModel, addresses: ReadonlySet<string>): string[] {
    return this.deps
      .sessions()
      .filter(({ baseUrl, isEndpointUnknown, modelId }) => {
        const isShared =
          baseUrl === undefined
            ? isEndpointUnknown === true
            : addresses.has(serverAddress(baseUrl).key);
        // どのモデルを使うか分からないローカルの会話は、このモデルを使うものとして扱う
        return (
          isShared && (modelId === undefined || modelNameKey(modelId) === modelNameKey(model.id))
        );
      })
      .map(({ title }) => title);
  }

  private async loadedReason(
    endpoint: LocalInferenceEndpoint,
    isCertain: boolean,
    model: ManagedModel,
  ): Promise<string | undefined> {
    const digests = new Set(model.version?.split(',') ?? []);
    const running = await this.runtimeFor(endpoint).listRunning();
    if (running.status !== 'ok') {
      // 保存先の分からない別の接続先は、応答も無ければ止まっているとみなす
      return isCertain
        ? `「${endpoint.label}」で読み込み済みのモデルを確かめられません。${running.message}`
        : undefined;
    }
    const isLoaded = running.data.some(
      ({ id, digest }) =>
        modelNameKey(id) === modelNameKey(model.id) ||
        (digest !== undefined && digests.has(bareDigest(digest))),
    );
    const isLoading = [...digests].some((digest) =>
      modelLoads.isLoading(endpoint.baseUrl, { id: model.id, digest }),
    );
    return isLoaded || isLoading
      ? `「${endpoint.label}」のメモリに読み込まれていて、使用中の可能性があります。解放されてからやり直してください。すぐに解放するには、ターミナルで ollama stop ${model.id} を実行します`
      : undefined;
  }
}

/** 保存先の分からない接続先の`storageKey`に付ける。 */
const UNKNOWN_STORAGE_PREFIX = 'address:';

function storageKeyOf(
  endpoint: Pick<LocalInferenceEndpoint, 'baseUrl'>,
  storage: string | undefined,
): string {
  return storage === undefined
    ? `${UNKNOWN_STORAGE_PREFIX}${serverAddress(endpoint.baseUrl).key}`
    : `path:${storage}`;
}

const isUnknownStorage = (storageKey: string): boolean =>
  storageKey.startsWith(UNKNOWN_STORAGE_PREFIX);

export function progressText({
  completedBytes,
  totalBytes,
}: Pick<PullRecord, 'completedBytes' | 'totalBytes'>): string {
  const percent =
    totalBytes === 0 ? 0 : Math.min(100, Math.floor((completedBytes / totalBytes) * 100));
  return `${percent}%、${formatByteSize(completedBytes)} / ${formatByteSize(totalBytes)}`;
}
