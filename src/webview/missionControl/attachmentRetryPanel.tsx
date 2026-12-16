import type { JSX } from 'preact';
import type { PendingSend, RetryPlan } from '../../provider/attachmentRetry';
import { formatSize } from '../../provider/attachments';

/** プレビューに出す本文の長さ。全文は指示欄に残っている。 */
const PREVIEW_CHARS = 200;

/**
 * 容量超過で送れなかった指示の送り直し（Issue #2402）。
 *
 * 添付ごとの大きさと上限を超えたものを示し、残す添付を選ばせる。選ぶたびに計画を作り直し、
 * 本文の冒頭と残す添付の順序をプレビューしてから送り直す。
 */
export function AttachmentRetryPanel(props: {
  pending: PendingSend;
  plan: RetryPlan;
  keepIds: ReadonlySet<string>;
  /** 再選択が要る添付（元ファイルが変わった・消えた）のid。 */
  needsReselect: ReadonlySet<string>;
  busy: boolean;
  error: string | undefined;
  onToggle: (id: string, keep: boolean) => void;
  onRetry: () => void;
  onCancel: () => void;
}): JSX.Element {
  const { pending, plan, keepIds } = props;
  const sizeOf = new Map(plan.sizes.map((s) => [s.id, s]));
  // 変わったファイルを外せば送れる。残したままなら送らない
  const blocked = [...props.needsReselect].some((id) => keepIds.has(id));
  const preview =
    pending.text.length > PREVIEW_CHARS ? `${pending.text.slice(0, PREVIEW_CHARS)}…` : pending.text;
  return (
    <section class="attachment-retry" aria-label="容量超過の添付を外して送り直す">
      <h4>添付が上限を超えたため、送っていません</h4>
      <p class="muted">
        外す添付を選んでから送り直してください。元のファイルは消しません。
        ファイルから選んだ画像は送る直前に変わっていないかを確かめます（貼り付けた画像は確かめません）。
      </p>
      <ul class="attachment-retry-items">
        {pending.items.map((item) => {
          const size = sizeOf.get(item.id);
          const kept = keepIds.has(item.id);
          const reselect = props.needsReselect.has(item.id);
          return (
            <li key={item.id} data-item={item.id}>
              <label class="check">
                <input
                  type="checkbox"
                  checked={kept}
                  disabled={props.busy}
                  onChange={(e) =>
                    props.onToggle(item.id, (e.currentTarget as HTMLInputElement).checked)
                  }
                />
                {item.name}
                {size === undefined
                  ? ''
                  : ` — ${size.estimated ? '約' : ''}${formatSize(size.bytes)}`}
                {size?.overLimit === true ? '（1枚の上限を超えています）' : ''}
                {reselect ? '（元のファイルが変わりました。外すか、添付し直してください）' : ''}
              </label>
            </li>
          );
        })}
      </ul>
      <p data-testid="attachment-retry-total">
        残す添付の合計: {String(plan.keep.length)}枚・{formatSize(plan.totalBytes)}
      </p>
      {plan.reasons.length === 0 ? null : (
        <ul class="error" role="alert">
          {plan.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
      <div class="attachment-retry-preview" data-testid="attachment-retry-preview">
        <div>送る本文:</div>
        <pre>{preview === '' ? '（本文なし）' : preview}</pre>
        <div>送る添付（この順で送ります）:</div>
        {plan.keep.length === 0 ? (
          <div>（なし）</div>
        ) : (
          <ol>
            {plan.keep.map((item) => (
              <li key={item.id}>{item.name}</li>
            ))}
          </ol>
        )}
      </div>
      {props.error === undefined ? null : (
        <p class="error" role="alert">
          {props.error}
        </p>
      )}
      <div class="actions">
        <button
          type="button"
          class="btn primary"
          disabled={props.busy || !plan.accepted || blocked}
          onClick={props.onRetry}
        >
          {props.busy ? '送信中…' : `選んだ${String(plan.keep.length)}件の添付で送り直す`}
        </button>
        <button type="button" class="btn" disabled={props.busy} onClick={props.onCancel}>
          やめる
        </button>
      </div>
    </section>
  );
}
