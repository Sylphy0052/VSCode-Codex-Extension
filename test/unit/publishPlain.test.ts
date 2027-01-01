/** 聞かずに通してよい、決めた書き方。外れる物は、利用者に聞く。 */
import { describe, expect, it } from 'vitest';
import { isPlain } from '../../src/core/publish/plain';

const PUSH = 'git push origin feat/x';

describe('決めた書き方', () => {
  it.each([
    PUSH,
    `cd ../app && ${PUSH} 2>&1 | tail -3; echo "exit=$?"`,
    `# 送る\n${PUSH} >/dev/null 2>&1 || echo \${PIPESTATUS[0]}`,
    `git -C "$HOME/app" push \\\n  -u origin 'feat/x'`,
    'git log --oneline @{u}..HEAD~1; [ -f a.txt ] && echo あり',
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
    // 閉じていない物
    ...["'a", '"a', '"$(cat a"', 'a\\'],
  ])('外れる: %j', (command) => {
    expect(isPlain(`${PUSH}; ${command}`)).toBe(false);
  });

  it('長い文でも、すぐに終わる', () => {
    const started = Date.now();
    isPlain(`echo "${'a\\"'.repeat(100_000)}"`);
    isPlain(`echo ${'a'.repeat(200_000)}(`);
    isPlain(`cat <<'EOF'\n${'x\n'.repeat(50_000)}`);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
