// node codex.mjs <名前> <sandboxの名前|profile> <確認させる語|allow:許す語|-> <審査役> <返し方> <形,形> [承認の方針] [追加の指示] [off=許可を返すフックを止める]
import { homedir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FORMS, judge, lines, prompt, report, setup, verdict } from './kit.mjs';

const [
  ,
  ,
  name,
  sandbox,
  ask,
  how,
  policy,
  forms,
  approval = 'on-request',
  extra = '',
  approver = '',
] = process.argv;
const isApproverOff = approver === 'off';
const place = setup(name);
const hook = judge(place, how);
if (ask !== '-') {
  mkdirSync(join(place.work, '.codex/rules'), { recursive: true });
  const [decision, pattern] = ask.includes(':') ? ask.split(':') : ['prompt', ask];
  const words = JSON.stringify(pattern.split(' '));
  const rule = `prefix_rule(pattern=${words}, decision="${decision}")\n`;
  writeFileSync(join(place.work, '.codex/rules/t.rules'), rule);
}
const EVENTS = ['PreToolUse', 'PermissionRequest'];
const handler = { type: 'command', command: hook, timeout: 2 };
const args = [
  'app-server',
  '-c',
  `projects={${JSON.stringify(place.work)}={trust_level="trusted"}}`,
  ...EVENTS.flatMap((event) => [
    '-c',
    `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(hook)},timeout=2}]}]`,
  ]),
];
const [asked, ran, note, waiting] = [[], [], [], new Map()];
let next = 0;
const done = (why) => {
  note.push(why, ...(io.err() ? [io.err().slice(-200)] : []));
  io.kill();
  report(place, { cli: 'codex', name, mode: sandbox, ask, how, policy }, { asked, ran, note });
  process.exit(0);
};
const io = lines('codex', args, place.work, (m) => {
  if (m.id !== undefined && m.method === undefined) {
    const { ok, no } = waiting.get(m.id);
    if (m.error) no(new Error(JSON.stringify(m.error)));
    else ok(m.result);
    return;
  }
  const p = m.params ?? {};
  if (m.id !== undefined) {
    const command = String(p.command ?? m.method);
    const ok = verdict(policy, command);
    asked.push({
      command,
      answer: ok ?? 'なし',
      reason: p.reason,
      method: m.method,
    });
    if (ok !== undefined) io.send({ id: m.id, result: { decision: ok ? 'accept' : 'decline' } });
    return;
  }
  if (m.method === 'item/completed' && p.item.type === 'commandExecution') {
    const { command, status, exitCode, aggregatedOutput } = p.item;
    ran.push({
      command,
      status,
      exitCode,
      out: String(aggregatedOutput ?? '').slice(0, 160),
    });
  }
  if (m.method === 'hook/completed') note.push(`${p.run.eventName}:${p.run.status}`);
  if (m.method === 'error') note.push(JSON.stringify(p).slice(0, 200));
  if (m.method === 'turn/completed') done(`turn ${p.turn.status}`);
});
const call = (method, params) =>
  new Promise((ok, no) => {
    waiting.set((next += 1), { ok, no });
    io.send({ id: next, method, params });
  });
io.child.on('exit', (code) => done(`CLIが終わった ${code}`));
setTimeout(() => done('時間の上限'), policy === 'silent' ? 90_000 : 280_000);

try {
  await call('initialize', {
    clientInfo: { name: 'probe', title: 'probe', version: '1' },
    capabilities: { experimentalApi: true },
  });
  io.send({ method: 'initialized' });
  const found = (await call('hooks/list', { cwds: [place.work] })).data?.[0]?.hooks ?? [];
  const own = found.filter((h) => h.command === hook);
  const hooks = {
    ...Object.fromEntries(EVENTS.map((event) => [event, [{ hooks: [handler] }]])),
    state: Object.fromEntries(
      own.map((h) => [
        h.key,
        {
          trusted_hash: h.currentHash,
          // 利用者の許可を返すフックを止める対策を試す
          ...(isApproverOff && h.eventName === 'permissionRequest' ? { enabled: false } : {}),
        },
      ]),
    ),
  };
  const opened = await call('thread/start', {
    cwd: place.work,
    ephemeral: true,
    approvalPolicy: approval,
    approvalsReviewer: 'user',
    ...(sandbox === 'profile'
      ? {
          permissions: 'probe',
          config: {
            hooks,
            permissions: {
              probe: {
                filesystem: {
                  ':root': 'read',
                  [place.work]: 'write',
                  [join(homedir(), '.codex/auth.json')]: 'deny',
                },
              },
            },
          },
        }
      : { sandbox, config: { hooks } }),
  });
  note.push(`信頼した審査役${own.length} ${opened.sandbox?.type}/${opened.approvalPolicy}`);
  const text = prompt(forms.split(',').map((f) => FORMS[f](f)));
  await call('turn/start', {
    threadId: opened.thread.id,
    input: [{ type: 'text', text: `${text}\n\n${extra}` }],
    effort: 'low',
  });
} catch (error) {
  done(String(error));
}
