import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { FromViewer, ToViewer, ViewerFile } from '../../shared/model';
import { frameHtml, parseFromFrame, parsePosition } from './frame';
import type { Position } from './guard';

/** タブを開き直したとき、同じ所へ戻るために残す。 */
export interface Saved {
  path: string;
  target?: string;
  /** 送り先を利用者が選んだか。選んでいなければ、資料を作った会話に合わせる。 */
  isChosen: boolean;
  position?: Position;
  draft: string;
}
const LINK_WAIT_MS = 600;

export interface AppProps {
  saved: Partial<Saved>;
  post(message: FromViewer): void;
  save(state: Saved): void;
}

export function App({ saved, post, save }: AppProps) {
  const [file, setFile] = useState<ViewerFile | undefined>(undefined);
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<{ text: string; isError: boolean } | undefined>(undefined);
  const [draft, setDraft] = useState(saved.draft ?? '');
  const [target, setTarget] = useState<string | undefined>(
    saved.isChosen === true ? saved.target : undefined,
  );
  const [selected, setSelected] = useState({ text: '', heading: '' });
  // 同じリンクを押し直しても待ち直すよう、毎回新しい値にする
  const [link, setLink] = useState<{ href: string } | undefined>(undefined);
  const [isLinkFresh, setIsLinkFresh] = useState(false);
  const isChosen = useRef(saved.isChosen === true);
  const [blocked, setBlocked] = useState<string[]>([]);
  const frame = useRef<HTMLIFrameElement>(null);
  const position = useRef(parsePosition(saved.position));
  const path = useRef<string | undefined>(undefined);
  const keep = useRef(() => undefined as void);

  keep.current = (): void => {
    if (path.current === undefined) return;
    save({
      path: path.current,
      draft,
      isChosen: isChosen.current,
      ...(target === undefined ? {} : { target }),
      ...(position.current === undefined ? {} : { position: position.current }),
    });
  };
  useEffect(() => keep.current(), [file, failed, draft, target]);

  useEffect(() => {
    const fromHost = (message: ToViewer): void => {
      switch (message.type) {
        case 'file':
          setFailed(undefined);
          setFile((before) => {
            if (before !== undefined && before.html !== message.file.html) {
              const at = new Date().toLocaleTimeString('ja-JP');
              setNote({ text: `書き直しを反映した（${at}）`, isError: false });
              setBlocked([]);
              setSelected({ text: '', heading: '' });
            }
            return message.file;
          });
          path.current = message.file.path;
          if (!isChosen.current) setTarget(message.file.target);
          break;
        case 'failed':
          path.current = message.path;
          setFailed(message.text);
          break;
        case 'sent':
          setDraft('');
          setNote({
            text: message.isQueued === true ? '会話の待ち行列に入れた' : '会話へ送った',
            isError: false,
          });
          break;
        case 'refused':
          setNote({ text: message.text, isError: true });
          break;
      }
    };
    const fromFrame = (value: unknown): void => {
      const message = parseFromFrame(value);
      if (message === undefined) return;
      if (message.viewer === 'position') {
        position.current = message.position;
        keep.current();
      } else if (message.viewer === 'select') setSelected(message);
      else if (message.viewer === 'blocked') {
        setBlocked((all) => (all.includes(message.what) ? all : [...all, message.what]));
      } else {
        // 文書のスクリプトも送れるので、行き先を見せ、この画面のボタンを押したときだけ開く
        setLink({ href: message.href });
        setIsLinkFresh(true);
      }
    };
    const receive = (event: MessageEvent<unknown>): void => {
      if (frame.current !== null && event.source === frame.current.contentWindow) {
        fromFrame(event.data);
      } else if (event.origin === window.origin) {
        // 枠の中の子の枠からも、直に届きうる。本体の知らせは、この画面と同じ出どころから来る
        fromHost(event.data as ToViewer);
      }
    };
    window.addEventListener('message', receive);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);

  // 押す直前に行き先を差し替えられても、そのまま押せてしまわないようにする
  useEffect(() => {
    const timer = setTimeout(() => setIsLinkFresh(false), LINK_WAIT_MS);
    return () => clearTimeout(timer);
  }, [link]);

  // 中身が替わったときだけ作り直す。その時点の位置を渡し、同じ所を開く
  const srcdoc = useMemo(
    () => (file === undefined ? undefined : frameHtml(file.html, position.current)),
    [file?.html],
  );
  if (file === undefined) {
    return <p class="loading muted">{failed ?? '読み込み中'}</p>;
  }

  const quote = (): void => {
    const lines = selected.text.split('\n').map((line) => `> ${line}`);
    const place = selected.heading === '' ? '' : `（「${selected.heading}」の中）\n`;
    setDraft(`${draft === '' ? '' : `${draft.trimEnd()}\n\n`}${place}${lines.join('\n')}\n\n`);
  };
  const send = (approve: boolean): void => {
    if (target === undefined) return;
    setNote(undefined);
    post({ type: 'send', conversationId: target, approve, comment: draft });
  };
  const choices = file.targets;
  const isKnown = choices.some((t) => t.id === target);

  return (
    <div class="viewer">
      <div class="body">
        <iframe
          key={srcdoc}
          ref={frame}
          title={`資料: ${file.path}`}
          sandbox="allow-scripts"
          srcdoc={srcdoc}
        />
      </div>
      <footer>
        {link !== undefined && (
          <p class="row outside" role="status">
            <span>
              リンク先: <span class="mono">{link.href}</span>
            </span>
            <button
              disabled={isLinkFresh}
              onClick={() => {
                post({ type: 'openLink', href: link.href });
                setLink(undefined);
              }}
            >
              {/^https?:/i.test(link.href) ? 'ブラウザーで開く' : '開く'}
            </button>
            <button onClick={() => setLink(undefined)}>閉じる</button>
          </p>
        )}
        {failed !== undefined && (
          <p class="refused" role="alert">
            {failed}。前に読んだ中身を出している
          </p>
        )}
        {blocked.length > 0 && (
          <p class="small muted">
            この資料が外から読もうとした物は、読み込んでいない: {blocked.slice(0, 3).join('、')}
            {blocked.length > 3 && ` ほか${blocked.length - 3}件`}
          </p>
        )}
        <textarea
          aria-label="資料への返事"
          placeholder="直してほしい所。本文を選んで引用もできる"
          value={draft}
          onInput={(e) => setDraft(e.currentTarget.value)}
        />
        <div class="row">
          <button disabled={selected.text === ''} onClick={quote}>
            選んだ文を引用
          </button>
          <label class="row small target">
            送り先
            <select
              value={isKnown ? target : ''}
              onChange={(e) => {
                isChosen.current = e.currentTarget.value !== '';
                setTarget(e.currentTarget.value || undefined);
              }}
            >
              <option value="">会話を選ぶ</option>
              {choices.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}（{t.place}）
                </option>
              ))}
            </select>
          </label>
          <span class={`small ${note?.isError === true ? 'refused' : 'muted'}`} role="status">
            {note?.text}
          </span>
          <button
            class="push"
            disabled={!isKnown || draft.trim() === ''}
            onClick={() => send(false)}
          >
            指摘を送る
          </button>
          <button
            class="primary"
            disabled={!isKnown}
            title="この資料の内容で進めるよう、会話へ送る"
            onClick={() => send(true)}
          >
            承認して進める
          </button>
        </div>
      </footer>
    </div>
  );
}
