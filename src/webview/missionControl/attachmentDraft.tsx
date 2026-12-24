import type { JSX } from 'preact';
import { useRef, useState } from 'preact/hooks';
import {
  attachmentLimits,
  measureAttachments,
  retryAttachments,
  type AttachmentProvider,
  type PendingSend,
  type RetryPlan,
} from '../../provider/attachmentRetry';
import { formatSize } from '../../provider/attachments';
import { AttachmentRetryPanel } from './attachmentRetryPanel';
import type { Bridge } from './bridge';
import type { McAttachment } from './protocol';

/**
 * 指示欄の添付と、上限を超えたときの送り直し（Issue #2402）。Claude Code・Codexの指示欄と、
 * Antigravityの指示欄（Issue #2717）で同じものを使う。添付の並びは使う側が持つ。
 */

/** 指示欄の添付。`id`は画面を開いている間に重ならず、外す・残すの指定に使う。 */
export interface DraftAttachment extends McAttachment {
  id: string;
}

let lastAttachmentId = 0;

/** 選んだ・貼り付けた画像にidを付ける。会話を移って部品が作り直されても重ならない。 */
export const withAttachmentIds = (list: readonly McAttachment[]): DraftAttachment[] =>
  list.map((attachment) => {
    lastAttachmentId += 1;
    return { ...attachment, id: `att-${String(lastAttachmentId)}` };
  });

/** 送る形にする。idと元ファイルの控えは画面の中だけで使う。 */
export const toSendable = (list: readonly McAttachment[]): McAttachment[] =>
  list.map(({ name, dataUrl }) => ({ name, dataUrl }));

/** 指示欄の版。本文か添付の並びが変われば変わる（送り直しの計画が古くなったかを見る）。 */
const draftRevision = (text: string, list: readonly DraftAttachment[]): string =>
  `${text}\u0000${list.map((a) => a.id).join(',')}`;

/** 貼り付けられた画像をデータURLにする。 */
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error('読み込めませんでした'));
    };
    reader.readAsDataURL(file);
  });
}

export interface AttachmentDraftOptions {
  provider: AttachmentProvider;
  bridge: Pick<Bridge, 'checkAttachmentFiles'>;
  text: string;
  attachments: readonly DraftAttachment[];
  setAttachments: (
    update: (list: readonly DraftAttachment[]) => readonly DraftAttachment[],
  ) => void;
  /** 送信などの処理中か。その間は送り直しを始めない。 */
  isBusy: boolean;
  /** 画像を受け取れない会話で、貼り付けを断る理由。 */
  refusal?: string | undefined;
  onError: (message: string) => void;
  /** 読み取り中の貼り付けの数の置き場所。部品が作り直されても数え続けるときに渡す。 */
  pasteReads?: { current: number } | undefined;
  /**
   * 残す添付と元の本文を送る。断られたら画面に出す理由を返す。送れたら`undefined`を返し、
   * 本文の片付けは使う側が行う（添付はここで外す）。
   */
  resend: (text: string, keep: readonly DraftAttachment[]) => Promise<string | undefined>;
  /** 送り直しの始まりと終わり。部品が作り直されても処理中と分かるようにするときに渡す。 */
  onRetrying?: ((isRetrying: boolean) => void) | undefined;
  /** 送り直せなかった理由。部品が消えていると`retry`の欄には出せないので、別の出し方に使う。 */
  onRetryFailed?: ((reason: string) => void) | undefined;
}

export interface AttachmentDraft {
  attachments: readonly DraftAttachment[];
  /** 送信か送り直しの処理中か。 */
  isBusy: boolean;
  /** 上限を超えているので、このままでは送れないか。 */
  isOverLimit: boolean;
  limits: ReturnType<typeof attachmentLimits>;
  measured: ReturnType<typeof measureAttachments>;
  remove: (id: string) => void;
  /** 上限を超えた指示を送らずに控え、外す添付を選ばせる。 */
  hold: () => void;
  closeRetry: () => void;
  onPaste: (e: ClipboardEvent) => void;
  /** 貼り付けた画像を読み取っている途中か。描画を待たずに分かるよう、呼んだ時点の値を返す。 */
  isReadingPaste: () => boolean;
  retry:
    | {
        pending: PendingSend;
        plan: RetryPlan;
        keepIds: ReadonlySet<string>;
        needsReselect: ReadonlySet<string>;
        error: string | undefined;
        toggle: (id: string, keep: boolean) => void;
        run: () => void;
      }
    | undefined;
}

