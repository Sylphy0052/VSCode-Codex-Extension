import type { RefObject } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Answer, ItemOf, NowCard } from '../../shared/model';
import { permissionChoices, PermissionMaterial } from '../common/requests';
import { Band, watchSize } from './Band';
import { Before } from './Before';

/** 「続きを見る」で進むときに、前の画面と重ねる高さ。 */
const OVERLAP_PX = 40;
/** 長すぎる内容を、本体が省いた印（src/core/redact.tsのredactAndCut）。 */
const OMITTED = /\n…（残り\d+文字を省いた）$/;

export interface PermissionProps {
  card: NowCard;
  item: ItemOf<'permission'>;
  /** 見出しで切れた、操作の名前の全部。 */
  title: string | undefined;
  isBusy: boolean;
  onAnswer(answer: Answer): void;
  onDiff(index: number): void;
}

/** 許可の材料と返事。1画面に収まらなければ、許すボタンを材料の末尾に置く。 */
export function Permission({ card, item, title, isBusy, onAnswer, onDiff }: PermissionProps) {
  const material = useRef<HTMLElement>(null);
  const code = useRef<HTMLPreElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const band = useRef<HTMLDivElement>(null);
  // 測り終わるまでは、許すボタンを末尾に置いておく
  const [isLong, setIsLong] = useState(true);
  const [range, setRange] = useState('');
  const focused = useRef<string | undefined>(undefined);
  const { lines, count, isWhole } = useMemo(() => split(item.detail), [item.detail]);
  const total = isWhole ? `全${count}行` : `初めの${count}行`;

  const readRange = (): void => {
    const top = band.current?.getBoundingClientRect().top ?? 0;
    const seen = lines.length < 2 ? undefined : seenLines(code.current, top);
    setRange(
      seen === undefined
        ? total
        : `${total}のうち${Math.min(seen.first, count)}〜${Math.min(seen.last, count)}行目を表示`,
    );
  };
  useLayoutEffect(() => {
    const main = material.current?.parentElement;
    if (main === null || main === undefined) return undefined;
    const stop = watchSize(main, () => {
      const body = material.current;
      const row = band.current?.querySelector<HTMLElement>('.row');
      if (body === null || !band.current || !row) return;
      const grants = [...(tail.current?.querySelectorAll('button') ?? [])];
      const choices = [...grants, ...row.querySelectorAll<HTMLElement>('button:not(.more)')];
      const bodyEnd = body.getBoundingClientRect().bottom + window.scrollY;
      const rest = band.current.offsetHeight - row.offsetHeight;
      const active = document.activeElement;
      focused.current =
        active !== null && (row.contains(active) || tail.current?.contains(active) === true)
          ? (active.textContent ?? undefined)
          : undefined;
      // どこにボタンがあっても同じ値になるよう、全部を帯に並べたときの高さで比べる
      setIsLong(bodyEnd + rest + rowsHeight(row, choices) > window.innerHeight);
      readRange();
    });
    window.addEventListener('scroll', readRange, { passive: true });
    return () => {
      stop();
      window.removeEventListener('scroll', readRange);
    };
  }, [lines]);
  useLayoutEffect(() => {
    readRange();
    // 焦点のあるボタンを置き直したら、同じボタンへ戻す
    if (focused.current === undefined || document.activeElement !== document.body) return;
    const buttons = material.current?.parentElement?.querySelectorAll('button') ?? [];
    const same = [...buttons].find((button) => button.textContent === focused.current);
    (same ?? document.querySelector('h1'))?.focus();
  }, [isLong]);

  const command = useMemo(() => <Command {...{ lines, total, code }} />, [lines]);
  const { all, grants, deny } = permissionChoices({ item, isBusy, onAnswer });
  const goOn = (): void => {
    const step = window.innerHeight - (band.current?.offsetHeight ?? 0) - OVERLAP_PX;
    window.scrollBy({ top: Math.max(step, OVERLAP_PX), behavior: isStill() ? 'auto' : 'smooth' });
  };
  return (
    <>
      <section class="material" ref={material}>
        <Before text={card.before} />
        {title !== undefined && <pre class="command">{title}</pre>}
        <PermissionMaterial {...{ item, command, onDiff }} />
      </section>
      {isLong && (
        <div class="tail" ref={tail}>
          <p class="small muted">
            {isWhole ? 'ここまでが全部。' : '続きは長すぎるので、出せない。'}
          </p>
          <div class="row">{grants}</div>
        </div>
      )}
      <Band card={card} box={band}>
        {isLong ? (
          <>
            {deny}
            <button class="more" onClick={goOn}>
              続きを見る
            </button>
            <span class="small muted">{lines.length > 1 && range}</span>
          </>
        ) : (
          all
        )}
      </Band>
    </>
  );
}

/** 行に分ける。写したときに元の文と同じになるよう、改行は行の終わりに残す。 */
/** 行に分ける。countは、省いた印の行を除いた数。 */
function split(detail: string): { lines: string[]; count: number; isWhole: boolean } {
  const lines = detail.split(/(?<=\n)/);
  const isWhole = !OMITTED.test(detail);
  return { lines, isWhole, count: isWhole ? lines.length : lines.length - 1 };
}

interface CommandProps {
  lines: string[];
  total: string;
  code: RefObject<HTMLPreElement | null>;
}
function Command({ lines, total, code }: CommandProps) {
  return (
    <>
      {lines.length > 1 && <p class="small muted">{total}</p>}
      <pre class="command" ref={code}>
        {lines.map((line, at) => (
          <span key={at}>{line}</span>
        ))}
      </pre>
    </>
  );
}

/** 窓の上端から帯の上端までに、全体が見えている行。1行も無ければundefined。 */
function seenLines(
  code: HTMLPreElement | null,
  bandTop: number,
): { first: number; last: number } | undefined {
  const lines = code?.children;
  if (lines === undefined) return undefined;
  const count = (isBefore: (rect: DOMRect) => boolean): number => {
    let [low, high] = [0, lines.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      const line = lines[middle];
      if (line !== undefined && isBefore(line.getBoundingClientRect())) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const first = count(({ top }) => top < 0) + 1;
  const last = count(({ bottom }) => bottom <= bandTop);
  return first <= last ? { first, last } : undefined;
}

/** ボタンをrowの幅で折り返して並べたときの高さ。 */
function rowsHeight(row: Element, buttons: readonly HTMLElement[]): number {
  const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
  let [rows, used] = [1, 0];
  for (const { offsetWidth } of buttons) {
    const next = used === 0 ? offsetWidth : used + gap + offsetWidth;
    if (used > 0 && next > row.clientWidth) [rows, used] = [rows + 1, offsetWidth];
    else used = next;
  }
  const height = Math.max(0, ...buttons.map((button) => button.offsetHeight));
  return rows * height + (rows - 1) * gap;
}

/** 動きを減らす設定か。 */
function isStill(): boolean {
  return (
    document.body.classList.contains('vscode-reduce-motion') ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
