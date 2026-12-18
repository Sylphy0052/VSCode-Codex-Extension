import { spawn } from 'node:child_process';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import * as path from 'node:path';
import { killWithEscalation } from '../process/childProcess';
import type { ChatUsage } from '../appserver/chatState';
import type { Logger } from '../log';
import { probeIntervalMs } from './accountPolicy';
import { withoutAuthEnv } from './authEnv';
import { parseUsageReport, parseUsageSlots, type UsageSlot, type UsageSlots } from './usageText';

/** 応答が返らないまま居座らせない。使用量は無くても困らない情報なので短く切る。 */
const TIMEOUT_MS = 20_000;
/** `readFresh`が、別の取得が先に走っていたときに待って読み直す上限回数。 */
const READ_FRESH_ATTEMPTS = 3;

/** 失敗の理由としてログへ出す、stdout・stderrそれぞれの長さの上限（Issue #1939）。 */
const LOG_EXCERPT_CHARS = 300;

/** `claude /usage`を最後まで走らせた結果。打ち切ったときや起動できなかったときは作らない。 */
interface ProbeRun {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * 続けて発言しても叩き直さない間隔。全ウィンドウで共有する（Issue #1809）。
 *
 * 以前はウィンドウごとに60秒だった。ターンの完了ごとに呼ばれるため、3〜4ウィンドウで
 * タスクを回すと`claude`の起動が毎分数本ずつ重なり、負荷平均を押し上げていた。消費率は
 * 分単位では動かず、到達とリセット時刻は`rate_limit_event`で即時に届くので、間隔を広げても
 * 表示の遅れは割合だけにとどまる。5分でも週1,000件を超えていたため15分へ延ばした（Issue #1914）。
 */
const MIN_INTERVAL_MS = 15 * 60_000;

/**
 * 取得に失敗したとき、次に読み直すまでの最初の間隔。成功時の間隔だと回復が遅れる。
 * 失敗が続くと倍々に延ばし、`MIN_INTERVAL_MS`で頭打ちにする（Issue #1914）。
 */
const RETRY_INTERVAL_MS = 60_000;

/**
 * 連続失敗がこの回数に達したら、1回だけログへ残す。取得は止めず、`intervalAfter`の
 * 上限の間隔で取り直し続ける。CLIは使用率の取得に一時的に失敗すると、その節を黙って省いた
 * 出力を返す。止めると、回復してもウィンドウを開き直すまで未計測のままになる（Issue #1962）。
 */
const MAX_CONSECUTIVE_FAILURES = 5;
/** 共有記録の`failures`は、`readAt`からこの時間以上たつと0とみなす（Issue #1920）。 */
const STALE_FAILURES_MS = 60 * 60_000;

/**
 * 取得中であることを示す排他ファイル名の接頭辞（`sharedDir`の直下）。
 * 実際のファイルは`<接頭辞>.<世代番号>`で、ディレクトリ内で最大の世代が現在のロックになる。
 * 旧版の`claude-usage-probe.lock`（世代なし）は読まない。版が混在する間に取得が重複しうるだけで、
 * 残った旧ファイルは害がないため、互換のための処理は置かない。
 */
const CLAIM_FILE_PREFIX = 'claude-usage-probe.lock';

/**
 * この時間を過ぎた排他ファイルは、保持したまま落ちたものとして次の世代で奪う。
 * mtimeがこの時間を超えて未来にあるものも、時計のずれた書き手の残骸として奪う。
 */
const CLAIM_STALE_MS = TIMEOUT_MS * 2;

/** ウィンドウ間で共有する直近の取得結果のファイル名（`sharedDir`の直下）。 */
const SHARED_FILE_NAME = 'claude-usage-probe.json';

/** 共有ファイルの中身。`usage`が無いのは、取得中か読めなかった場合。 */
interface SharedUsageRecord {
  readAt: number;
  usage: ChatUsage | undefined;
  /** `readAt`の時点での連続失敗の回数。ウィンドウをまたいで数える。 */
  failures: number;
  /** `readAt`の時点の、5時間枠と週次のうち高い方の使用率。次の取得間隔を決める（Issue #1924）。 */
  highestPct?: number;
  /** 直近に読めた5時間枠と週次（Issue #2174）。取得中の印を書くときも前回の値を残す。 */
  slots?: ProbedSlots;
}

/** `/usage`から読んだ5時間枠と週次と、読んだ時刻（ms。Issue #2174）。 */
export interface ProbedSlots {
  slots: UsageSlots;
  readAt: number;
}

/**
 * 取得したアカウントの使用率を記録する先（Issue #1924）。稼働中のアカウントだけを取りに行き、
 * 待機中のアカウントには触れない。
 */
export interface UsageProbeAccounts {
  /** 取得を始める時点で稼働中のアカウントの`<id>`。登録が無ければ`undefined`。 */
  currentId(): Promise<string | undefined>;
  /** 取得した枠を`id`の記録へ書く。取得中に切り替わっていたら呼び出し側が捨てる。 */
  record(id: string, slots: UsageSlots, nowMs: number): Promise<void>;
  /**
   * 使用率を読めなかったとき、CLIが保存した直近の値を`id`の記録へ写す（Issue #1964）。
   * 写した値の取得時刻を返す。写さなければ`undefined`。
   */
  recordCached?(id: string): Promise<number | undefined>;
  /** 取得に成功した後に呼ぶ（自動切り替えの判断を行う）。 */
  onProbed?(slots: UsageSlots, nowMs: number): Promise<void>;
}

/**
 * 連続失敗が`failures`回のとき、`readAt`から次に取得するまでの間隔。失敗が無ければ、
 * 使用率が高いほど短くする（Issue #1924）。
 */
function intervalAfter(failures: number, highestPct = 0): number {
  if (failures <= 0) {
    return Math.min(MIN_INTERVAL_MS, probeIntervalMs(highestPct));
  }
  // 指数が大きくてもInfinityで頭打ちになり、minで上限に収まる
  return Math.min(RETRY_INTERVAL_MS * 2 ** (failures - 1), MIN_INTERVAL_MS);
}

/**
 * `claude --print /usage` を単独で実行して消費率を読む。
 *
 * 会話中のセッションへ `/usage` を送ると応答が会話に混ざるため、別プロセスで聞く。
 * `rate_limit_event` は割合を持たないので、これが唯一の取得手段になる。
 */
export class ClaudeUsageProbe {
  /** この時刻までは`read`しても何もしない。 */
  private nextReadAt = 0;
  /** 他のウィンドウが取得権を持っていて取れなかったとき、この時刻までは強制取得でも再試行しない。 */
  private claimRetryAt = 0;
  /** 共有先が無いときに使う、ウィンドウ内での連続失敗の回数。 */
  private failures = 0;
  private running = false;
  /** 自分が取得中のロックの世代。取得していなければundefined。 */
  private claimedGeneration: number | undefined;
  /** 次の`read`で間隔・共有の結果を無視して取得するか（Issue #1955）。 */
  private freshRequested = false;
  /** 進行中の取得。終われば解決する（失敗しても拒否しない）。 */
  private inFlight: Promise<void> = Promise.resolve();
  /**
   * 進行中の`readOnce`で受け取り先へ渡すもの（Issue #2174）。`undefined`なら渡さない（前の値を
   * 残す）。`{ probed: undefined }`なら、今の値が無いことを渡す（前の値を消させる）。
   */
  private readSlots: { probed: ProbedSlots | undefined } | undefined;