const NO_IDS: ReadonlySet<string> = new Set();

export function useAttachmentDraft(options: AttachmentDraftOptions): AttachmentDraft {
  const { bridge, text, attachments, setAttachments } = options;
  /** 容量超過で送らなかった指示（Issue #2402）。送り直すか、やめるまで持つ。 */
  const [pending, setPending] = useState<PendingSend | undefined>(undefined);
  const [keepIds, setKeepIds] = useState(NO_IDS);
  const [needsReselect, setNeedsReselect] = useState(NO_IDS);
  const [error, setError] = useState<string | undefined>(undefined);
  const [isRetrying, setIsRetrying] = useState(false);
  const sendSeq = useRef(0);
  /** 送り直しの最中か。再描画を待たずに二重押下を止める（Issue #2402）。 */
  const retrying = useRef(false);
  const ownPasteReads = useRef(0);
  const pasteReads = options.pasteReads ?? ownPasteReads;
  const limits = attachmentLimits(options.provider);
  const measured = measureAttachments(attachments, limits);
  const revision = draftRevision(text, attachments);
  /** 待ちの後で、その間に指示欄が変わったかを見るための最新の版。 */
  const revisionRef = useRef(revision);
  revisionRef.current = revision;

  const failRetry = (reason: string): void => {
    setError(reason);
    options.onRetryFailed?.(reason);
  };

  const closeRetry = (): void => {
    setPending(undefined);
    setKeepIds(NO_IDS);
    setNeedsReselect(NO_IDS);
    setError(undefined);
  };

  const hold = (): void => {
    sendSeq.current += 1;
    setPending({
      sendId: `send-${String(sendSeq.current)}`,
      text,
      items: attachments.map(({ id, name, dataUrl }) => ({ id, name, dataUrl })),
      revision,
    });
    setKeepIds(new Set(measured.sizes.filter((size) => !size.overLimit).map((size) => size.id)));
    setNeedsReselect(NO_IDS);
    setError(undefined);
  };

  /**
   * ファイルから選んだ残す添付の元ファイルを確かめる。送ってよければ`undefined`、だめなら
   * 画面に出す理由を返す（変わったものは`needsReselect`へ印を付ける）。
   */
  const verifyFiles = async (keep: readonly DraftAttachment[]): Promise<string | undefined> => {
    const files = keep.flatMap(({ id, file }) => (file === undefined ? [] : [{ id, file }]));
    if (files.length === 0) {
      return undefined;
    }
    const checked = await bridge.checkAttachmentFiles(files.map((f) => f.file));
    if (!checked.ok) {
      return `${checked.error ?? '添付の元ファイルを確かめられませんでした'}（送っていません）`;
    }
    const changed = new Set(checked.changedFiles ?? []);
    const bad = files.filter((f) => changed.has(f.file.path)).map((f) => f.id);
    if (bad.length === 0) {
      return undefined;
    }
    setNeedsReselect(new Set(bad));
    return '元のファイルが変わった（または確かめられなかった）添付があります。外すか、添付し直してください（送っていません）';
  };

  /** 照合・版の確認を通ったときだけ、残す添付と元の本文を送る。 */
  const sendKept = async (held: PendingSend, keep: readonly DraftAttachment[]): Promise<void> => {
    const rejected = await verifyFiles(keep);
    if (rejected !== undefined) {
      failRetry(rejected);
      return;
    }
    // 確かめている間に指示欄が変わっていたら、古い計画では送らない
    if (revisionRef.current !== held.revision) {
      failRetry('送り直す前に指示欄が変わりました。もう一度送信してください（送っていません）');
      return;
    }
    const failure = await options.resend(held.text, keep);
    if (failure !== undefined) {
      failRetry(failure);
      return;
    }
    // 受け付けられたら、控えた送信と、外したものを含めた元の添付を指示欄から解放する
    const sentIds = new Set(held.items.map((item) => item.id));
    setAttachments((list) => list.filter((a) => !sentIds.has(a.id)));
    closeRetry();
  };

  /**
   * 残す添付を選んだ指示を送り直す（Issue #2402）。元の本文と、残す添付を元の並びのまま送る。
   * ファイルから選んだ画像は、送る直前に元ファイルが変わっていないかを確かめ、変わっていれば
   * 再選択を求めて何も送らない。貼り付けた画像は元ファイルが無いので照合しない。
   */
  const run = async (held: PendingSend): Promise<void> => {
    if (options.isBusy || retrying.current) {
      return;
    }
    const plan = retryAttachments(held, keepIds, revision, limits);
    if (!plan.accepted) {
      return;
    }
    // 計画が古くなければ、控えた添付はすべて今の指示欄にある
    const kept = new Set(plan.keep.map((item) => item.id));
    retrying.current = true;
    setIsRetrying(true);
    options.onRetrying?.(true);
    setError(undefined);
    try {
      await sendKept(
        held,
        attachments.filter((a) => kept.has(a.id)),
      );
    } catch (e: unknown) {
      failRetry(`送り直せませんでした: ${String(e)}`);
    } finally {
      retrying.current = false;
      setIsRetrying(false);
      options.onRetrying?.(false);
    }
  };

  const onPaste = (e: ClipboardEvent): void => {
    const items = [...(e.clipboardData?.items ?? [])];
    // 文字も載っている貼り付け（ブラウザからのコピーなど）は文字として通す
    if (items.some((item) => item.kind === 'string' && item.type === 'text/plain')) {
      return;
    }
    const files = items
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length === 0) {
      return;
    }
    e.preventDefault();
    if (options.refusal !== undefined) {
      options.onError(options.refusal);
      return;
    }
    pasteReads.current += 1;
    void Promise.all(
      files.map(async (file, i) => ({
        name: file.name !== '' ? file.name : `貼り付け${String(attachments.length + i + 1)}.png`,
        dataUrl: await readAsDataUrl(file),
      })),
    )
      .then(
        (added) => {
          const images = withAttachmentIds(added.filter((a) => a.dataUrl.startsWith('data:')));
          setAttachments((list) => [...list, ...images]);
        },
        (err: unknown) => {
          options.onError(`画像を読み込めませんでした: ${String(err)}`);
        },
      )
      .finally(() => {
        pasteReads.current -= 1;
      });
  };

  return {
    attachments,
    isBusy: options.isBusy || isRetrying,
    isOverLimit: measured.reasons.length > 0,
    limits,
    measured,
    remove: (id) => setAttachments((list) => list.filter((a) => a.id !== id)),
    hold,
    closeRetry,
    onPaste,
    isReadingPaste: () => pasteReads.current > 0,
    retry:
      pending === undefined
        ? undefined
        : {
            pending,
            plan: retryAttachments(pending, keepIds, revision, limits),
            keepIds,
            needsReselect,
            error,
            toggle: (id, keep) =>
              setKeepIds(
                (current) =>
                  new Set(keep ? [...current, id] : [...current].filter((k) => k !== id)),
              ),
            run: () => void run(pending),
          },
  };
}

