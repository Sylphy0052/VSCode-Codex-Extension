/** 次の会話の初めの値。CLIごとに、最後に選んだ権限・モデル・深さを残す。 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isMode, type Choice, type CliId, type Mode, type Start } from '../shared/model';
import { readJson, replace } from './files';

export class StartBox {
  constructor(
    private readonly folder: string,
    private readonly firstChoice: (cli: CliId) => Choice = () => ({}),
  ) {}

  /** 1度も選んでいなければ、毎回聞く権限と、`firstChoice`のモデル（無ければCLIの設定の物）。壊れていて読めないときは投げる。 */
  read(cli: CliId): Start {
    const saved = readJson<Partial<Start> | null>(this.path(cli));
    if (saved === undefined) return { mode: 'default', choice: this.firstChoice(cli) };
    if (!isMode(saved?.mode) || !isChoice(saved.choice)) {
      throw new Error(`前に選んだ設定の記録が壊れている: ${this.path(cli)}`);
    }
    return { mode: saved.mode, choice: saved.choice };
  }

  /** モデルを選んでいなければ、前に選んだ物を残す。 */
  write(cli: CliId, mode: Mode, choice: Choice = this.lastChoice(cli)): void {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    replace(this.path(cli), JSON.stringify({ mode, choice } satisfies Start));
  }
  private lastChoice(cli: CliId): Choice {
    try {
      return this.read(cli).choice;
    } catch {
      // 壊れていることは、会話のタブを開いたときに知らせてある。選び直した物で書き直す
      return {};
    }
  }

  private path(cli: CliId): string {
    return join(this.folder, `${cli}.json`);
  }
}

function isChoice(value: unknown): value is Choice {
  if (typeof value !== 'object' || value === null) return false;
  const { model, effort } = value as Record<string, unknown>;
  return [model, effort].every((name) => ['string', 'undefined'].includes(typeof name));
}