  constructor(
    private readonly claudePath: () => string,
    private readonly log: Logger,
    /**
     * 直近の取得結果を全ウィンドウで共有する置き場所（Issue #1809）。
     * `ExtensionContext.globalStorageUri.fsPath`を渡す。未指定ならウィンドウ内だけで間隔を空ける。
     */
    private readonly sharedDir?: string,
    /** 取得した枠の記録先と自動切り替えの呼び出し先（Issue #1924）。未指定なら記録しない。 */
    private readonly accounts?: UsageProbeAccounts,
    /**
     * 5時間枠と週次の使用率・リセット時刻を読めたら呼ぶ（Issue #2174。Mission Controlの見込み用）。
     * 他のウィンドウの結果を使ったときも呼ぶ。切り替え前のアカウントの値は渡さない。
     * `undefined`は「今の値が無い」で、受け取り先は持っている値を捨てる。`requestFresh`
     * （アカウントの切り替えの前後）と、5時間枠と週次の無い共有の結果を使ったとき・自分の取得で
     * 読めず共有にも残っていなかったときに渡す。
     */
    private readonly onSlots?: (probed: ProbedSlots | undefined) => void,
    /**
     * プロファイルの使用率を測るときだけ渡す（Issue #2427）。`configDir`があると、認証の環境変数を
     * 外して`CLAUDE_CONFIG_DIR`をそこへ向けて起動する。渡さなければ従来どおり環境変数を変えない。
     * `label`はログの見分け用（外部由来の文字列を含めない）。
     */
    private readonly options?: { configDir?: string; label?: string },
  ) {}

