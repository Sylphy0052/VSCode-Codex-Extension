import { createInterface } from 'node:readline';

// Agent Sessionsのログを標準入力から読む。採点した成功件数を指定すると、所属が分かる分の比率も出す。
const successArg = process.argv[2];
const successes = successArg === undefined ? undefined : Number(successArg);
if (
  process.argv.length > 3 ||
  (successArg !== undefined && (!/^\d+$/u.test(successArg) || !Number.isSafeInteger(successes)))
) {
  console.error('Usage: node scripts/summarize-chat-usage.mjs [scored-successes] < usage.log');
  process.exit(1);
}

const metrics = ['input', 'cacheRead', 'cacheWrite', 'output', 'totalInput'];
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const id = (value) =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);

function summed(group, includeTimes = false) {
  const launches = group.reduce((total, row) => total + (row.launches ?? 0), 0);
  const retries = group.reduce((total, row) => total + (row.retries ?? 0), 0);
  const used = group.filter((row) => row.skipped !== 1);
  const sum = (rows, key) =>
    rows.reduce(
      (acc, row) => {
        const value = row[key];
        if (count(value)) acc.known += value;
        else acc.missing += 1;
        return acc;
      },
      { known: 0, missing: 0 },
    );
  return {
    outcomes: Object.fromEntries(
      [...new Set(group.map((row) => row.outcome))].map((outcome) => [
        outcome,
        group.filter((row) => row.outcome === outcome).length,
      ]),
    ),
    ...(includeTimes
      ? { launches, retries, waitMs: sum(group, 'waitMs'), runMs: sum(group, 'runMs') }
      : {}),
    tokens: Object.fromEntries(metrics.map((key) => [key, sum(used, key)])),
  };
}

function addTo(map, key, row) {
  const group = map.get(key) ?? [];
  group.push(row);
  map.set(key, group);
}

// 旧ログにはtotalInputが無い。既存の定義で必要な内訳がそろっているときだけ復元する。
function totalInput(row) {
  if ('totalInput' in row) return row.totalInput;
  const parts = [row.input, row.cacheRead];
  if (row.provider === 'claude') parts.push(row.cacheWrite);
  return parts.every(count) ? parts.reduce((total, part) => total + part, 0) : null;
}

const main = [];
const aux = [];
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const match = /^(?:\[[^\]]+\] INFO +)?\[(turnUsage|auxUsage)\] (\{.*\})$/u.exec(line);
  if (match === null) continue;
  let row;
  try {
    row = JSON.parse(match[2]);
  } catch {
    continue;
  }
  if (row.provider !== 'codex' && row.provider !== 'claude') continue;
  row.totalInput = totalInput(row);
  (match[1] === 'turnUsage' ? main : aux).push(row);
}

const sessions = new Map();
const turns = new Map();
const unmatchedMain = new Map();
for (const row of main) {
  if (!id(row.session) || !id(row.turn)) {
    addTo(unmatchedMain, row.provider, row);
    continue;
  }
  const session = sessions.get(row.session) ?? { provider: row.provider, main: [], aux: [] };
  session.main.push(row);
  sessions.set(row.session, session);
  turns.set(row.turn, row.session);
}

const unmatchedAux = new Map();
const attributedAux = [];
for (const row of aux) {
  if (id(row.session) && id(row.turn) && turns.get(row.turn) === row.session) {
    sessions.get(row.session).aux.push(row);
    attributedAux.push(row);
  } else {
    addTo(unmatchedAux, row.purpose, row);
  }
}

const attributed = summed([
  ...main.filter((row) => id(row.session) && id(row.turn)),
  ...attributedAux,
]);
const attributedInput = attributed.tokens.totalInput;
console.log(
  JSON.stringify(
    {
      sessions: [...sessions].map(([session, group]) => ({
        session,
        provider: group.provider,
        main: summed(group.main),
        aux: summed(group.aux, true),
      })),
      unmatchedMain: Object.fromEntries(
        [...unmatchedMain].map(([key, rows]) => [key, summed(rows)]),
      ),
      unmatchedAux: Object.fromEntries(
        [...unmatchedAux].map(([key, rows]) => [key, summed(rows, true)]),
      ),
      allInput: summed([...main, ...aux]).tokens.totalInput,
      attributedInput,
      successes: successes ?? null,
      attributedInputPerSuccess:
        successes > 0 &&
        sessions.size > 0 &&
        unmatchedMain.size === 0 &&
        attributedInput.missing === 0
          ? attributedInput.known / successes
          : null,
    },
    null,
    2,
  ),
);
