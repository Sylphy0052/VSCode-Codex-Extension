import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { REPORT_URL_ERROR, type Bridge, type ReplyResult } from './bridge';
import type { McSession } from './protocol';

/**
 * 会話のHTML報告の本文（ブラウザー版だけ。Issue #2519）。報告はAIが作る信頼できない入力なので、
 * `allow-scripts`だけのsandboxで出す。allow-same-originは付けず、報告は画面の保存領域や認証に
 * 触れない。URLは1回限りなので、開き直すたびに取り直す。
 */
export function ReportView(props: { session: McSession; bridge: Bridge }): JSX.Element | null {
  const { session, bridge } = props;
  const [opened, setOpened] = useState<{
    owner: string;
    /** 要求ごとの識別子。開き直した後に前の要求の応答で上書きしない */
    request: symbol;
    url?: string;
    error?: string;
  }>();
  const owner = JSON.stringify([session.windowId, session.provider, session.threadId]);
  // 別の会話へ切り替えたら閉じる。戻ったときに使用済みのURLで枠を作り直さない
  useEffect(() => {
    setOpened((current) =>
      current === undefined || current.owner === owner ? current : undefined,
    );
  }, [owner]);
  const fetchUrl = bridge.reportUrl;
  if (fetchUrl === undefined) {
    return null;
  }
  const shown = opened?.owner === owner ? opened : undefined;
  const toggle = (): void => {
    if (shown !== undefined) {
      setOpened(undefined);
      return;
    }
    const request = Symbol('report');
    setOpened({ owner, request });
    const settle = (result: ReplyResult): void => {
      setOpened((current) =>
        current?.request !== request
          ? current
          : result.ok && result.url !== undefined
            ? { owner, request, url: result.url }
            : { owner, request, error: result.error ?? REPORT_URL_ERROR },
      );
    };
    void fetchUrl(session).then(settle, () => settle({ ok: false }));
  };
  return (
    <div class="report-view">
      <button type="button" class="choice" aria-expanded={shown !== undefined} onClick={toggle}>
        {shown === undefined ? 'HTML報告を開く' : 'HTML報告を閉じる'}
      </button>
      {shown === undefined ? null : shown.url !== undefined ? (
        <iframe
          class="report-frame"
          title="HTML報告"
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          src={shown.url}
        />
      ) : (
        <p class="notice">{shown.error ?? '読み込み中…'}</p>
      )}
    </div>
  );
}
