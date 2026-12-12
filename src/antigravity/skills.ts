import { homedir } from 'node:os';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import {
  BUNDLED_SKILLS_PLUGIN,
  extensionPluginRoots,
  USER_SKILLS_PLUGIN,
  UserSkillStore,
} from '../provider/extensionSkills';

interface SkillItem extends vscode.QuickPickItem {
  root: string;
  name: string;
}

// Webviewからパスや本文の指定を受けず、拡張が管理する2種類のルートだけを使う。
export async function pickSkill(bundledRoot: string): Promise<string | undefined> {
  const items: SkillItem[] = [];
  for (const root of extensionPluginRoots()) {
    const bundled = root === bundledRoot;
    const prefix = bundled ? BUNDLED_SKILLS_PLUGIN : USER_SKILLS_PLUGIN;
    for (const name of await new UserSkillStore(root).list()) {
      items.push({
        root,
        name,
        label: prefix + ':' + name,
        description: bundled ? '同梱' : '画面から追加',
      });
    }
  }
  if (!items.length)
    throw new Error(
      '拡張機能のSkillがありません。設定で同梱Skillを有効にするか、Skillを追加してください。',
    );
  const item = await vscode.window.showQuickPick(items, {
    title: '拡張機能のSkillを入力欄に挿入',
    placeHolder: '送信すると選んだSKILL.mdの内容がAntigravityに渡ります。参照先は含みません。',
  });
  if (!item) return;
  if (!extensionPluginRoots().includes(item.root))
    throw new Error('Skillの設定が変更されました。選び直してください。');
  const dir = join(item.root, 'skills');
  const folder = join(dir, item.name);
  const content = await readInstruction([item.root, dir, folder], 'SKILL.md');
  return [
    '以下のSkillを今回の依頼に使用してください。必要な参照先やツールが使えない場合は知らせてください。',
    '【' + item.label + '】',
    content,
    '【Skillの終わり】',
    '',
  ].join('\n');
}

// 個人ディレクトリは候補の表示だけに使い、選択前に本文を読み込まない。
export async function pickPersonalInstruction() {
  const source = await vscode.window.showQuickPick(
    [
      { label: 'Codexの個人規約', folder: '.codex', file: 'AGENTS.md' },
      { label: 'Claude Codeの個人規約', folder: '.claude', file: 'CLAUDE.md' },
      { label: 'Codexの個人Skill', folder: '.codex', file: 'SKILL.md' },
      { label: 'Claude Codeの個人Skill', folder: '.claude', file: 'SKILL.md' },
    ],
    {
      title: '個人規約・Skillを下書きに挿入',
      placeHolder:
        '送信した本文はAntigravityに渡ります。個人情報や不要な指示は送信前に取り除いてください。',
    },
  );
  if (!source) return;
  const root = join(homedir(), source.folder);
  const personal = source.file === 'SKILL.md';
  let label = source.label;
  const dirs = [root];
  if (personal) {
    const names = await new UserSkillStore(root).list();
    if (!names.length) throw new Error('利用できる個人Skillがありません。');
    const name = await vscode.window.showQuickPick(names, { title: label + 'を選択' });
    if (!name) return;
    label += ' ' + name;
    dirs.push(join(root, 'skills'), join(root, 'skills', name));
  }
  const text = await readInstruction(dirs, source.file);
  return [
    '以下は今回の依頼に適用する' + label + 'です。参照先ファイルは含みません。',
    text,
    '【' + label + 'の終わり】',
    '',
  ].join('\n');
}

async function readInstruction(dirs: string[], name: string) {
  const path = join(dirs[dirs.length - 1]!, name);
  for (const parent of dirs) {
    if (!(await lstat(parent)).isDirectory())
      throw new Error('Skillのフォルダーを確認してください。');
  }
  const file = await lstat(path);
  if (!file.isFile() || file.size > 256 * 1024)
    throw new Error('256KB以下の通常のファイルを選んでください。');
  const content = (await readFile(path, 'utf8')).trim();
  if (!content || content.includes('\0')) throw new Error('ファイルの本文を読み取れません。');
  return content;
}
