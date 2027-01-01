import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { LineProcess, type ProcessExit } from '../../src/core/lineProcess';
import { Family, isGroupAlive, waitGone } from '../../src/core/processGroup';
import { FAKE_KEY, temporaryDir } from './helpers';

function run(script: string, command = process.execPath) {
  const messages: unknown[] = [];
  const exits: ProcessExit[] = [];
  let wake: () => void = () => undefined;
  const child = new LineProcess({
    command,
    args: ['-e', script],
    cwd: temporaryDir(),
    onMessage: (message) => {
      messages.push(message);
      wake();
    },
    onExit: (exit) => {
      exits.push(exit);
      wake();
    },
  });
  const until = async (done: () => boolean): Promise<void> => {
    while (!done()) await new Promise<void>((resolve) => (wake = resolve));
  };
  return { child, messages, exits, until };
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('CLIのプロセス', () => {
  it('途中で切れて届いた行と文字を、つないで1つの応答にする', async () => {
    const { messages, until } = run(`
      const b = Buffer.from(JSON.stringify({text:'日本語'})+'\\n案内文\\n'+JSON.stringify({n:2})+'\\n');
      process.stdout.write(b.subarray(0, 11));
      setTimeout(() => process.stdout.write(b.subarray(11)), 50);`);
    await until(() => messages.length === 2);
    expect(messages).toEqual([{ text: '日本語' }, { n: 2 }]);
  });

  // macOSでは、ほかのプロセスの環境変数を読めない
  it.runIf(process.platform === 'linux')(
    '勝手に落ちた後でも、別の組に残した子を見つけられる',
    async () => {
      const { child, messages, exits, until } = run(`
        const { pid } = require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
        console.log(JSON.stringify({ pid }));
        setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50);`);
      await until(() => exits.length > 0);
      const { pid } = messages[0] as { pid: number };
      onTestFinished(() => void process.kill(pid, 'SIGKILL'));
      expect(new Family(child.pid ?? 0).left()).toEqual([pid]);
    },
  );

  it('終了を1回だけ知らせ、エラー出力の認証情報を伏せる', async () => {
    const { exits, until } = run(`console.error('失敗 ${FAKE_KEY}'); process.exit(3)`);
    await until(() => exits.length > 0);
    await pause(700);
    expect(exits).toHaveLength(1);
    expect(exits[0]?.code).toBe(3);
    expect(exits[0]?.reason).toMatch(/終了コード3[\s\S]*失敗/);
    expect(exits[0]?.reason).not.toContain(FAKE_KEY);
  });

  it('長いエラー出力の頭で切れた認証情報も残さない', async () => {
    const { exits, until } = run(
      `process.stderr.write('${FAKE_KEY} ' + 'x'.repeat(8 * 1024 - 10), () => process.exit(3))`,
    );
    await until(() => exits.length > 0);
    expect(exits[0]?.reason).toContain('xxx');
    expect(exits[0]?.reason).not.toContain(FAKE_KEY.slice(-6));
  });

  it('相手が終わった後に書いても落ちず、送れなかったと返す', async () => {
    const { child, exits, until } = run(`process.stdin.destroy(); setTimeout(() => {}, 200)`);
    await pause(100);
    for (let i = 0; i < 50; i += 1) child.send({ fill: 'x'.repeat(10_000) });
    await until(() => exits.length > 0);
    expect(child.send({ late: true })).toBe(false);
  });

  it('止めた後は、遅れて届いた出力も終了も知らせず、子もまとめて止める', async () => {
    const dir = temporaryDir();
    const alive = join(dir, 'alive');
    const { child, messages, exits, until } = run(`
      const { spawn } = require('node:child_process');
      const late = 'setTimeout(() => require("node:fs").writeFileSync(' + JSON.stringify(${JSON.stringify(alive)}) + ', ""), 600)';
      spawn(process.execPath, ['-e', late], { stdio: 'inherit' });
      setInterval(() => console.log('{"tick":1}'), 10);`);
    await until(() => messages.length > 0);
    child.stop();
    const count = messages.length;
    await pause(900);
    expect(messages).toHaveLength(count);
    expect(exits).toEqual([]);
    expect(existsSync(alive)).toBe(false);
  });

  it('止めた後、終わりの合図を無視する子も含めて、全部いなくなったと確かめられる', async () => {
    const { child, messages, until } = run(`
      const { spawn } = require('node:child_process');
      const deaf = 'process.on("SIGTERM", () => {}); console.log("{}"); setInterval(() => {}, 1000)';
      spawn(process.execPath, ['-e', deaf], { stdio: 'inherit' });
      setInterval(() => {}, 1000);`);
    await until(() => messages.length > 0);
    const { pid = 0 } = child;
    const family = new Family(pid);
    child.stop();
    const gone = waitGone([family]);
    await pause(500);
    // 親が先に終わっても、子が残っている間は、いなくなったとしない
    expect(isGroupAlive(pid)).toBe(true);
    expect(await gone).toBe(true);
    expect(isGroupAlive(pid)).toBe(false);
  });

  it('コマンドが無いと、導入を確かめるよう伝える', async () => {
    const { exits, until } = run('', '/nonexistent/cli');
    await until(() => exits.length > 0);
    expect(exits[0]?.reason).toMatch(/見つからない/);
  });

  it('改行を付けずに終わっても、最後の1行を受け取る', async () => {
    const { messages, exits, until } = run(`process.stdout.write('{"last":1}')`);
    await until(() => exits.length > 0);
    expect(messages).toEqual([{ last: 1 }]);
  });
});

describe('Windowsでシェルに起動させた物', () => {
  it('シェルだけでなく、先の子まで、木ごと止める', async () => {
    const folder = temporaryDir();
    const [tool, log] = [join(folder, 'taskkill'), join(folder, 'log')];
    writeFileSync(tool, `#!/bin/sh\necho "$@" > ${log}\n`);
    chmodSync(tool, 0o755);
    const child = new LineProcess({
      ...{ command: 'cat', args: [], cwd: folder, shell: true },
      ...{ onMessage: () => undefined, onExit: () => undefined },
    });
    const { pid } = child;
    const platform = process.platform;
    vi.stubEnv('PATH', `${folder}:${process.env['PATH']}`);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    onTestFinished(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      vi.unstubAllEnvs();
    });
    child.stop();
    await vi.waitFor(() => expect(readFileSync(log, 'utf8')).toBe(`/pid ${pid} /T /F\n`));
  });
});
