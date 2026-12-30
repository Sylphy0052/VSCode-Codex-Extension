import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { dropImage, MAX_IMAGE, TOO_LARGE } from '../../shared/images';
import type { CommandOption, FromChat } from '../../shared/model';
import { insertAt, mentionOf, triggerAt, type Trigger } from '../../shared/typing';
import { Images } from './Images';
import type { CatalogState, FilesState, ImageState } from './state';

export interface ComposeProps {
  box: RefObject<HTMLTextAreaElement | null>;
  /** 文に何かを入れた後の、カーソルの場所。 */
  nextCaret: RefObject<number | undefined>;
  draft: string;
  /** 計画への指摘を書く欄か。コマンドは動かせない。 */
  isComment: boolean;
  catalog: CatalogState | undefined;
  files: FilesState | undefined;
  images: Readonly<Record<string, ImageState>>;
  onDraft(text: string): void;
  onSend(): void;
  /** 貼り付けた画像を読み始めた。 */
  onReading(): void;
  /** 貼り付けた画像を読めなかった。 */
  onUnread(problem: string): void;
  onProblem(problem: string): void;
  post(message: FromChat): void;
}

interface Option {
  /** 文に入れる物。 */
  part: string;
  name: string;
  note?: string | undefined;
}

const MAX_OPTIONS = 50;

/** 入力欄。`@`でファイル、`/`でコマンドの候補を出し、画像の貼り付けを受け取る。 */
export function Compose(props: ComposeProps) {
  const { box, nextCaret, draft, isComment, catalog, files, images, onDraft, onSend, post } = props;
  const [caret, setCaret] = useState(draft.length);
  const [at, setAt] = useState(0);
  /** 利用者が閉じた候補の場所。 */
  const [closed, setClosed] = useState<string | undefined>(undefined);

  /** 候補が届く前に、Enterを押したか。 */
  const [isHurried, setIsHurried] = useState(false);

  const found = triggerAt(draft, caret);
  const trigger = isComment && found?.kind === 'command' ? undefined : found;
  const place = trigger === undefined ? undefined : `${trigger.kind}:${trigger.from}`;
  const { options, status: told } =
    trigger === undefined || place === closed ? NOTHING : optionsFor(trigger, catalog, files);
  const query = trigger?.kind === 'file' ? trigger.query : undefined;
  /** 書いた分の候補が、まだ届いていないか。出ているのは、前に書いた分の候補。 */
  const isStale = query !== undefined && place !== closed && files?.query !== query;
  const status = isStale && isHurried ? '候補を探している。Escで閉じると、このまま送れる' : told;
  const chosen = isStale ? undefined : options[Math.min(at, options.length - 1)];

  useEffect(() => {
    if (query !== undefined) post({ type: 'files', query });
  }, [query]);
  useEffect(() => setAt(0), [place, trigger?.query]);
  useEffect(() => setIsHurried(false), [isStale]);
  useEffect(() => {
    if (place === undefined) setClosed(undefined);
  }, [place]);
  useLayoutEffect(() => {
    if (nextCaret.current === undefined) return;
    box.current?.setSelectionRange(nextCaret.current, nextCaret.current);
    setCaret(nextCaret.current);
    nextCaret.current = undefined;
  }, [draft]);

  const pick = ({ part }: Option): void => {
    if (trigger === undefined) return;
    const next = insertAt(draft, trigger.from, caret, part);
    nextCaret.current = next.caret;
    onDraft(next.text);
    box.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    // 変換の確定に使うEnterでは、送りも選びもしない
    if (event.isComposing || event.keyCode === 229) return;
    if (chosen !== undefined) {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step !== undefined) {
        event.preventDefault();
        setAt((Math.min(at, options.length - 1) + step + options.length) % options.length);
        return;
      }
      // 最後まで書いてあれば、Enterで送る
      const isWhole = draft.slice(trigger?.from, caret) === chosen.part;
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !isWhole)) {
        event.preventDefault();
        pick(chosen);
        return;
      }
    }
    if (event.key === 'Escape' && (options.length > 0 || isStale || status !== undefined)) {
      event.preventDefault();
      setClosed(place);
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    // 候補を選ぶつもりのEnterで、書きかけの名前を送らない
    if (isStale) setIsHurried(true);
    else onSend();
  };
  const onPaste = (event: ClipboardEvent): void => {
    const pasted = [...(event.clipboardData?.files ?? [])].filter((f) =>
      f.type.startsWith('image/'),
    );
    if (pasted.length === 0) return;
    // 表計算などは、文と一緒に見た目の画像も渡す。文を選び、画像を外したことを伝える
    const words = event.clipboardData?.getData('text/plain').trim() ?? '';
    if (words !== '' && !isNamesOf(words, pasted)) {
      props.onProblem('文だけを貼り付けた。画像も要るときは、画像だけをコピーして貼り付ける');
      return;
    }
    event.preventDefault();
    for (const file of pasted) {
      if (file.size > MAX_IMAGE) props.onProblem(TOO_LARGE);
      else {
        props.onReading();
        readBase64(file).then(
          (data) => post({ type: 'paste', data }),
          () => props.onUnread('貼り付けた画像を読めなかった。もう一度貼り付ける'),
        );
      }
    }
  };
  const follow = (): void => setCaret(box.current?.selectionStart ?? draft.length);

  return (
    <div class="compose">
      <Images
        {...{ text: draft, images, post }}
        onDrop={(id) => {
          onDraft(dropImage(draft, id));
          box.current?.focus();
        }}
      />
      {(options.length > 0 || status !== undefined) && (
        <div class="options">
          {status !== undefined && (
            <p class="small muted" role="status">
              {status}
            </p>
          )}
          {options.length > 0 && (
            <ul
              id="options"
              role="listbox"
              aria-label={trigger?.kind === 'file' ? 'ファイルの候補' : 'コマンドの候補'}
            >
              {options.map((option) => (
                <Row
                  key={option.part}
                  option={option}
                  isChosen={option === chosen}
                  onPick={() => pick(option)}
                />
              ))}
            </ul>
          )}
        </div>
      )}
      <textarea
        ref={box}
        aria-autocomplete="list"
        aria-controls="options"
        aria-activedescendant={chosen === undefined ? undefined : 'option-chosen'}
        aria-label={isComment ? '計画への指摘' : '頼みたいこと'}
        placeholder={
          isComment
            ? '計画の直してほしい所を書く'
            : '頼みたいことを書く。@でファイル、/でコマンド、画像は貼り付け'
        }
        value={draft}
        onInput={(e) => {
          setCaret(e.currentTarget.selectionStart);
          onDraft(e.currentTarget.value);
        }}
        onKeyDown={onKeyDown}
        onKeyUp={follow}
        onClick={follow}
        onPaste={onPaste}
      />
    </div>
  );
}

