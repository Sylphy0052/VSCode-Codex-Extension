/** MCPサーバーのツールの一覧。控えが無ければ、本体を1回だけ起動して取り、すぐ止める。ウィンドウに1つ。 */
import type { Family } from '../processGroup';
import { Body, STAGE_MS, type BodyHost } from './body';
import type { Ledger, Listing } from './ledger';
import { keyOf, type OnDemandServer } from './servers';

interface Fetching {
  readonly body: Body;
  readonly listing: Promise<Listing>;
  /** 待っている会話。全部がいなくなったら、途中でも止める。 */
  readonly hosts: Set<BodyHost>;
}

/** 取り消されるまで待つ。取り消されても、待っていた物は止めない。 */
export async function unlessAborted<T>(asked: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('取り消した'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([asked, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class Listings {
  /** 取りに行っている途中の物。鍵は、控えと同じ。 */
  private readonly fetching = new Map<string, Fetching>();

  constructor(
    private readonly ledger: Ledger,
    /** 本体の起動と一覧を、それぞれ待つ長さ。 */
    readonly stageMs = STAGE_MS,
  ) {}

  known(server: OnDemandServer, cwd: string): Listing | undefined {
    return this.ledger.read(server, cwd);
  }

  /** 本体を起動するたびに、新しくする。 */
  keep(server: OnDemandServer, cwd: string, listing: Listing): void {
    try {
      this.ledger.write(server, cwd, listing);
    } catch {
      // 控えが無いだけなら、次に取り直せる。今の会話は、取れた一覧で続ける
    }
  }

  /** 取れなければ、理由を投げる。同じ物を同時に頼まれても、起動は1回にまとめる。 */
  fetch(server: OnDemandServer, host: BodyHost, signal: AbortSignal): Promise<Listing> {
    const found = this.fetching.get(keyOf(server, host.cwd)) ?? this.begin(server, host.cwd);
    found.hosts.add(host);
    return unlessAborted(found.listing, signal);
  }

  /** 会話のCLIが止まった。ほかに待っている会話が無ければ、途中でも止める。 */
  leave(host: BodyHost): void {
    for (const [key, { body, hosts }] of [...this.fetching]) {
      if (hosts.has(host) && hosts.size === 1) {
        this.fetching.delete(key);
        // 止めると、その場でhostsへ知らせる。先に外すと、いなくなるのを待てない
        body.stop();
      }
      hosts.delete(host);
    }
  }

  private begin(server: OnDemandServer, cwd: string): Fetching {
    const key = keyOf(server, cwd);
    const hosts = new Set<BodyHost>();
    const onLeave = (family: Family): void => {
      for (const each of hosts) each.onLeave(family);
    };
    const body = new Body(server, { cwd, onLeave }, this.stageMs);
    const take = async (): Promise<Listing> => {
      try {
        const listing = await body.ready;
        this.keep(server, cwd, listing);
        return listing;
      } finally {
        if (this.fetching.get(key)?.body === body) this.fetching.delete(key);
        body.stop();
      }
    };
    const made = { body, listing: take(), hosts };
    // 待つ会話がいなくなった後に失敗しても、拡張機能を落とさない
    made.listing.catch(() => undefined);
    this.fetching.set(key, made);
    return made;
  }
}
