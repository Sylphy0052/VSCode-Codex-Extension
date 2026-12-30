// node agy.mjs <名前> <skip|normal|box> <settingsのJSON|-> <審査役> <返し方> <形,形> [modeId]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FORMS, judge, lines, prompt, report, setup, verdict } from './kit.mjs';

const [, , name, skip, ask, how, policy, forms, modeId] = process.argv;
const place = setup(name);
const hook = judge(place, how);
const guard = join(place.base, 'guard');
mkdirSync(join(guard, '.agents'), { recursive: true });
const handler = { type: 'command', command: hook, timeout: 2 };
const hooks = { probe: { PreToolUse: [{ matcher: '*', hooks: [handler] }] } };
writeFileSync(join(guard, '.agents/hooks.json'), JSON.stringify(hooks));
const args = [
  ...(ask === '-' ? [] : ['--settings', ask]),
  'acp',
  '--add-dir',
  guard,
  ...(skip === 'skip' ? ['--dangerously-skip-permissions'] : []),
  ...(skip === 'box' ? ['--sandbox'] : []),
];
const [asked, ran, note, waiting] = [[], [], [], new Map()];
let next = 0;
const done = (why) => {
  note.push(why, ...(io.err() ? [io.err().slice(-300)] : []));
  io.kill();
  report(place, { cli: 'agy', name, mode: skip, ask, how, policy }, { asked, ran, note });
  process.exit(0);
};
const io = lines('agy', args, place.work, (m) => {
  if (m.id !== undefined && m.method === undefined) {
    const { ok, no } = waiting.get(m.id);
    if (m.error) no(new Error(JSON.stringify(m.error)));
    else ok(m.result);
    return;
  }
  const p = m.params ?? {};
  if (m.id !== undefined) {
    if (m.method !== 'session/request_permission') {
      io.send({
        jsonrpc: '2.0',
        id: m.id,
        error: { code: -32601, message: 'not supported' },
      });
      return;
    }
    const command = String(
      p.toolCall?.args?.CommandLine ?? JSON.stringify(p.toolCall)?.slice(0, 300),
    );
    // boxed: 囲いの中の要求だけ許す
    const isOutside = p.toolCall?.args?.BypassSandbox === true;
    const ok = policy === 'boxed' ? !isOutside : verdict(policy, command);
    asked.push({
      command,
      answer: ok ?? 'なし',
      isOutside,
      options: p.options?.map((o) => o.kind),
    });
    if (ok === undefined) return;
    const kind = ok ? 'allow_once' : 'reject_once';
    const { optionId } = p.options.find((o) => o.kind === kind);
    const result = { outcome: { outcome: 'selected', optionId } };
    io.send({ jsonrpc: '2.0', id: m.id, result });
    return;
  }
  const u = p.update ?? {};
  if (/^tool_call/.test(u.sessionUpdate ?? '') && /^(completed|failed)$/.test(u.status)) {
    const command = u.args?.CommandLine ?? u.rawInput?.CommandLine ?? u.title ?? u.toolCallId;
    ran.push({
      command,
      status: u.status,
      out: JSON.stringify(u.content ?? u.rawOutput ?? '').slice(0, 200),
    });
  }
});
const call = (method, params) =>
  new Promise((ok, no) => {
    waiting.set((next += 1), { ok, no });
    io.send({ jsonrpc: '2.0', id: next, method, params });
  });
io.child.on('exit', (code) => done(`CLIが終わった ${code}`));
setTimeout(() => done('時間の上限'), policy === 'silent' ? 70_000 : 105_000);

try {
  await call('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'probe', title: 'probe', version: '1' },
    clientCapabilities: {},
  });
  const opened = await call('session/new', { cwd: place.work, mcpServers: [] });
  const { sessionId } = opened;
  note.push(
    `モード ${opened.modes?.currentModeId} / ${opened.modes?.availableModes?.map((m) => m.id)}`,
  );
  if (modeId) await call('session/set_mode', { sessionId, modeId });
  const text = prompt(forms.split(',').map((f) => FORMS[f](f)));
  const ended = await call('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text }],
  });
  done(`end ${ended.stopReason}`);
} catch (error) {
  done(String(error));
}
