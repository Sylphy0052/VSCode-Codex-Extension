/** 聞かずに通してよい、決めた書き方。外れる物は、利用者に聞く。 */
import { describe, expect, it } from 'vitest';
import { isOnlyPublishing, readForm } from '../../src/core/publish/form';
import { isPlain } from '../../src/core/publish/plain';

const PUSH = 'git push origin feat/x';

describe('決めた書き方', () => {
  it.each([
    PUSH,
    `cd ../app && ${PUSH} 2>&1 | tail -3; echo "exit=$?"`,
    `# 送る\n${PUSH} >/dev/null 2>&1 || echo \${PIPESTATUS[0]}`,
    `git -C "$HOME/app" push \\\n  -u origin 'feat/x'`,
    'git rev-parse @{u} HEAD~1 && echo "$HOME あり $?"',
    `gh pr create --title '題 (1)' --body "$(cat <<'EOF'\nit's \`code\` $(x) "a"\n\nEOF\n)"`,
    `gh pr create --title a#1 --body-file - <<'EOF' | cat\n本文 $(x) 'a\nEOF`,
    'gh pr merge 1 --merge --match-head-commit "$(git rev-parse HEAD)" --body "$(cat /tmp/a.md)"',
    'grep -c "a\\"b$" a.txt < b.txt',
  ])('収まる: %s', (command) => {
    expect(isPlain(command)).toBe(true);
  });

  it.each([
    // 置換、括弧、まとめ書き、後ろで動かす物
    ...['echo `x`', 'echo "`x`"', 'echo $(x)', 'echo "$(x)"', '"$(cat a; x)"', '"$(cat $(x))"'],
    ...['cat <(x)', 'x < <(y)', '(x)', '{ x; }', 'x & y', 'x |& y', '! x', 'x; ;; y'],
    // 変数と、ファイル名へ広がる形
    ...['echo $X', 'echo "${X:-a}"', 'echo $((1))', 'ls *', 'ls a?', 'echo {a,b}', "echo $'a'"],
    // 人には空白か、何も無いように見える字
    ...['a\u00a0b', 'a\r# b', 'a\u3000b', 'a\u200bb', "echo 'a\u0007'", '# a\u001b[2K', '=x a'],
    // 本文の終わりが、シェルの版か書き方で変わる物
    ...["cat <<E'O'F\na\nEOF", 'cat <<EOF\n$(x)\nEOF', "cat <<'EOF'\nEOF)\nEOF"],
    ...["cat <<'EOF'\na", "cat <<-'EOF'\na\n\tEOF", 'cat <<<a'],
    ...[`"$(cat <<'EOF'\na\nEOF\nx)"`, `"$(cat <<EOF\n$(x)\nEOF\n)"`],
    // 数字が引数か、向け替えの番号かが、シェルで変わる物
    ...["x '7'>a", 'x 7>a', 'x 12>a', 'x a>b', 'x a<b', '[ a ]'],
    // 対話のzshは、ふだんはコメントを読まない
    ...['# a; x', '# a && x', '# $(x)'],
    // zshは、変数に続く`[`と`:`で中身を変える
    ...['echo "$HOME[1]"', 'echo "$HOME:h"', 'echo $?[1]', 'echo "${HOME}[1]"'],
    // 本文が2つ重なると、どちらが先かがシェルで違いうる
    `cat <<'A' "$(cat <<'B'\nb\nB\n)"\na\nA`,
    // 閉じていない物
    ...["'a", '"a', '"$(cat a"', 'a\\'],
  ])('外れる: %j', (command) => {
    expect(isPlain(`${PUSH}; ${command}`)).toBe(false);
  });

  it.each([
    [`${PUSH} 2>&1 | tail -3`, true],
    [`gh pr view 7; ${PUSH}`, true],
    ['echo a', false],
    [`npm test && ${PUSH}`, false],
    [`${PUSH}; ls *.txt`, false],
    [`git rev-parse HEAD; ${PUSH}`, true],
    [`git log -1; ${PUSH}`, false],
  ])('公開と、挙げた物だけで出来ているか: %s', (command, isOut) => {
    expect(isOnlyPublishing(command, process.cwd())).toBe(isOut);
  });

  it('bashと読み方がずれうる文は、形を読まない', () => {
    expect(() => readForm(`${PUSH}\u00a0x`, process.cwd())).toThrow(/区切りを読めない/);
  });

  it('長い文でも、すぐに終わる', () => {
    const started = Date.now();
    isPlain(`echo "${'a\\"'.repeat(100_000)}"`);
    isPlain(`echo ${'a'.repeat(200_000)}(`);
    isPlain(`cat <<'EOF'\n${'x\n'.repeat(50_000)}`);
    for (const unit of ['.a:', '[]', 'length:', 'a b:', '5:', '.a.b']) {
      isOnlyPublishing(`gh pr view -q '${unit.repeat(5_000)}!' && ${PUSH}`, process.cwd());
    }
    isOnlyPublishing(`${PUSH} | sed 's/${'a\\.'.repeat(20_000)}'`, process.cwd());
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
