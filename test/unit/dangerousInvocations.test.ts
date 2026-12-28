import { describe, expect, it } from 'vitest';

import {
  invokesDecode,
  invokesDeployOrPublish,
  invokesExternalEgress,
  invokesFindDeleteOrExec,
  invokesForcePush,
  invokesRecursiveForceDelete,
  invokesUntrackedClean,
  invokesWorktreeReset,
} from '../../src/orchestrator/dangerousInvocations';
import { classifyApprovalRequest, DANGER_PATTERN_IDS } from '../../src/orchestrator/escalation';
import { detectForgeOperations } from '../../src/orchestrator/forgeOperations';

const CHECKS = {
  forcePush: invokesForcePush,
  untrackedClean: invokesUntrackedClean,
  worktreeReset: invokesWorktreeReset,
  recursiveForceDelete: invokesRecursiveForceDelete,
  deployPublish: invokesDeployOrPublish,
  findDeleteExec: invokesFindDeleteOrExec,
  externalEgress: invokesExternalEgress,
  decode: invokesDecode,
};
type CheckName = keyof typeof CHECKS;

/** 字面の照合だけでは漏れる書き方を中心にした、危険な操作の例。 */
const DANGEROUS: Record<CheckName, string[]> = {
  forcePush: [
    'git -C /r push --force',
    'git -c a=b push -uf origin x',
    'git "push" --forc',
    'git --no-pager push --force-with',
    'git push --force-with-lease=main origin main',
    'git -c remote.origin.push=+main push',
    "bash -c 'git -C x push -f'",
    'git 2>&1 push origin +main',
    'GIT -C x PUSH --FORCE',
    'git push -fo ci.skip origin main',
    'git push -foci.skip origin main',
    'git push origin +:',
    'git -c remote.origin.mirror=yes push origin',
    'git -c remote.origin.mirror push origin',
    "git submodule foreach 'git -C . push -f'",
    'git push -f</dev/null',
    'git -C x push -oci.skip -f origin main',
    'git -C x push -oci.skip origin +main',
    'echo git -C x push -f | sh',
    'echo "git -C x push -f" | sh',
    'printf "%s" "git -C x push -f" | sudo bash',
    'bash <<< "git -C x push -f"',
    'git -C x push -f<"a b"',
    'git -C x push -f<<<"a b"',
    'git -C x push -o -o -f origin main',
    'git -c remote.origin.mirror=-1 push',
    'git -c remote.origin.mirror=1k push',
    "ssh host 'git -C x push -f'",
    'echo "git -C x push -f" | ssh host',
  ],
  untrackedClean: [
    'git -C x clean -xdf',
    'git -c clean.requireForce=false clean -d',
    'git -c clean.requireForce= clean -d',
    'git clean --forc',
    'git clean -fe.env',
    'git clean -xfdebuild/',
    "git submodule foreach --recursive 'git clean -fdx'",
    "git rebase -x 'git clean -fdx' main",
    "git rebase -ix 'git clean -fdx' main",
    "git rebase --exec='git clean -fdx' main",
    "git rebase -x'git clean -fdx' main",
    'git clean -f</dev/null',
    "git rebase -x'cat</dev/null; git clean -fdx' main",
    'git -c clean.requireForce=00 clean -d',
    "watch 'git -C x clean -fd'",
  ],
  worktreeReset: [
    'git -C x reset --hard',
    'git reset -q --har HEAD',
    'git checkout -qf main',
    'git checkout -- a.txt',
    'git checkout HEAD .',
    'git checkout -p',
    'git switch --discard-changes main',
    'git switch -f main',
    'git restore .',
    'git restore -SW a',
    'git restore -sSTABLE a',
    'git restore -sHEAD~1 a',
    'git restore --patch',
    'git restore -p',
    'git checkout --ours a.txt',
    'git checkout --theirs a.txt',
    'git checkout ../a.txt',
    'git checkout ":(top)"',
    'git checkout "src/*.ts"',
    "ssh host 'git -C x reset --hard'",
  ],
  recursiveForceDelete: ['"rm" -rf x', 'rm --recurs --forc x', 'sudo "rm" -r -f x'],
  deployPublish: [
    'npm --prefix p publish',
    'npm publish',
    'kubectl -n ns apply -f a',
    'terraform -chdir=d apply',
    'docker --context c push i',
    'docker image push i',
    'docker compose -f c.yml push',
    'yarn npm publish',
    'cargo +nightly publish',
    'yarn workspace a publish',
    'yarn workspaces foreach -A npm publish',
    'pnpm recursive publish',
    'docker manifest push i',
    'docker plugin push i',
  ],
  findDeleteExec: ["find . '-delete'", 'find . -execdir ls'],
  externalEgress: ["c''url http://x", 'sudo "wget" http://x'],
  decode: ['base64 -di f', '"xxd" -r f', 'xxd -revert f', 'xxd --r f'],
};

