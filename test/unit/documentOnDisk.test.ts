import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { isSameOnDisk } from '../../src/view/documentOnDisk';

/** 文書とディスクの照合（Issue #2786）。 */
describe('isSameOnDisk', () => {
  const workspace = vscode.workspace as unknown as Record<string, unknown>;
  const original = { fs: workspace['fs'], decode: workspace['decode'] };
  let readFile: ReturnType<typeof vi.fn>;

  const documentOf = (text: string, encoding?: string): vscode.TextDocument =>
    ({
      uri: { fsPath: '/w/a.ts' },
      getText: () => text,
      ...(encoding === undefined ? {} : { encoding }),
    }) as unknown as vscode.TextDocument;

  beforeEach(() => {
    readFile = vi.fn();
    workspace['fs'] = { readFile };
    workspace['decode'] = undefined;
  });
  afterEach(() => {
    workspace['fs'] = original.fs;
    workspace['decode'] = original.decode;
  });

  it('外で変わり、文書へまだ反映されていなければ違うと判断する', async () => {
    readFile.mockResolvedValue(Buffer.from('new\n'));
    await expect(isSameOnDisk(documentOf('old\n'))).resolves.toBe(false);
  });

  it.each([
    ['同じ内容', 'a\nb\n', 'a\nb\n'],
    ['BOM付き', '\uFEFFa\n', 'a\n'],
    ['改行がCRLF', 'a\r\nb\r\n', 'a\r\nb\r\n'],
    ['改行が混在', 'a\r\nb\n', 'a\r\nb\r\n'],
  ])('%sなら同じと判断する', async (_, disk, text) => {
    readFile.mockResolvedValue(Buffer.from(disk));
    await expect(isSameOnDisk(documentOf(text))).resolves.toBe(true);
  });

  it('文書と同じ文字コードで読む', async () => {
    const bytes = Buffer.from([0x82, 0xa0]);
    readFile.mockResolvedValue(bytes);
    const decode = vi.fn().mockResolvedValue('あ');
    workspace['decode'] = decode;
    await expect(isSameOnDisk(documentOf('あ', 'shiftjis'))).resolves.toBe(true);
    expect(decode).toHaveBeenCalledWith(bytes, { encoding: 'shiftjis' });
  });

  it('文字コードを指定して読めない版では、UTF-8以外のファイルを文書だけの照合に任せる', async () => {
    readFile.mockResolvedValue(Buffer.from([0x82, 0xa0]));
    await expect(isSameOnDisk(documentOf('あ'))).resolves.toBe(true);
  });

  it('ファイルを読めなければ違うと判断する', async () => {
    readFile.mockRejectedValue(new Error('ENOENT'));
    await expect(isSameOnDisk(documentOf('a'))).resolves.toBe(false);
  });
});