  /** 取得した枠を稼働中だったアカウントへ記録し、自動切り替えの判断を呼ぶ。失敗しても取得は成功扱い。 */
  private async recordSlots(
    startedAccount: string | undefined,
    slots: UsageSlots,
    now: number,
  ): Promise<void> {
    if (this.accounts === undefined) {
      return;
    }
    try {
      if (startedAccount !== undefined) {
        await this.accounts.record(startedAccount, slots, now);
      }
      await this.accounts.onProbed?.(slots, now);
    } catch (e) {
      this.log.warn(`使用率の記録で止まりました: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 使用率を読めなかったとき、CLIが保存した直近の値を稼働中だったアカウントへ記録する
   * （Issue #1964）。CLIは`/api/oauth/usage`が429を返すと、`/usage`の使用率の節を黙って省く。
   * 保存値は取得時刻つきで記録し、画面にはいつの値かを出す。古い値なので自動切り替えの
   * 判断（`onProbed`）には使わない。
   */
  private async recordCached(startedAccount: string): Promise<void> {
    if (this.accounts?.recordCached === undefined) {
      return;
    }
    try {
      const fetchedAt = await this.accounts.recordCached(startedAccount);
      if (fetchedAt !== undefined) {
        this.log.info(
          `使用量を読めなかったため、Claude Codeが${new Date(fetchedAt).toLocaleString()}に取得した値を記録しました。`,
        );
      }
    } catch (e) {
      this.log.warn(
        `保存された使用率の記録で止まりました: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * 次の`read`を、間隔・他のウィンドウの結果に関わらず取得させる
   * （Issue #1955）。アカウントを切り替えた直後に、切り替え先の使用率を取るために使う。
   * 共有の結果は切り替え前のアカウントのものでありうるので使わない。
   * 他のウィンドウが取得権を持っていて読めなかったときは、再試行の間隔を空けて次の`read`へ持ち越す。
   */
  requestFresh(): void {
    this.freshRequested = true;
    // 持っている5時間枠と週次は切り替え前のアカウントのものでありうる。取り直しが失敗しても
    // 切り替え前の値を今の値として出し続けないよう、先に捨てさせる（Issue #2174）
    this.deliverSlots(undefined);
  }

  /**
   * `requestFresh`してから読む。取得中なら、その取得（切り替え前のアカウントのものでありうる）
   * が終わるのを待ってから読み直す。待っている間に別の取得（ポーリング）が始まって
   * `read`が何もしなかったときは、その取得も待って読み直す（Issue #1959）。
   * 他のウィンドウが取得権を持っているときの`undefined`は、呼び出し側が扱う。
   */
  async readFresh(now: () => number = Date.now): Promise<ChatUsage | undefined> {
    this.requestFresh();
    for (let attempt = 0; attempt < READ_FRESH_ATTEMPTS; attempt++) {
      await this.inFlight;
      const usage = await this.read(now());
      if (usage !== undefined || !this.running) {
        return usage;
      }
    }
    return undefined;
  }

  /**
   * 前回から間隔が空いていれば読む。
   *
   * 他のウィンドウが間隔内に読んでいれば、`claude`を起動せずにその結果を返す。
   *
   * @param now 現在時刻（ミリ秒）。テストから差し替える。
   */
  read(now: number = Date.now()): Promise<ChatUsage | undefined> {
    // 強制取得は通常の間隔を無視するが、取得権を取れなかった後の再試行の間隔は守る
    if (
      this.running ||
      now < this.claimRetryAt ||
      (now < this.nextReadAt && !this.freshRequested)
    ) {
      return Promise.resolve(undefined);
    }
    this.running = true;
    // 取得中に切り替えられたら、他のウィンドウの結果を使った場合も含めて切り替え前の
    // アカウントの値なので、画面へは出さない
    this.readSlots = undefined;
    const run = this.readOnce(now).then((usage) => {
      if (this.freshRequested) {
        return undefined;
      }
      this.emitSlots();
      return usage;
    });
    this.inFlight = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private emitSlots(): void {
    const result = this.readSlots;
    this.readSlots = undefined;
    if (result !== undefined) {
      this.deliverSlots(result.probed);
    }
  }

  private deliverSlots(probed: ProbedSlots | undefined): void {
    if (this.onSlots === undefined) {
      return;
    }
    try {
      this.onSlots(probed);
    } catch (e) {
      this.log.warn(
        `使用率の受け渡しで止まりました: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private async readOnce(now: number): Promise<ChatUsage | undefined> {
    const forced = this.freshRequested;
    let claimed = false;
    try {
      const fresh = forced ? undefined : await this.readFreshShared(now);
      if (fresh !== undefined) {
        return this.adopt(fresh);
      }
      // 読んで書くまでの間に別ウィンドウが起動しないよう、排他的に作れたウィンドウだけが取得する
      claimed = await this.claim(now);
      if (!claimed) {
        this.claimRetryAt = now + RETRY_INTERVAL_MS;
        return undefined;
      }
      this.claimRetryAt = 0;
      // 取得権を得るまでの間に別ウィンドウが終えていれば、その結果を使う
      const again = forced ? undefined : await this.readFreshShared(now);
      if (again !== undefined) {
        return this.adopt(again);
      }
      const previous = await this.readShared();
      // 時間が空いた記録の失敗は、今の失敗と続いているとは言えないので数えない
      const failures =
        previous === undefined
          ? this.failures
          : now - previous.readAt >= STALE_FAILURES_MS
            ? 0
            : previous.failures;
      // 前回の5時間枠と週次（Issue #2174）。強制取得はアカウントの切り替え直後に、切り替え前の
      // 値を使わないために行うので、前回の値を引き継がない（他のウィンドウがadoptすると、
      // 切り替え前のアカウントの値を今の値として渡してしまう）
      const carriedSlots = forced ? undefined : previous?.slots;
      // 起動する前に時刻だけ書き、取得中に他のウィンドウが重ねて起動しないようにする。
      // 取得中にadoptした他のウィンドウへ割合が届くよう、前回の値は残す
      await this.writeShared({
        readAt: now,
        usage: previous?.usage,
        failures,
        ...(carriedSlots === undefined ? {} : { slots: carriedSlots }),
      });
      // 稼働中を読む直前に下ろす。取得中に切り替わって再度求められたら、次の`read`で取り直す
      this.freshRequested = false;
      const startedAccount = await this.accounts?.currentId().catch(() => undefined);
      const result = await this.run();
      const output = result?.stdout;
      const usage = output === undefined ? undefined : parseUsageReport(output);
      if (result !== undefined && usage === undefined) {
        this.log.warn(
          `使用量を読み取れませんでした（code=${result.code}, signal=${result.signal}）。` +
            `stdout: ${logExcerpt(result.stdout)} / stderr: ${logExcerpt(result.stderr)}`,
        );
      }
      const slots = output === undefined ? undefined : parseUsageSlots(output, now);
      const highestPct = slots === undefined ? undefined : highestOf(slots);
      if (slots !== undefined) {
        this.readSlots = { probed: { slots, readAt: now } };
      } else if (previous !== undefined && !forced) {
        // 読めなければ共有に残っていた値に揃える。他のウィンドウがアカウントを切り替えて強制取得した
        // 後の記録には5時間枠と週次が無いので、手元の切り替え前の値をここで捨てさせる（Issue #2174）。
        // 強制取得なら`requestFresh`で捨てさせ済み
        this.readSlots = { probed: carriedSlots };
      }
      // 保存値で代わりに記録できても、新しい値は取れていないので失敗として数え、再試行の
      // 間隔を延ばす。CLIは429を約32分覚えて再要求しないため、短い間隔で取り直しても取れない
      const nextFailures = usage === undefined ? failures + 1 : 0;
      this.recordResult(now, nextFailures, highestPct);
      await this.writeShared({
        readAt: now,
        usage,
        failures: nextFailures,
        ...(highestPct === undefined ? {} : { highestPct }),
        ...(slots !== undefined
          ? { slots: { slots, readAt: now } }
          : carriedSlots === undefined
            ? {}
            : { slots: carriedSlots }),
      });
      if (slots !== undefined) {
        await this.recordSlots(startedAccount, slots, now);
      } else if (usage === undefined && startedAccount !== undefined) {
        await this.recordCached(startedAccount);
      }
      return usage;
    } finally {
      if (claimed) {
        await this.release();
      }
      this.running = false;
    }
  }

  /** 間隔内に他のウィンドウが読んだ結果があれば返す。 */
  private async readFreshShared(now: number): Promise<SharedUsageRecord | undefined> {
    const shared = await this.readShared();
    return shared !== undefined &&
      shared.readAt <= now &&
      now - shared.readAt < intervalAfter(shared.failures, shared.highestPct)
      ? shared
      : undefined;
  }

  /** 他のウィンドウが読んだ結果に合わせて、次に取得する時刻を決める。 */
  private adopt(record: SharedUsageRecord): ChatUsage | undefined {
    this.failures = record.failures;
    this.nextReadAt = record.readAt + intervalAfter(record.failures, record.highestPct);
    // 5時間枠と週次の無い記録は、強制取得の途中か失敗（切り替え前の値を引き継がない）、
    // まだ読めていない、旧版が書いた、のどれか。どれも今の値が無いので、前の値を捨てさせる
    this.readSlots = { probed: record.slots };
    return record.usage;
  }

  /** 自分で取得した結果から、次に取得する時刻を決める。 */
  private recordResult(now: number, failures: number, highestPct?: number): void {
    this.failures = failures;
    this.nextReadAt = now + intervalAfter(failures, highestPct);
    if (failures === MAX_CONSECUTIVE_FAILURES) {
      this.log.warn(
        `使用量の取得が${failures}回続けて失敗しました。` +
          `以後${MIN_INTERVAL_MS / 60_000}分おきに取り直します。`,
      );
    }
  }

  /**
   * 取得権を排他的に作る。共有先が無ければ常に得られる。
   * 他のウィンドウが保持中なら得られない。保持したまま落ちたものは期限で奪う。
   *
   * ロックは世代番号付きのファイル（`<接頭辞>.<N>`）で、最大のNが現在のロック。
   * 期限切れなら`N+1`を`wx`で作る。同じ世代を作れるのは`wx`に成功した1者だけで、
   * 「消して作り直す」のように途中で落ちて残る中間状態が無い。`wx`の排他作成は
   * NTFS・NFSv3以降でも原子的で、`rename`や`link`より環境差が少ない。
   * 解放しても世代のファイルは残して期限切れにするだけなので、番号は戻らない。
   */
  private async claim(now: number): Promise<boolean> {
    if (this.sharedDir === undefined) {
      return true;
    }
    try {
      await mkdir(this.sharedDir, { recursive: true });
      const latest = Math.max(0, ...(await this.listGenerations()));
      if (latest > 0) {
        try {
          // ホームをNFSで共有するホスト間では、mtimeを付けた時計とDate.now()がずれうる。
          // 未来のmtimeを「常に新しい」と見ると、ずれた分だけ全ウィンドウが取得できなくなるので、
          // ずれも期限の幅までしか認めない。逆向きのずれで早く期限切れと見て取得が重なるのは、
          // `claude`の起動が1回増えるだけなので許す。持ち主が落ちたとき、他が取得できない時間は
          // ずれの分だけ延び、最長で期限の2倍になる
          const age = Date.now() - (await stat(this.lockPath(latest))).mtimeMs;
          if (Math.abs(age) <= CLAIM_STALE_MS) {
            return false;
          }
        } catch (e) {
          // 見た後に、より新しい世代の取得者の掃除で消えた。今回は取得しない
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            return false;
          }
          throw e;
        }
      }
      const own = latest + 1;
      try {
        await writeFile(this.lockPath(own), String(now), { encoding: 'utf8', flag: 'wx' });
      } catch (e) {
        // 同じ世代を別のウィンドウが先に作った。今回は取得しない
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
          return false;
        }
        throw e;
      }
      // 作った時点で記録する。以降で例外になり取得へ進んでも、releaseで期限切れにできる
      this.claimedGeneration = own;
      // 古いreaddirで止まっていた者は、掃除で消えた番号を作り直せてしまう。作った後に
      // 自分より大きい世代があれば、並び立たないよう自分の世代を期限切れにして退く
      const after = await this.listGenerations();
      if (after.some((generation) => generation > own)) {
        this.claimedGeneration = undefined;
        await utimes(this.lockPath(own), 0, 0).catch(() => undefined);
        return false;
      }
      // 自分より古い世代は用済み。1件ずつ消し、失敗や既に無い場合は次回に回す
      for (const generation of after.filter((g) => g < own)) {
        await unlink(this.lockPath(generation)).catch(() => undefined);
      }
      return true;
    } catch (e) {
      // 共有先に書けない場合は、他のウィンドウとの調整を諦めて自分で取得する
      this.log.warn(
        `使用量の取得権を作れませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
      return true;
    }
  }

  private lockPath(generation: number): string {
    return path.join(this.sharedDir ?? '', `${CLAIM_FILE_PREFIX}.${generation}`);
  }

  /** 共有先にあるロックの世代番号を返す。 */
  private async listGenerations(): Promise<number[]> {
    const generations: number[] = [];
    for (const name of await readdir(this.sharedDir ?? '')) {
      const suffix = name.startsWith(`${CLAIM_FILE_PREFIX}.`)
        ? name.slice(CLAIM_FILE_PREFIX.length + 1)
        : '';
      // 先頭ゼロや桁あふれの名前が混ざっても、世代の最大値を壊さない
      if (/^[1-9]\d*$/.test(suffix) && Number.isSafeInteger(Number(suffix))) {
        generations.push(Number(suffix));
      }
    }
    return generations;
  }

  /**
   * 取得権を手放す。自分の世代のファイルは消さず、期限切れの時刻へ戻す。
   * 消すと、世代が空に戻り、期限切れを見て次の世代を作る者と番号が重なりうるため。
   */
  private async release(): Promise<void> {
    const generation = this.claimedGeneration;
    this.claimedGeneration = undefined;
    if (this.sharedDir === undefined || generation === undefined) {
      return;
    }
    try {
      await utimes(this.lockPath(generation), 0, 0);
    } catch {
      // 戻せなくても、期限が過ぎれば次の世代で奪われる
    }
  }

  private async readShared(): Promise<SharedUsageRecord | undefined> {
    if (this.sharedDir === undefined) {
      return undefined;
    }
    try {
      return parseSharedUsageRecord(
        await readFile(path.join(this.sharedDir, SHARED_FILE_NAME), 'utf8'),
      );
    } catch {
      // 無い・壊れている場合は自分で取得する
      return undefined;
    }
  }

  private async writeShared(record: SharedUsageRecord): Promise<void> {
    if (this.sharedDir === undefined) {
      return;
    }
    const filePath = path.join(this.sharedDir, SHARED_FILE_NAME);
    const tmp = `${filePath}.tmp-${process.pid}`;
    try {
      await mkdir(this.sharedDir, { recursive: true });
      await writeFile(tmp, JSON.stringify(record), 'utf8');
      // 読み手が書きかけの内容を拾わないよう、一時ファイルから置き換える
      await rename(tmp, filePath);
    } catch (e) {
      this.log.warn(
        `使用量の取得結果を共有できませんでした: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private logPrefix(): string {
    const label = this.options?.label;
    return label === undefined || label === '' ? '' : `[${label}] `;
  }

  private run(): Promise<ProbeRun | undefined> {
    const configDir = this.options?.configDir;
    return new Promise((resolve) => {
      // transcriptを~/.claude/projects/へ残さない（Issue #1911）
      const proc = spawn(this.claudePath(), ['--print', '--no-session-persistence', '/usage'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(configDir === undefined || configDir === ''
          ? {}
          : {
              env: { ...withoutAuthEnv(process.env), CLAUDE_CONFIG_DIR: configDir },
              // cwdが$HOMEだと$HOME/.claude/settings.jsonがプロジェクト設定として読まれ、既定の資格情報の設定が混ざりうる
              cwd: configDir,
            }),
      });

      let out = '';
      let err = '';
      const finish = (value: ProbeRun | undefined): void => {
        clearTimeout(timer);
        // SIGTERMに応答しないハングしたプロセスも回収できるよう、SIGKILLへの
        // エスカレーションを共通処理へ寄せる（issue #402、2点目のLOW対応）。
        killWithEscalation(proc);
        resolve(value);
      };
      const timer = setTimeout(() => {
        this.log.warn(
          `${this.logPrefix()}使用量の取得が${TIMEOUT_MS / 1000}秒で終わらないため打ち切りました。` +
            `stderr: ${logExcerpt(err)}`,
        );
        finish(undefined);
      }, TIMEOUT_MS);

      proc.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
      });
      // pipeが詰まって子が止まらないよう読み続けるが、ログに出す分だけ溜める
      proc.stderr.on('data', (chunk: Buffer) => {
        if (err.length < LOG_EXCERPT_CHARS) {
          err += chunk.toString();
        }
      });
      proc.on('error', (e: Error) => {
        this.log.warn(`${this.logPrefix()}使用量を取得できませんでした: ${e.message}`);
        finish(undefined);
      });
      proc.on('close', (code, signal) => finish({ stdout: out, stderr: err, code, signal }));
    });
  }
}

/** 外部プロセスの出力を、ログの1行に収まる形へ縮める。空なら空と分かるように出す。 */
export function logExcerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat === '') {
    return '（空）';
  }
  return flat.length > LOG_EXCERPT_CHARS ? `${flat.slice(0, LOG_EXCERPT_CHARS)}…` : flat;
}

/** 5時間枠と週次のうち高い方の使用率。 */
function highestOf(slots: UsageSlots): number {
  return Math.max(slots.fiveHour?.pct ?? 0, slots.weekly?.pct ?? 0);
}

/** 共有ファイルを信用せずに読む。別の版の拡張機能が書いた形の違う値は捨てる。 */
function parseSharedUsageRecord(raw: string): SharedUsageRecord | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }
  const v = parsed as Record<string, unknown>;
  if (typeof v.readAt !== 'number' || !Number.isFinite(v.readAt)) {
    return undefined;
  }
  // 旧版は回数を書かない。無い・不正な値は失敗なしとして扱う。旧版と混在する間は、
  // 旧版の失敗で回数が0に戻り上限に届きにくいが、間隔は旧版どおりなので許す
  const failures =
    typeof v.failures === 'number' && Number.isSafeInteger(v.failures) && v.failures > 0
      ? v.failures
      : 0;
  const highestPct =
    typeof v.highestPct === 'number' && Number.isFinite(v.highestPct) ? v.highestPct : undefined;
  const slots = parseSharedSlots(v.slots);
  return {
    readAt: v.readAt,
    usage: parseSharedUsage(v.usage),
    failures,
    ...(highestPct === undefined ? {} : { highestPct }),
    ...(slots === undefined ? {} : { slots }),
  };
}

/** 共有ファイルの5時間枠と週次（Issue #2174）。旧版は書かない。形の違う枠は捨てる。 */
function parseSharedSlots(value: unknown): ProbedSlots | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (typeof v.readAt !== 'number' || !Number.isFinite(v.readAt)) {
    return undefined;
  }
  const raw = v.slots;
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const fiveHour = parseSharedSlot(r.fiveHour);
  const weekly = parseSharedSlot(r.weekly);
  if (fiveHour === undefined && weekly === undefined) {
    return undefined;
  }
  return { slots: { fiveHour, weekly }, readAt: v.readAt };
}

function parseSharedSlot(value: unknown): UsageSlot | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (typeof v.pct !== 'number' || !Number.isFinite(v.pct)) {
    return undefined;
  }
  const resetsAt =
    typeof v.resetsAt === 'number' && Number.isFinite(v.resetsAt) ? v.resetsAt : undefined;
  return { pct: v.pct, resetsAt };
}

function parseSharedUsage(value: unknown): ChatUsage | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (typeof v.usedPercent !== 'number' || !Number.isFinite(v.usedPercent)) {
    return undefined;
  }
  if (typeof v.limitLabel !== 'string') {
    return undefined;
  }
  return {
    usedPercent: v.usedPercent,
    resetsAt: undefined,
    limitLabel: v.limitLabel,
    limited: undefined,
  };
}
