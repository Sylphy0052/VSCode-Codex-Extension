/**
 * 公開の確かめを、本物のgitで試す場所。
 *
 * 相手は手元のbareだけで、`git@lab.example:持ち主/名前.git`への接続を、偽の`ssh`が手元へつなぐ。
 * `gh`と`glab`も偽物で、置いた答えを返し、渡された引数を残す。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { vi } from 'vitest';
import type { Allowed } from '../../src/core/publish/allowed';
import { Publishing } from '../../src/core/publish/publishing';
import { review, type Action, type Verdict } from '../../src/core/review/review';
import { temporaryDir } from './helpers';

const SSH = `#!/bin/sh
echo "$*" >> "$LAB/ssh.log"
for last; do :; done
cd "$LAB/remotes" && eval "$last"
`;
const FORGE = `#!/bin/sh
echo "$*" >> "$LAB/$(basename "$0").log"
cat "$LAB/$(basename "$0")/$1-$2.json"
`;

export const REPOSITORY = 'lab.example/me/app';
export const ALLOWED: Allowed = {
  ...{ repository: REPOSITORY, allow: ['push', 'create', 'merge'] },
  ...{ mergeInto: ['main'], pushTo: [] },
};

/** そのプロセスが、まだ動いているか。 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class Lab {
  readonly root = temporaryDir();
  /** 作業場所。`feat/x`にいて、`main`は相手と同じ。 */
  readonly work = join(this.root, 'work');
  allowed: Allowed[] = [ALLOWED];
  readonly publishing = new Publishing(() => this.allowed);

  constructor() {
    for (const [name, script] of Object.entries({ ssh: SSH, gh: FORGE, glab: FORGE })) {
      this.write(join(this.root, 'bin', name), script, 0o755);
    }
    vi.stubEnv('LAB', this.root);
    vi.stubEnv('HOME', this.root);
    vi.stubEnv('XDG_CONFIG_HOME', join(this.root, 'none'));
    vi.stubEnv('PATH', `${join(this.root, 'bin')}${delimiter}${process.env['PATH'] ?? ''}`);
    for (const name of Object.keys(process.env)) {
      if (/^(?:GIT_|GH_|GITLAB_|GLAB_)/.test(name)) vi.stubEnv(name, undefined);
    }
    this.write(
      join(this.root, '.gitconfig'),
      '[user]\nname = t\nemail = t@example.com\n[init]\ndefaultBranch = main\n',
    );
    this.bare('me/app');
    mkdirSync(this.work);
    this.git('init', '-q');
    this.commit('a.txt', 'first\n');
    this.git('remote', 'add', 'origin', 'git@lab.example:me/app.git');
    this.git('push', '-q', 'origin', 'main');
    this.git('switch', '-q', '-c', 'feat/x');
    this.commit('b.txt', 'second\n');
  }

  private write(path: string, text: string, mode = 0o644): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
  }

  /** 相手のリポジトリを作る。 */
  bare(name: string): string {
    const path = join(this.root, 'remotes', `${name}.git`);
    execFileSync('git', ['init', '-q', '--bare', path]);
    return path;
  }

  gitIn(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  }
  git(...args: string[]): string {
    return this.gitIn(this.work, ...args);
  }

  file(path: string, text: string | Buffer): void {
    mkdirSync(dirname(join(this.work, path)), { recursive: true });
    writeFileSync(join(this.work, path), text);
  }
  commit(path: string, text: string | Buffer, message = `add ${path}`): string {
    this.file(path, text);
    this.git('add', '-A');
    this.git('commit', '-q', '-m', message);
    return this.git('rev-parse', 'HEAD');
  }

  /** 別の場所から、相手の`main`を進める。 */
  advance(count = 1): void {
    const other = join(this.root, 'other');
    if (!existsSync(other)) {
      execFileSync('git', ['clone', '-q', join(this.root, 'remotes/me/app.git'), other]);
    }
    for (let i = 0; i < count; i += 1) {
      this.gitIn(other, 'commit', '-q', '--allow-empty', '-m', `other ${i}`);
    }
    this.gitIn(other, 'push', '-q', 'origin', 'main');
  }

  /** 偽のghかglabが返す答え。名前は`repo-view`など。 */
  says(tool: 'gh' | 'glab', name: string, value: unknown): void {
    this.write(join(this.root, tool, `${name}.json`), JSON.stringify(value));
  }
  /** 偽の道具に渡った引数。 */
  calls(tool: 'ssh' | 'gh' | 'glab'): string[] {
    const path = join(this.root, `${tool}.log`);
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
  }
  /** 偽の道具を、答えずに眠る物にする。動いた数だけ、止まるべきプロセスの番号を残す。 */
  stall(tool: 'ssh' | 'gh' | 'glab', who: '$$' | '$PPID', when = ''): void {
    const path = join(this.root, 'bin', tool);
    const rest = when === '' ? '' : readFileSync(path, 'utf8').replace(/^#!.*\n/, '');
    const sleep = `echo ${who} >> "$LAB/stalled"; exec sleep 30`;
    const body = when === '' ? sleep : `case "$1" in ${when}) ${sleep};; esac\n${rest}`;
    this.write(path, `#!/bin/sh\n${body}\n`, 0o755);
  }
  /** 偽の道具の1つの操作を、ほかの操作が眠り始めてから失敗する物にする。 */
  failLate(tool: 'gh' | 'glab', when: string): void {
    const path = join(this.root, 'bin', tool);
    const rest = readFileSync(path, 'utf8').replace(/^#!.*\n/, '');
    const fail = 'while ! [ -s "$LAB/stalled" ]; do sleep 0.02; done; exit 1';
    this.write(path, `#!/bin/sh\ncase "$1" in ${when}) ${fail};; esac\n${rest}`, 0o755);
  }
  stalled(): number[] {
    const path = join(this.root, 'stalled');
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(Number) : [];
  }
  forget(tool: 'ssh' | 'gh' | 'glab'): void {
    writeFileSync(join(this.root, `${tool}.log`), '');
  }

  /** 審査に掛け、確かめる手が付いていれば確かめる。 */
  decide(
    command: string,
    at = this.work,
    doubt?: string,
    signal = new AbortController().signal,
  ): Promise<Verdict> {
    const action: Action = { kind: 'command', command, isContained: false };
    const verdict = this.publishing.offer(action, review(action, at, false, doubt), at);
    return verdict.how === 'ask' && verdict.confirm !== undefined
      ? verdict.confirm(signal)
      : Promise.resolve(verdict);
  }
}
