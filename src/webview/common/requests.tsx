import type { ComponentChild, ComponentChildren } from 'preact';
import type { Answer, ItemOf } from '../../shared/model';
import './requests.css';

/** 質問への書きかけの答え。タブを隠すと画面ごと消えるので、Appが残す。 */
export interface AnswerDraft {
  picked: Record<string, string[]>;
  written: Record<string, string>;
}
export const EMPTY_DRAFT: AnswerDraft = { picked: {}, written: {} };

const PERMISSION_RESULT = {
  allowed: '許可した',
  denied: '許可しなかった。この操作は実行していない',
  expired: '返事の前に作業が終わった。この操作は実行していない',
} as const;

/** 理由の種類の言い方。ここに無い種類は、届いた名前のまま出す。 */
const REASON_TYPES = new Map([
  ['safetyCheck', '安全確認'],
  ['workingDir', '作業場所の外'],
  ['rule', '許可のルール'],
  ['hook', 'フック'],
  ['mode', '権限のモード'],
  ['classifier', '自動の判定'],
  ['subcommandResults', '組み合わせたコマンド'],
  ['other', ''],
]);

function Reason({ item }: { item: ItemOf<'permission'> }) {
  const type = item.reasonType ?? '';
  const label = item.isWaived === true ? 'ふだんなら聞く理由' : '確認の理由';
  const parts = [REASON_TYPES.get(type) ?? type, item.reason ?? ''].filter((part) => part !== '');
  return parts.length === 0 ? null : (
    <p class="reason">
      {label}: {parts.join('。')}
    </p>
  );
}

interface BodyProps<K extends 'permission' | 'question'> {
  item: ItemOf<K>;
  /** 送っている間は、押せなくする。 */
  isBusy?: boolean;
  onAnswer(answer: Answer): void;
}
interface PermissionMaterialProps {
  item: ItemOf<'permission'>;
  /** コマンドの出し方を変えるときに渡す。 */
  command?: ComponentChildren;
  /** 変えるファイルの、変更前と後を見る。indexは、item.filesの番号。 */
  onDiff(index: number): void;
}

/** 求められた操作の中身と、許可する前の注意。 */
export function PermissionMaterial({ item, command, onDiff }: PermissionMaterialProps) {
  return (
    <>
      {item.agent !== undefined && (
        <p class="small">下位のエージェント（{item.agent}）からの要求</p>
      )}
      <Reason item={item} />
      {command ?? <pre>{item.detail}</pre>}
      {item.files !== undefined && (
        <div class="edits">
          {item.files.map(({ name, problem }, index) => (
            <p key={index} class="small">
              {problem === undefined ? (
                <button onClick={() => onDiff(index)}>変更前と後を見る: {name}</button>
              ) : (
                <span class="muted">
                  {name}の差分は出せない: {problem}
                </span>
              )}
            </p>
          ))}
        </div>
      )}
      {item.state === 'waiting' && item.isPlanning === true && (
        <p class="early">まだ計画を承認していない。許可すると、承認の前に動きます。</p>
      )}
      {item.state === 'waiting' && item.isSpeaking === true && (
        <p class="small muted">
          「この会話の間は許可する」を選ぶと、この会話のAIは、開いているどの会話へも聞かずに送れる。会話を閉じると戻る。
        </p>
      )}
    </>
  );
}

/** 許可するかのボタン。allは並べる順の全部、grantsはそのうち操作を許す物、denyは断る物。 */
export function permissionChoices({ item, isBusy = false, onAnswer }: BodyProps<'permission'>): {
  all: ComponentChild[];
  grants: ComponentChild[];
  deny: ComponentChild;
} {
  const isPlanning = item.isPlanning === true;
  const button = (allow: boolean, label: string) => (
    <button
      key={label}
      class={allow === isPlanning ? undefined : 'primary'}
      disabled={isBusy}
      onClick={() => onAnswer({ kind: 'permission', allow })}
    >
      {label}
    </button>
  );
  const allow = button(true, '許可する');
  const deny = button(false, '許可しない');
  if (isPlanning) return { all: [deny, allow], grants: [allow], deny };
  const always = (
    <button
      key="always"
      disabled={isBusy}
      onClick={() => onAnswer({ kind: 'permission', allow: true, isForAll: true })}
    >
      この会話の間は許可する
    </button>
  );
  const grants = [allow, ...(item.isSpeaking === true ? [always] : [])];
  return { all: [...grants, deny], grants, deny };
}

