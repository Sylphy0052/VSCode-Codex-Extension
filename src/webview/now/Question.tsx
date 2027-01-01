import { useRef } from 'preact/hooks';
import type { Answer, ItemOf, NowCard } from '../../shared/model';
import { AnswerButton, answerTo, QuestionFields, type AnswerDraft } from '../common/requests';
import { Band } from './Band';
import { Before } from './Before';

export interface QuestionProps {
  card: NowCard;
  item: ItemOf<'question'>;
  isBusy: boolean;
  draft: AnswerDraft;
  onDraft(draft: AnswerDraft): void;
  onAnswer(answer: Answer): void;
}

/** 質問と選択肢と、選んだ答えか残っている問を出す帯。 */
export function Question({ card, ...rest }: QuestionProps) {
  const { item, draft } = rest;
  const { questions } = item;
  const material = useRef<HTMLElement>(null);
  const left = questions.flatMap(({ id }, at) => (answerTo(draft, id).length === 0 ? [at] : []));
  const goTo = (at: number): void => {
    const field = material.current?.querySelectorAll('fieldset')[at];
    field?.querySelector<HTMLElement>('button, textarea')?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: 'start' });
  };
  const chosen = questions.flatMap(({ id }) => answerTo(draft, id)).join('、');
  return (
    <>
      <section class={questions.length > 1 ? 'material many' : 'material'} ref={material}>
        <Before text={card.before} />
        <QuestionFields {...rest} />
      </section>
      <Band card={card}>
        <AnswerButton {...rest} />
        {left.length === 0 ? (
          <span class="small muted chosen" title={chosen}>
            選んだ答え: {chosen}
          </span>
        ) : questions.length === 1 ? (
          <span class="small muted">まだ選んでいない</span>
        ) : (
          <span class="row small muted">
            残り:
            {left.map((at) => (
              <button key={at} onClick={() => goTo(at)}>
                {at + 1}問目
              </button>
            ))}
          </span>
        )}
      </Band>
    </>
  );
}