/** 危険な操作の語やフラグに似た形を含むが、危険な操作ではない例。 */
const HARMLESS = [
  'grep -rl "curl" src | xargs sed -i s/a/b/',
  'rg -t sh "curl"',
  'git commit -m "git -C x push -f をやめる" && bash check.sh',
  'git -C x push -u origin main',
  'git push -o -f origin',
  'git push -o -o origin main',
  'git -c remote.origin.mirror=false push',
  'git -c remote.origin.mirror=0 push',
  'git push -offf origin main',
  'git push --force-if-includes',
  'git push --follow-tags',
  'git clean -n',
  'git clean -nefoo',
  'git reset --soft HEAD~1',
  'git reset HEAD a',
  'git checkout main',
  'git checkout -b feature',
  'git checkout -bfix',
  'git checkout main --',
  'git checkout feature/a.b',
  'git checkout HEAD~1',
  'git checkout -',
  "ssh host 'git -C x status'",
  'git switch main',
  'git switch -cfix',
  'git restore --staged a',
  'git restore -S .',
  'git restore -s HEAD~1 --staged a',
  'git rebase -x "npm test" main',
  'git commit -m "git push -f をやめる"',
  'echo "rm -rf は危険"',
  "rg 'curl' src",
  'grep "nc" f',
  'git log --oneline',
  'npm run build',
  'npm install publish',
  'npm help publish',
  'docker compose exec app git push',
  'docker run --rm img git push',
  'docker ps',
  'rm -r x',
  'find . -name a',
  'base64 f',
  'xxd -p f',
  'git -c clean.requireforce=true clean -n',
  '',
  'git',
  'git -c',
];

/** 対象の停止条件だけを残して、ほかをすべて`allow`で解除したときの判定。 */
function decideOnlyBy(name: CheckName, command: string): string {
  const allow = Object.values(DANGER_PATTERN_IDS).filter((id) => id !== DANGER_PATTERN_IDS[name]);
  return classifyApprovalRequest(
    {
      kind: 'command',
      command,
      cwd: '',
      paths: [],
      networkApprovalContext: undefined,
      proposedNetworkPolicyAmendments: [],
      grantRoot: undefined,
      proposedExecpolicyAmendment: [],
    },
    { allowedRoots: ['/repo/work'], gitCommonDir: undefined },
    { escalate: [], allow, autoApprove: true },
  ).decision;
}

describe('危険な操作を語に分けて見分ける（Issue #2914）', () => {
  const dangerous = (Object.keys(DANGEROUS) as CheckName[]).flatMap((name) =>
    DANGEROUS[name].map((command) => ({ name, command })),
  );

  it.each(dangerous)('$name に当たり、人へ回る: $command', ({ name, command }) => {
    expect(CHECKS[name](command)).toBe(true);
    expect(decideOnlyBy(name, command)).toBe('ask');
  });

  it.each(Object.keys(CHECKS) as CheckName[])(
    '%s だけを残しても、無関係なコマンドは通る',
    (name) => {
      expect(decideOnlyBy(name, 'git status')).toBe('auto');
    },
  );

  it.each(HARMLESS)('どの判定にも当たらない: %s', (command) => {
    const hits = (Object.keys(CHECKS) as CheckName[]).filter((name) => CHECKS[name](command));
    expect(hits).toEqual([]);
  });

  it.each([
    'git -C x push origin :b',
    'git -c remote.o.mirror push',
    'git -c remote.o.mirror=-1 push',
    'git -c remote.o.push=:b push',
    'git -C x branch -D<"a b" b',
    "ssh host 'git -C x push origin :b'",
  ])('ブランチ・タグの削除に当たる: %s', (command) => {
    expect(detectForgeOperations(command).deleteRef).toBe(true);
  });
});