/** 求められた操作と、許可するかのボタン。 */
export function PermissionBody(
  props: BodyProps<'permission'> & Pick<PermissionMaterialProps, 'onDiff'>,
) {
  const { item, onDiff } = props;
  return (
    <>
      <PermissionMaterial {...{ item, onDiff }} />
      {item.state === 'waiting' ? (
        <div class="row">{permissionChoices(props).all}</div>
      ) : (
        <p class="result">
          {item.isWaived !== true
            ? PERMISSION_RESULT[item.state]
            : item.waivedTo === undefined
              ? 'Autoモードなので、聞かずに通した'
              : `許してある公開なので、行き先と中身を確かめて通した（${item.waivedTo}）`}
        </p>
      )}
    </>
  );
}

interface QuestionProps extends BodyProps<'question'> {
  draft: AnswerDraft;
  onDraft(draft: AnswerDraft): void;
}

/** 1問への答え。選んだ物と、自分で書いた物。 */
export function answerTo({ picked, written }: AnswerDraft, id: string): string[] {
  const text = written[id]?.trim() ?? '';
  return [...(picked[id] ?? []), ...(text === '' ? [] : [text])];
}

/** 質問と選択肢。 */
export function QuestionFields({
  item,
  isBusy = false,
  draft,
  onDraft,
}: Omit<QuestionProps, 'onAnswer'>) {
  const { picked, written } = draft;
  const isWaiting = item.state === 'waiting';
  const toggle = (id: string, label: string, isMultiple: boolean): void => {
    const now = picked[id] ?? [];
    const next = now.includes(label)
      ? now.filter((l) => l !== label)
      : isMultiple
        ? [...now, label]
        : [label];
    onDraft({
      picked: { ...picked, [id]: next },
      written: isMultiple ? written : { ...written, [id]: '' },
    });
  };
  const write = (id: string, text: string, isMultiple: boolean): void =>
    onDraft({
      // 1つだけ選ぶ質問では、自分で書いた答えと選んだ答えのどちらか1つにする
      picked: isMultiple || text === '' ? picked : { ...picked, [id]: [] },
      written: { ...written, [id]: text },
    });
  return (
    <>
      {item.questions.map((q) => (
        <fieldset key={q.id} disabled={!isWaiting || isBusy}>
          <legend>{q.text}</legend>
          {q.options.map((option) => {
            const isOn = (isWaiting ? picked[q.id] : item.answers?.[q.id])?.includes(option.label);
            return (
              <button
                key={option.label}
                class="option"
                aria-pressed={isOn === true}
                onClick={() => toggle(q.id, option.label, q.multiple)}
              >
                <b>{option.label}</b>
                {option.description !== undefined && (
                  <span class="muted">{option.description}</span>
                )}
              </button>
            );
          })}
          {isWaiting && (
            <textarea
              aria-label="ほかの答え"
              placeholder="ほかの答えを書く"
              value={written[q.id] ?? ''}
              onInput={(e) => write(q.id, e.currentTarget.value, q.multiple)}
            />
          )}
        </fieldset>
      ))}
    </>
  );
}

/** 全部の問に答えるまで押せない。 */
export function AnswerButton({
  item,
  isBusy = false,
  draft,
  onAnswer,
}: Omit<QuestionProps, 'onDraft'>) {
  const submit = (): void => {
    const answers = Object.fromEntries(item.questions.map((q) => [q.id, answerTo(draft, q.id)]));
    onAnswer({ kind: 'question', answers });
  };
  return (
    <button
      class="primary"
      disabled={isBusy || item.questions.some((q) => answerTo(draft, q.id).length === 0)}
      onClick={submit}
    >
      答える
    </button>
  );
}

/** 質問と選択肢と、答えるボタン。 */
export function QuestionBody(props: QuestionProps) {
  const { item } = props;
  return (
    <>
      <QuestionFields {...props} />
      {item.state === 'waiting' ? (
        <AnswerButton {...props} />
      ) : (
        <p class="result">
          {item.state === 'expired'
            ? '返事の前に作業が終わった'
            : `答えた: ${Object.values(item.answers ?? {})
                .flat()
                .join('、')}`}
        </p>
      )}
    </>
  );
}
