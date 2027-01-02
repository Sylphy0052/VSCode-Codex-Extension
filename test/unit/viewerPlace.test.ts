import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { findForBrowser, findToCopy } from '../../src/core/viewer/browse';
import { isElsewhere, readPlace } from '../../src/core/viewer/place';
import { onPlatform, temporaryDir } from './helpers';

let work: string;
beforeEach(() => {
  work = temporaryDir();
});
const base = (cwd = work, isWsl = true) => ({ cwd, isWsl });
function write(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '<p>資料</p>');
  return path;
}
/** 作業場とも一時フォルダーとも別の場所。 */
function outsideDir(): string {
  const dir = mkdtempSync(join(homedir(), '.as-outside-'));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  return dir;
}

describe('書いてある場所の読み方', () => {
  it.each([
    ['C:\\報告\\a b.html', '/mnt/c/報告/a b.html'],
    ['d:/out/a.html', '/mnt/d/out/a.html'],
    ['C:%5Cout%5Ca.html', '/mnt/c/out/a.html'],
    ['~/out/a.html', join(homedir(), 'out/a.html')],
    ['\\\\wsl.localhost\\Ubuntu\\home\\me\\a.html', '/home/me/a.html'],
    ['/work/%E5%A0%B1%E5%91%8A.html#risk', '/work/報告.html'],
    ['/work/100%.html', '/work/100%.html'],
    ['file:///work/a%20b.html', '/work/a b.html'],
  ])('%s', (written, path) => {
    expect(readPlace(written, base('/work'))).toEqual({ path });
  });

  it('WSLでなければ、Windowsのドライブの場所を直さない', () => {
    expect(readPlace('C:\\a.html', base('/work', false))?.path).toBe('/work/C:\\a.html');
  });

  it('`%20`を名前にそのまま含むファイルがあれば、そちらを先に読む', () => {
    expect(readPlace('a%20b.html', base())?.path).toBe(join(work, 'a b.html'));
    write(join(work, 'a%20b.html'));
    expect(readPlace('a%20b.html', base())?.path).toBe(join(work, 'a%20b.html'));
  });

  it.each(['command:workbench.action.quit', 'javascript:alert(1)', '#risk', ''])(
    'ファイルの場所でない物は読まない: %s',
    (written) => expect(readPlace(written, base())).toBeUndefined(),
  );

  it('起点が無ければ、file:の場所だけを読む', () => {
    const nowhere = { cwd: undefined, isWsl: true };
    expect(readPlace('a.html', nowhere)).toBeUndefined();
    expect(readPlace('file:///work/a.ts#L3', nowhere)).toEqual({ path: '/work/a.ts', line: 3 });
  });
});

const ELSEWHERE = [
  '//srv/share/a.html',
  '\\\\srv\\share\\a.html',
  '/\\srv/share/a.html',
  '%5C%5Csrv%5Cshare%5Ca.html',
  'file://srv/share/a.html',
  'file:////srv/share/a.html',
];

describe('ほかの機械の場所', () => {
  it.each(ELSEWHERE)('%s', (written) => {
    expect(isElsewhere(written, base())).toBe(true);
    onPlatform('win32');
    expect(isElsewhere(written, base('C:\\work', false))).toBe(true);
  });

  it('WSLの中の場所は、Windowsの書き方でも、この機械の物として扱う', () => {
    expect(isElsewhere('\\\\wsl.localhost\\Ubuntu\\home\\me\\a.html', base())).toBe(false);
    expect(isElsewhere('\\\\wsl$\\Ubuntu\\home\\me\\a.html', base())).toBe(false);
  });

  it('Windowsの作業場が共有フォルダーにあれば、その中だけを通す', () => {
    onPlatform('win32');
    const shared = base('\\\\srv\\share\\work', false);
    for (const own of ['out\\a.html', '\\\\srv\\share\\work\\a.html', '//srv/share/work/a.html']) {
      expect(isElsewhere(own, shared), own).toBe(false);
    }
    const others = [
      ...['\\\\srv\\share\\other\\a.html', '..\\other\\a.html', '\\a.html'],
      '\\\\srv\\share\\work\\..\\other\\a.html',
      '..%5Cother%5Ca.html',
    ];
    for (const other of others) expect(isElsewhere(other, shared), other).toBe(true);
  });
});