function Row(props: { option: Option; isChosen: boolean; onPick(): void }) {
  const { option, isChosen, onPick } = props;
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (isChosen) row.current?.scrollIntoView?.({ block: 'nearest' });
  }, [isChosen]);
  return (
    <li
      ref={row}
      id={isChosen ? 'option-chosen' : undefined}
      role="option"
      aria-selected={isChosen}
      title={option.note}
      // 入力欄から離れると、選んだ物を入れる場所が分からなくなる
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
    >
      <b>{option.name}</b>
      {option.note !== undefined && <span class="small muted">{option.note}</span>}
    </li>
  );
}

/** status: 候補のほかに伝えること。 */
interface Options {
  options: Option[];
  status?: string;
}
const NOTHING: Options = { options: [] };

function optionsFor(
  { kind, query }: Trigger,
  catalog: CatalogState | undefined,
  files: FilesState | undefined,
): Options {
  if (kind === 'file') {
    if (files?.problem !== undefined) {
      return { options: [], status: `ファイルの候補を読めない: ${files.problem}` };
    }
    const options = (files?.paths ?? []).map((path) => ({ part: mentionOf(path), name: path }));
    return { options, ...(files?.note === undefined ? {} : { status: files.note }) };
  }
  if (catalog === undefined) return { options: [], status: 'コマンドを読み込み中' };
  const commands = catalog.catalog?.commands;
  if (commands === undefined) {
    const why = catalog.problem ?? catalog.catalog?.commandsProblem ?? 'CLIから一覧が届かない';
    return { options: [], status: `コマンドの候補を読めない: ${why}` };
  }
  const wanted = query.toLowerCase();
  const rank = ({ command, where }: { command: CommandOption; where: number }): number =>
    command.name.toLowerCase() === wanted ? 0 : where === 0 ? 1 : 2;
  const near = commands
    .map((command) => ({ command, where: command.name.toLowerCase().indexOf(wanted) }))
    .filter(({ where }) => where >= 0)
    // 書いた名前と同じ物、始めから合う物の順に先にする
    .sort((a, b) => rank(a) - rank(b));
  return {
    options: near.slice(0, MAX_OPTIONS).map(({ command: { name, note, hint } }) => ({
      part: `/${name}`,
      name: hint === undefined ? `/${name}` : `/${name} ${hint}`,
      note,
    })),
  };
}

/** ファイルをコピーすると、名前かパスだけの文が一緒に来ることがある。 */
function isNamesOf(words: string, files: File[]): boolean {
  const names = new Set(files.map(({ name }) => name));
  return words.split(/\r?\n/).every((line) => names.has(line.trim().replace(/^.*[\\/]/, '')));
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('読めない'));
    reader.readAsDataURL(file);
  });
}
