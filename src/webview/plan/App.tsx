import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { FromPlan, PlanView, ToPlan } from '../../shared/model';

export interface AppProps {
  post(message: FromPlan): void;
  /** 前に残した書きかけ。 */
  drafts?: Drafts;
  save(state: Saved): void;
}
/** 版ごとの、書きかけの指摘。前の版への指摘が、次の版へ送られないように分ける。 */
type Drafts = Record<number, string>;
/** タブを開き直したとき、同じ計画と書きかけへ戻るために残す。 */
export interface Saved {
  conversationId: string;
  version: number;
  drafts: Drafts;
}

const STATE = {
  waiting: '返事待ち',
  approved: '承認済み',
  revised: '差し戻し済み',
  superseded: '新しい版あり',
} as const;
const DELIVERY = {
  none: '',
  sending: '｜送信中',
  sent: '｜送信済み',
  unknown: '｜届いたか確かめられない。会話の画面で選ぶ',
} as const;

function useIsLight(): boolean {
  const read = (): boolean => document.body.matches('.vscode-light, .vscode-high-contrast-light');
  const [isLight, setIsLight] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setIsLight(read()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return isLight;
}

export function App({ post, save, drafts: first }: AppProps) {
  const [plan, setPlan] = useState<PlanView | undefined>(undefined);
  const [drafts, setDrafts] = useState<Drafts>(first ?? {});
  const [refused, setRefused] = useState<string | undefined>(undefined);
  const isLight = useIsLight();
  const lastSent = useRef({ version: 0, text: '' });

  useEffect(() => {
    const receive = (event: MessageEvent<ToPlan>): void => {
      if (event.data.type === 'refused') {
        setRefused(event.data.text);
        // 受け付けられなかった指摘を、書いた人の手元へ戻す
        const { version, text } = lastSent.current;
        setDrafts((all) => ({ ...all, [version]: all[version] || text }));
      } else setPlan(event.data.plan);
    };
    window.addEventListener('message', receive);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);
  useEffect(() => {
    setRefused(undefined);
  }, [plan?.version]);
  useEffect(() => {
    if (plan === undefined) return;
    save({ conversationId: plan.conversationId, version: plan.version, drafts });
  }, [plan?.version, drafts]);

  const html = useMemo(
    () => plan?.html.replace('data-theme="dark"', `data-theme="${isLight ? 'light' : 'dark'}"`),
    [plan?.html, isLight],
  );
  if (plan === undefined) return <p class="loading muted">読み込み中</p>;

  const latest = plan.versions.at(-1);
  const isWaiting = plan.state === 'waiting';
  const comment = drafts[plan.version] ?? '';
  const setComment = (text: string): void => setDrafts({ ...drafts, [plan.version]: text });
  const answer = (approve: boolean): void => {
    setRefused(undefined);
    post({
      type: 'answer',
      itemId: plan.itemId,
      answer: { kind: 'plan', approve, comment: comment.trim() },
    });
    lastSent.current = { version: plan.version, text: comment };
    setComment('');
  };

  return (
    <div class="plan">
      <header class="row">
        <label class="row">
          版
          <select
            value={plan.version}
            onChange={(e) => post({ type: 'show', version: Number(e.currentTarget.value) })}
          >
            {plan.versions.map((v) => (
              <option key={v} value={v}>
                第{v}版
              </option>
            ))}
          </select>
        </label>
        <span class={`state ${plan.state}`} role="status">
          {STATE[plan.state]}
          {DELIVERY[plan.delivery]}
        </span>
        {latest !== undefined && latest !== plan.version && (
          <button onClick={() => post({ type: 'show', version: latest })}>最新の版を見る</button>
        )}
        <button class="push" onClick={() => post({ type: 'openChat' })}>
          会話を開く
        </button>
      </header>
      {/* 本文は枠の中に閉じ込める。スクリプトも移動も許さないので、承認を押せるのは下のボタンだけ */}
      <iframe title="計画の本文" sandbox="" srcdoc={html} />
      <footer>
        {refused !== undefined && (
          <p class="refused" role="alert">
            {refused}
          </p>
        )}
        {isWaiting ? (
          <>
            <textarea
              aria-label="指摘"
              placeholder="直してほしい所。承認に添える言葉にも使える"
              value={comment}
              onInput={(e) => setComment(e.currentTarget.value)}
            />
            <div class="row">
              <button class="primary" onClick={() => answer(true)}>
                承認して進める
              </button>
              <button disabled={comment.trim() === ''} onClick={() => answer(false)}>
                差し戻す
              </button>
              <span class="small muted">送り先: {plan.place}</span>
            </div>
          </>
        ) : (
          <p class="small muted">{plan.place}</p>
        )}
      </footer>
    </div>
  );
}