/** 添付の一覧と大きさの合計、上限を超えたときの送り直しの画面。 */
export function AttachmentDraftView(props: { draft: AttachmentDraft }): JSX.Element {
  const { draft } = props;
  const { attachments, measured, limits, retry } = draft;
  return (
    <>
      {attachments.length === 0 ? null : (
        <div class="composer-attachments" aria-label="添付する画像">
          {attachments.map((a, i) => {
            const size = measured.sizes[i];
            const over = size?.overLimit === true;
            return (
              <span
                key={a.id}
                class={over ? 'composer-attachment over' : 'composer-attachment'}
                data-attachment={a.id}
              >
                <img src={a.dataUrl} alt="" />
                {a.name}
                {size === undefined ? null : (
                  <span class="muted">
                    {size.estimated ? '約' : ''}
                    {formatSize(size.bytes)}
                  </span>
                )}
                {over ? <span class="error">上限超過</span> : null}
                <button
                  type="button"
                  class="btn"
                  disabled={draft.isBusy}
                  aria-label={`${a.name}を外す`}
                  onClick={() => draft.remove(a.id)}
                >
                  外す
                </button>
              </span>
            );
          })}
          <span
            class={
              draft.isOverLimit
                ? 'composer-attachment-total error'
                : 'composer-attachment-total muted'
            }
            data-testid="composer-attachment-total"
          >
            合計 {formatSize(measured.totalBytes)} / {formatSize(limits.totalBytes)}・
            {String(attachments.length)} / {String(limits.count)}枚
          </span>
        </div>
      )}
      {retry === undefined ? null : (
        <AttachmentRetryPanel
          pending={retry.pending}
          plan={retry.plan}
          keepIds={retry.keepIds}
          needsReselect={retry.needsReselect}
          busy={draft.isBusy}
          error={retry.error}
          onToggle={retry.toggle}
          onRetry={retry.run}
          onCancel={draft.closeRetry}
        />
      )}
    </>
  );
}
