import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readRolloutModel } from '../../src/session/observedModelLog';

/** Issue #2665: rolloutから、指定したターンのモデルだけを読む。 */

let dir: string;
let file: string;

const context = (turnId: string, model: string, effort: string) =>
  JSON.stringify({ type: 'turn_context', payload: { turn_id: turnId, model, effort } });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'observed-model-log-'));
  file = join(dir, 'rollout.jsonl');
  await writeFile(
    file,
    [context('t1', 'gpt-6.3-astra', 'high'), context('t2', 'gpt-6-luna', 'low'), ''].join('\n'),
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('readRolloutModel', () => {
  it('ターンを指定しないときは、最後のturn_contextを読む', async () => {
    expect(await readRolloutModel(file)).toEqual({
      model: 'gpt-6-luna',
      effort: 'low',
      source: 'rollout',
    });
  });

  it('ターンを指定したときは、そのターンのturn_contextを読む（後のターンを拾わない）', async () => {
    expect(await readRolloutModel(file, 't1')).toEqual({
      model: 'gpt-6.3-astra',
      effort: 'high',
      source: 'rollout',
    });
  });

  it('指定したターンのturn_contextが無ければ、別のターンの値を返さず読めなかったことにする', async () => {
    expect(await readRolloutModel(file, 't3')).toBeUndefined();
  });
});
