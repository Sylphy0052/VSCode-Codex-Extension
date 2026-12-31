/** 旧版の控えから、会話ごとの発言をそろえる。控えは系列の始めから続くので、無傷の1つを読めば、前の会話の分もそろう。 */
import type { OldLink, OldRecords, OldWord } from './old';

interface Part {
  words: OldWord[];
  /** 壊れた行のある控えから取ったので、欠けているかもしれない。 */
  isPartial: boolean;
}

export class OldTalk {
  private readonly parts = new Map<string, Part>();
  /** 読めないか、欠けた控えがあった。それより前の会話の分も、欠けているかもしれない。 */
  private hasGap = false;

  constructor(private readonly old: OldRecords) {}

  /** 控えに発言か境目が残っていた、全部の会話の番号。 */
  get sessionIds(): string[] {
    return [...this.parts.keys()];
  }

  /** 引き継ぎ元の会話の発言。欠けているかもしれなければ、その理由も返す。 */
  async of(link: OldLink): Promise<{ words: OldWord[]; error?: unknown }> {
    const found = this.parts.get(link.parent);
    if (found !== undefined && !found.isPartial) return { words: found.words };
    try {
      this.keep(await this.old.wordsOf(link));
    } catch (error) {
      this.hasGap = true;
      return { words: found?.words ?? [], error };
    }
    const now = this.parts.get(link.parent);
    const isWhole = now === undefined ? !this.hasGap : !now.isPartial;
    return {
      words: now?.words ?? [],
      ...(isWhole ? {} : { error: new Error('控えが壊れているか、無い') }),
    };
  }

  private keep({ words, isBroken }: { words: OldWord[]; isBroken: boolean }): void {
    if (isBroken) this.hasGap = true;
    for (const id of new Set(words.map(({ sessionId }) => sessionId))) {
      const before = this.parts.get(id);
      if (before !== undefined && (isBroken || !before.isPartial)) continue;
      const own = words.filter(({ sessionId }) => sessionId === id);
      this.parts.set(id, { words: own, isPartial: isBroken });
    }
  }
}