describe('ブラウザーで開く資料', () => {
  it('作業場の中も外も、書いてあるとおりの場所なら開く', () => {
    const inside = write(join(work, 'out/a.html'));
    const outside = write(join(outsideDir(), '報告 1.HTM'));
    expect(findForBrowser('out/a.html#risk', base())).toEqual({ path: inside });
    expect(findForBrowser(outside, base())).toEqual({ path: outside });
  });

  it('作業場の中に見えて外を指すリンクは、本当の場所を見せて断る', () => {
    const outside = outsideDir();
    const real = write(join(outside, 'x.html'));
    symlinkSync(real, join(work, 'link.html'));
    symlinkSync(outside, join(work, 'folder'));
    for (const written of ['link.html', 'folder/x.html', join(work, 'link.html')]) {
      const refusal = expect.stringContaining(real);
      expect(findForBrowser(written, base()), written).toEqual({ refusal });
    }
  });

  it('作業場と一時フォルダーの中どうしのリンクと、作業場がリンクのときの資料は開く', () => {
    const real = write(join(work, 'real.html'));
    symlinkSync(real, join(work, 'inner.html'));
    expect(findForBrowser('inner.html', base())).toEqual({ path: real });

    const project = outsideDir();
    const report = write(join(project, 'report.html'));
    symlinkSync(real, join(project, 'temporary.html'));
    expect(findForBrowser('temporary.html', base(project))).toEqual({ path: real });

    const alias = `${project}-alias`;
    symlinkSync(project, alias);
    onTestFinished(() => rmSync(alias));
    expect(findForBrowser('report.html', base(alias))).toEqual({ path: report });
    expect(findForBrowser(report, base(alias))).toEqual({ path: report });
  });

  it('一時フォルダーの設定を変えていても、`/tmp`へ向かうリンクは開く', () => {
    const project = outsideDir();
    vi.stubEnv('TMPDIR', outsideDir());
    onTestFinished(() => void vi.unstubAllEnvs());
    const shared = mkdtempSync('/tmp/as-shared-');
    onTestFinished(() => rmSync(shared, { recursive: true }));
    const real = write(join(shared, 'a.html'));
    symlinkSync(real, join(project, 'link.html'));
    expect(findForBrowser('link.html', base(project))).toEqual({ path: real });
  });

  it('大文字と小文字の綴りを変えて書いても、外を指すリンクを断る', () => {
    const real = write(join(outsideDir(), 'x.html'));
    // 区別する置き場所では別のフォルダーになるので、作業場の綴りのほうを変える
    symlinkSync(real, join(work, 'link.html'));
    const other = join(dirname(work), basename(work).toUpperCase());
    expect(findForBrowser(join(work, 'link.html'), base(other))).toHaveProperty('refusal');
  });

  it('大文字だけが違う別のフォルダーの、リンクでない資料は開く', () => {
    const parent = outsideDir();
    mkdirSync(join(parent, 'repo'));
    const other = write(join(parent, 'REPO/a.html'));
    expect(findForBrowser(other, base(join(parent, 'repo')))).toEqual({ path: other });
  });

  it('濁点の書き方を変えて書いても、外を指すリンクを断る', () => {
    const project = join(outsideDir(), 'が');
    const real = write(join(outsideDir(), 'x.html'));
    mkdirSync(project);
    symlinkSync(real, join(project, 'link.html'));
    const other = project.normalize('NFD');
    expect(findForBrowser(join(project, 'link.html'), base(other))).toHaveProperty('refusal');
    // macOSは`ſ`と`s`も同じ字として扱う
    const long = join(outsideDir(), 'projects');
    mkdirSync(long);
    symlinkSync(real, join(long, 'link.html'));
    const old = long.replace(/s$/, 'ſ');
    expect(findForBrowser(join(long, 'link.html'), base(old))).toHaveProperty('refusal');
  });

  it('改行や見えない文字が、`%`を戻した後や、リンクの先に出てきたら断る', () => {
    const refusal = { refusal: expect.stringContaining('見えない文字') };
    const broken = write(join(work, 'a\nb.html'));
    symlinkSync(broken, join(work, 'link.html'));
    for (const written of ['a%0Ab.html', 'link.html']) {
      expect(findForBrowser(written, base()), written).toEqual(refusal);
      expect(findToCopy(written, base()), written).toEqual(refusal);
    }
    // 断る理由に、本当の場所として出さない
    const outside = write(join(outsideDir(), 'a\u202elmth.html'));
    symlinkSync(outside, join(work, 'turned.html'));
    expect(findForBrowser('turned.html', base())).toEqual(refusal);
    expect(findForBrowser('none%0Ax.html', base())).toEqual(refusal);
    expect(findToCopy('none%0Aecho%20x.html', base())).toEqual(refusal);
    expect(findToCopy('none%E2%80%AE.html', base())).toEqual(refusal);
  });

  it('作業場がリンクのとき、実体の書き方をした外へ出るリンクも断る', () => {
    const project = outsideDir();
    const real = write(join(outsideDir(), 'x.html'));
    symlinkSync(real, join(project, 'link.html'));
    const alias = join(work, 'alias');
    symlinkSync(project, alias);
    expect(findForBrowser(join(project, 'link.html'), base(alias))).toHaveProperty('refusal');
  });

  it('無いファイル、フォルダー、HTMLでない物、HTMLでない物へのリンクは断る', () => {
    mkdirSync(join(work, 'dir.html'));
    write(join(work, 'a.txt'));
    symlinkSync(join(work, 'a.txt'), join(work, 'text.html'));
    expect(findForBrowser('none.html', base())).toEqual({
      refusal: expect.stringContaining('ファイルが無い'),
    });
    for (const written of ['dir.html', 'a.txt', 'text.html']) {
      const refusal = expect.stringContaining('HTMLのファイルだけ');
      expect(findForBrowser(written, base()), written).toEqual({ refusal });
    }
  });

  it.each(ELSEWHERE)(
    'ほかの機械の場所は、同じ名前のファイルがここにあっても断る: %s',
    (written) => {
      // Linuxでは`//srv/…`が`/srv/…`と同じ場所になる。有無によらず同じ理由なら、場所を見ていない
      expect(findForBrowser(written, base())).toEqual({
        refusal: 'ほかの機械の資料は、ブラウザーで開けない',
      });
      write(join(work, written));
      expect(findForBrowser(written, base())).toEqual({
        refusal: 'ほかの機械の資料は、ブラウザーで開けない',
      });
    },
  );
});

describe('写す場所', () => {
  it('ファイルがあればたどった先、無ければ解決した場所を、節を外して写す', () => {
    const real = write(join(outsideDir(), 'x.html'));
    symlinkSync(real, join(work, 'link.html'));
    expect(findToCopy('link.html#risk', base())).toEqual({ path: real, isLocal: true });
    expect(findToCopy('none.html#risk', base())).toEqual({
      path: join(work, 'none.html'),
      isLocal: true,
    });
  });

  it.each(ELSEWHERE)('ほかの機械の場所は、書いてある文のまま写す: %s', (written) => {
    expect(findToCopy(`${written}#risk`, base())).toEqual({ path: written, isLocal: false });
  });
});
