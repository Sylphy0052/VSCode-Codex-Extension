import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parseTree,
  type Node,
  type ParseError,
} from 'jsonc-parser/lib/esm/main.js';
import * as vscode from 'vscode';
import { record, str, type Fields } from './acp';

type Scope = 'user' | 'workspace';
const changed =
  '作業フォルダーまたはMCP設定が変わりました。一覧を更新し、もう一度操作してください。';
const invalid = 'MCP設定を読み込めません。ファイルの形式と重複したキーを確認してください。';

// シンボリックリンクを経由して別の設定を読み書きしない。新規作成時は既存の親も確認する。
async function configPath(cwd: string, scope: Scope, home = homedir()) {
  const root = await realpath(scope === 'user' ? home : cwd);
  const parts = scope === 'user' ? ['.gemini', 'config'] : ['.agents'];
  let parent = root;
  for (const part of parts) {
    parent = join(parent, part);
    try {
      if (!(await lstat(parent)).isDirectory()) throw new Error(invalid);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return join(parent, 'mcp_config.json');
}

function checkObject(node: Node) {
  if (node.type !== 'object') throw new Error(invalid);
  const names = (node.children ?? []).map((property) => property.children?.[0]?.value);
  if (new Set(names).size !== names.length) throw new Error(invalid);
}

async function snapshot(cwd: string, scope: Scope, home?: string) {
  const path = await configPath(cwd, scope, home);
  let text = '{}';
  let exists = false;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error(invalid);
    text = await readFile(path, 'utf8');
    exists = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const errors: ParseError[] = [];
  // agyは未設定のユーザー用ファイルを0バイトで作る。編集位置と競合の照合には原文を使う。
  const tree = parseTree(text.trim() ? text : '{}', errors, { disallowComments: true });
  if (!tree || errors.length) throw new Error(invalid);
  checkObject(tree);
  const servers = findNodeAtLocation(tree, ['mcpServers']);
  if (servers) checkObject(servers);
  const revision = createHash('sha256')
    .update(JSON.stringify([path, exists, text]))
    .digest('hex');
  const fingerprints = new Map<string, string>();
  const items = (servers?.children ?? []).map((property) => {
    const name: unknown = property.children?.[0]?.value;
    const entry = property.children?.[1];
    if (typeof name !== 'string' || !entry) throw new Error(invalid);
    checkObject(entry);
    const disabled = findNodeAtLocation(entry, ['disabled']);
    if (disabled && disabled.type !== 'boolean') throw new Error(invalid);
    fingerprints.set(
      name,
      createHash('sha256')
        .update(scope)
        .update(text.slice(entry.offset, entry.offset + entry.length))
        .digest('hex'),
    );
    return {
      name,
      scope,
      revision,
      enabled: disabled?.value !== true,
      connection: simpleConnection(entry),
    };
  });
  return { path, exists, text, tree, revision, items, fingerprints };
}

// 設定本文には環境変数や認証ヘッダーを含むためホスト内に留める。
async function readScope(cwd: string, scope: Scope, home?: string) {
  try {
    const { items, fingerprints } = await snapshot(cwd, scope, home);
    return { items, fingerprints };
  } catch {
    const label = scope === 'user' ? 'ユーザー' : 'ワークスペース';
    return {
      items: [{ error: label + 'のMCP設定を読み込めません。mcp_config.jsonを確認してください。' }],
      fingerprints: undefined,
    };
  }
}

type CallResult = { at: number; status: 'completed' | 'failed' };

// 会話ごとに開始と終了を照合する。引数、ツール出力、履歴再生は記録しない。
export class McpActivity {
  private readonly calls = new Map<string, string>();
  readonly latest = new Map<string, CallResult>();

  private configs = new Map<string, string>();

  async captureSettings(cwd: string) {
    this.configs = (await readSettings(cwd)).configs;
  }

  result(name: string, fingerprint: string) {
    return this.configs.get(name) === fingerprint ? this.latest.get(name) : undefined;
  }

  update(u: Fields) {
    const id = str(u.toolCallId);
    if (!id) return false;
    if (u.sessionUpdate === 'tool_call') {
      const name = str(record(u.args).ServerName) || str(record(u.rawInput).ServerName);
      if (u.name === 'call_mcp_tool' && name) this.calls.set(id, name);
      else this.calls.delete(id);
    } else if (u.sessionUpdate !== 'tool_call_update') return false;
    const name = this.calls.get(id);
    if (!name) return false;
    if (u.status === 'cancelled') this.calls.delete(id);
    if (u.status !== 'completed' && u.status !== 'failed') return false;
    this.calls.delete(id);
    this.latest.set(name, { at: Date.now(), status: u.status });
    return true;
  }

  endTurn() {
    this.calls.clear();
  }
}

// 両方の設定を読めて、名前から設定を一意に特定できるサーバーだけ照合する。
async function readSettings(cwd: string, home: string | null = homedir()) {
  const [user, workspace] = await Promise.all([
    home === null
      ? { items: [], fingerprints: new Map<string, string>() }
      : readScope(cwd, 'user', home),
    readScope(cwd, 'workspace'),
  ]);
  const items = [...user.items, ...workspace.items];
  const configs = new Map<string, string>();
  if (user.fingerprints && workspace.fingerprints) {
    for (const [name, fingerprint] of user.fingerprints)
      if (!workspace.fingerprints.has(name)) configs.set(name, fingerprint);
    for (const [name, fingerprint] of workspace.fingerprints)
      if (!user.fingerprints.has(name)) configs.set(name, fingerprint);
  }
  return { items, configs };
}

/** `home`はユーザー用の設定を読むHOME。`null`ならユーザー用の設定を読まない（Issue #2875）。 */
export async function sidebarMcp(cwd: string, activities: McpActivity[], home?: string | null) {
  const { items, configs } = await readSettings(cwd, home);
  return items.map((item) => {
    if ('error' in item) return item;
    const fingerprint = configs.get(item.name);
    if (!fingerprint) return item;
    let last: CallResult | undefined;
    for (const activity of activities) {
      const result = activity.result(item.name, fingerprint);
      if (result && (!last || result.at > last.at)) last = result;
    }
    return { ...item, last };
  });
}

async function newServer() {
  const name = await vscode.window.showInputBox({
    title: 'AntigravityのMCPサーバー名',
    validateInput: (value) =>
      /^[a-zA-Z0-9_.-]{1,128}$/.test(value)
        ? undefined
        : '英数字、ピリオド、ハイフン、下線で入力してください。',
  });
  if (!name) return;
  const type = await vscode.window.showQuickPick(['HTTP', 'stdio'], { title: '接続方法' });
  if (!type) return;
  const config = await connection(type);
  if (config) return { name, config: { ...config, disabled: true } };
}

async function connection(type: string) {
  if (type === 'HTTP') {
    const serverUrl = await vscode.window.showInputBox({
      title: 'MCPサーバーのURL（トークンなどの秘密情報は含めないでください）',
      placeHolder: 'https://example.com/mcp',
      validateInput: (value) => {
        if (URL.canParse(value)) {
          const url = new URL(value);
          if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return;
        }
        return '認証情報を含まないHTTPまたはHTTPSのURLを指定してください。';
      },
    });
    return serverUrl ? { serverUrl } : undefined;
  }
  const command = await vscode.window.showInputBox({
    title: 'MCPサーバーの実行ファイル（引数は次の画面）',
    validateInput: (value) => (value.trim() ? undefined : '実行ファイルを指定してください。'),
  });
  if (!command) return;
  const args = await inputArgs();
  return args && { command, args };
}

async function inputArgs() {
  const args: string[] = [];
  for (;;) {
    const value = await vscode.window.showInputBox({
      title: '引数' + (args.length + 1) + '（空欄で完了、Escで変更を取り消す）',
      prompt: '引数を1つずつ入力してください。秘密情報は含めないでください。',
      placeHolder: args.length ? '次の引数' : '引数なしの場合はEnter',
    });
    if (value === undefined) return;
    if (!value) return args;
    args.push(value);
  }
}

// ヘッダーや環境変数を新しい接続先へ引き継がない。拡張項目があれば詳細編集だけを使う。
function simpleConnection(node: Node) {
  const keys = (node.children ?? []).map((entry) => entry.children?.[0]?.value);
  if (
    keys.every((key) => ['serverUrl', 'disabled'].includes(key)) &&
    findNodeAtLocation(node, ['serverUrl'])?.type === 'string'
  )
    return 'HTTP';
  const args = findNodeAtLocation(node, ['args']);
  if (
    keys.every((key) => ['command', 'args', 'disabled'].includes(key)) &&
    findNodeAtLocation(node, ['command'])?.type === 'string' &&
    (!args || (args.type === 'array' && args.children?.every((arg) => arg.type === 'string')))
  )
    return 'stdio';
  return undefined;
}

export async function changeSidebarMcp(
  cwd: string,
  message: Record<string, unknown>,
  current: () => boolean,
) {
  const action = message['action'];
  let scope = message['scope'];
  if (action === 'add') {
    const choice = await vscode.window.showQuickPick(
      [
        { label: 'ユーザー', description: 'すべての作業フォルダー', scope: 'user' },
        {
          label: 'ワークスペース',
          description: cwd,
          detail: 'CLIによっては読み込まれません。',
          scope: 'workspace',
        },
      ],
      { title: 'MCP設定の保存先' },
    );
    if (!choice) return;
    scope = choice.scope;
  }
  if (scope !== 'user' && scope !== 'workspace') return;
  const before = await snapshot(cwd, scope);
  const uri = vscode.Uri.file(before.path);
  let keys: string[];
  let value: unknown;
  let title: string;
  let button: string;
  if (action === 'add') {
    const server = await newServer();
    if (!server) return;
    if (before.items.some((item) => item.name === server.name))
      throw new Error('同名のMCPサーバーがあります。一覧から編集してください。');
    keys = ['mcpServers', server.name];
    value = server.config;
    button = '追加';
    title = '「' + server.name + '」を無効の状態で追加しますか？';
  } else {
    const item = before.items.find((row) => row.name === message['name']);
    if (!item || before.revision !== message['revision'] || !current()) throw new Error(changed);
    keys = ['mcpServers', item.name];
    if (action === 'edit') {
      const node = findNodeAtLocation(before.tree, keys);
      const doc = await vscode.workspace.openTextDocument(uri);
      if (!node || doc.getText() !== before.text || !current()) throw new Error(changed);
      await vscode.window.showTextDocument(doc, {
        selection: new vscode.Range(
          doc.positionAt(node.offset),
          doc.positionAt(node.offset + node.length),
        ),
      });
      return;
    }
    if (action === 'connection' || action === 'args') {
      if (!item.connection) throw new Error('追加の設定があるため「詳細設定」で編集してください。');
      if (action === 'args') {
        if (item.connection !== 'stdio') return;
        const args = await inputArgs();
        if (!args) return;
        keys.push('args');
        value = args;
        title =
          '「' + item.name + '」の引数をすべて置き換えますか？（変更後は' + args.length + '個）';
      } else {
        const config = await connection(item.connection);
        if (!config) return;
        value = { ...config, disabled: !item.enabled };
        title =
          '「' +
          item.name +
          '」の' +
          (item.connection === 'HTTP' ? 'URL' : '実行ファイルと引数') +
          'を置き換えますか？';
      }
      if (item.enabled)
        title += '有効なため、変更後の設定で外部コマンドの実行や接続が可能になります。';
      button = '変更';
    } else if (action === 'remove') {
      button = '削除';
      title = 'MCPサーバー「' + item.name + '」の設定を削除しますか？';
    } else if (action === 'toggle') {
      keys.push('disabled');
      value = item.enabled;
      button = item.enabled ? '無効化' : '有効化';
      title = '「' + item.name + '」を' + button + 'しますか？';
      if (!item.enabled)
        title += '有効にすると外部コマンドの実行やサーバーへの接続が可能になります。';
    } else return;
  }
  const confirmed = await vscode.window.showWarningMessage(
    title,
    { modal: true, detail: before.path },
    button,
  );
  if (confirmed !== button) return;
  if (!current() || (await snapshot(cwd, scope)).revision !== before.revision)
    throw new Error(changed);
  const edits = modify(before.text, keys, value, {
    formattingOptions: {
      insertSpaces: true,
      tabSize: 2,
      eol: before.text.includes('\r\n') ? '\r\n' : '\n',
    },
  });
  const next = applyEdits(before.text, edits);
  if (Buffer.byteLength(next) + 1 > 1024 * 1024) throw new Error('MCP設定が1MBを超えます。');
  if (!before.exists) {
    if (
      vscode.workspace.textDocuments.some(
        (doc) => doc.uri.toString() === uri.toString() && doc.isDirty,
      )
    )
      throw new Error(changed);
    await mkdir(dirname(before.path), { recursive: true, mode: 0o700 });
    if ((await configPath(cwd, scope)) !== before.path || !current()) throw new Error(changed);
    await writeFile(before.path, next + '\n', { flag: 'wx', mode: 0o600 });
    return;
  }
  // VS Codeの文書を通して保存し、未保存の変更や保存時の競合を上書きしない。
  const doc = await vscode.workspace.openTextDocument(uri);
  if (doc.isDirty || doc.getText() !== before.text || !current()) throw new Error(changed);
  const edit = new vscode.WorkspaceEdit();
  for (const { offset, length, content } of edits)
    edit.replace(
      uri,
      new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + length)),
      content,
    );
  if (!(await vscode.workspace.applyEdit(edit)) || doc.getText() !== next || !(await doc.save()))
    throw new Error('MCP設定を保存できません。編集中の内容を確認してください。');
}
