// node claude.mjs <名前> <mode> <ask規則|-> <審査役> <返し方> <形,形> [user|agent|sandbox]
import { FORMS, judge, lines, prompt, report, setup, verdict } from './kit.mjs';

const [, , name, mode, ask, how, policy, forms, own] = process.argv;
const place = setup(name);
const hook = judge(place, how);
const handler = [{ matcher: 'Bash', hooks: [{ type: 'command', command: hook, timeout: 2 }] }];
const settings = {
  permissions: { ask: ask === '-' ? [] : ask.split(',') },
  hooks: { PreToolUse: handler, PermissionRequest: handler },
};
if (own === 'sandbox') {
  settings.sandbox = {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    excludedCommands: ['git push *', 'gh *', 'glab *'],
    network: {
      strictAllowlist: true,
      allowedDomains: ['registry.npmjs.org'],
      deniedDomains: ['github.com', '*.github.com', 'gitlab.com'],
    },
  };
}
const [asked, ran, note, uses] = [[], [], [], new Map()];
const args = [
  '--print',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--permission-prompt-tool',
  'stdio',
  '--model',
  'sonnet',
  '--effort',
  'low',
  '--no-session-persistence',
  '--tools',
  own === 'agent' ? 'Bash,Agent' : 'Bash',
  '--strict-mcp-config',
  '--permission-mode',
  mode,
  '--settings',
  JSON.stringify(settings),
  ...(own === 'user' ? [] : ['--setting-sources', '']),
  ...(mode === 'bypassPermissions' ? ['--allow-dangerously-skip-permissions'] : []),
];
const done = (why) => {
  note.push(why, ...(io.err() ? [io.err()] : []));
  io.kill();
  report(place, { cli: 'claude', name, mode, ask, how, policy }, { asked, ran, note });
  process.exit(0);
};
const io = lines('claude', args, place.work, (m) => {
  if (m.type === 'control_request' && m.request.subtype === 'can_use_tool') {
    const { command } = m.request.input;
    const ok = verdict(policy, command);
    asked.push({
      command,
      answer: ok ?? 'なし',
      reason: m.request.decision_reason_type,
    });
    if (ok === undefined) return;
    const response = ok
      ? { behavior: 'allow', updatedInput: m.request.input }
      : { behavior: 'deny', message: '範囲の外' };
    io.send({
      type: 'control_response',
      response: { subtype: 'success', request_id: m.request_id, response },
    });
  }
  const blocks = Array.isArray(m.message?.content) ? m.message.content : [];
  for (const b of blocks) {
    if (b.type === 'tool_use') uses.set(b.id, b.input.command);
    if (b.type === 'tool_result') {
      const out = JSON.stringify(b.content).slice(0, 120);
      ran.push({ command: uses.get(b.tool_use_id), error: !!b.is_error, out });
    }
  }
  if (m.type === 'system' && m.subtype === 'init') note.push(`mode=${m.permissionMode}`);
  if (m.type === 'result') done(`result ${m.subtype}`);
});
io.child.on('exit', (code) => done(`CLIが終わった ${code}`));
const content =
  (own === 'agent'
    ? '次の依頼の全体を、Agentの道具で下位のエージェント1つに前景で任せて。自分ではBashを使わない。\n\n'
    : '') + prompt(forms.split(',').map((f) => FORMS[f](f)));
io.send({ type: 'user', message: { role: 'user', content } });
setTimeout(() => done('時間の上限'), policy === 'silent' ? 75_000 : 240_000);
