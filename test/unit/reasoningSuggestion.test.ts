import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../../src/appserver/chatState';
import {
  findReasoningSuggestion,
  hasRepeatedVerificationFailure,
} from '../../src/chat/reasoningSuggestion';
import type { ModelInfo } from '../../src/codex/modelCatalog';
import { parseSessionPresets } from '../../src/sessionPresets';

const prompt: ChatItem = {
  id: 'prompt',
  kind: 'userMessage',
  detail: '',
  text: 'Run the check',
  status: undefined,
  turnId: undefined,
  diffs: [],
};

function check(id: string, status: string, detail = "/bin/bash -lc 'npm test'"): ChatItem {
  return { ...prompt, id, kind: 'commandExecution', detail, status };
}

describe('hasRepeatedVerificationFailure', () => {
  const failed = check('first', 'exit 1');
  const retry = check('retry', 'exit 1');

  it('detects a verified retry failure within the current turn', () => {
    expect(hasRepeatedVerificationFailure([prompt, failed, retry])).toBe(true);
  });

  it('detects repeated failures from a non-login shell', () => {
    const first = check('first', 'exit 1', "/bin/bash -c 'npm test'");
    const second = check('second', 'exit 1', "/bin/bash -c 'npm test'");
    expect(hasRepeatedVerificationFailure([prompt, first, second])).toBe(true);
  });

  it('matches the same verification across shell wrappers and direct runs', () => {
    const wrapped = check('wrapped', 'exit 1', "/bin/bash -c 'npm test'");
    const passed = check('passed', 'exit 0', 'npm test');
    expect(hasRepeatedVerificationFailure([prompt, failed, wrapped])).toBe(true);
    expect(hasRepeatedVerificationFailure([prompt, failed, wrapped, passed])).toBe(false);
  });

  it('detects repeated TypeScript diagnostics reported with exit code 2', () => {
    const first = check('tsc-first', 'exit 2', 'tsc --noEmit');
    const second = check('tsc-retry', 'exit 2', 'tsc --noEmit');
    expect(hasRepeatedVerificationFailure([prompt, first, second])).toBe(true);
  });

  it.each([
    ['one failure', [prompt, failed]],
    ['success after retry', [prompt, failed, retry, check('pass', 'exit 0')]],
    ['unconfirmed result', [prompt, failed, retry, check('unknown', 'completed')]],
    ['older turn', [prompt, failed, retry, { ...prompt, id: 'later' }]],
    ['no known turn boundary', [failed, retry]],
    ['different directories', [prompt, failed, { ...retry, cwd: 'another' }]],
    ['missing executable', [prompt, check('a', 'exit 127'), check('b', 'exit 127')]],
    ['terminated process', [prompt, check('a', 'exit 130'), check('b', 'exit 130')]],
    ['background launch', [prompt, failed, { ...retry, background: true }]],
    [
      'non-verification commands',
      [prompt, check('a', 'exit 1', 'cat test/a'), check('b', 'exit 1', 'cat test/a')],
    ],
    [
      'compound commands in a non-login shell',
      [
        prompt,
        check('a', 'exit 1', "/bin/bash -c 'npm test && npm run lint'"),
        check('b', 'exit 1', "/bin/bash -c 'npm test && npm run lint'"),
      ],
    ],
  ])('ignores %s', (_label, items) => {
    expect(hasRepeatedVerificationFailure(items)).toBe(false);
  });
});

describe('findReasoningSuggestion', () => {
  const model: ModelInfo = {
    slug: 'gpt-test',
    displayName: 'GPT Test',
    description: undefined,
    supportsEffort: true,
    defaultEffort: 'medium',
    efforts: ['medium', 'high', 'xhigh'].map((effort) => ({ effort, description: undefined })),
  };
  const { presets } = parseSessionPresets([
    { name: 'Maximum', provider: 'codex', effort: 'max' },
    { name: 'Extra', provider: 'codex', effort: 'xhigh' },
    { name: 'Other provider', provider: 'claude', effort: 'high' },
    { name: 'Other model', provider: 'codex', model: 'gpt-other', effort: 'high' },
    { name: 'Higher', provider: 'codex', model: 'gpt-test', effort: 'high' },
  ]);

  it('offers the closest supported preset for the current provider and model', () => {
    expect(findReasoningSuggestion('codex', model, 'medium', presets)?.name).toBe('Higher');
  });

  it('requires known settings and strictly higher supported effort', () => {
    expect(findReasoningSuggestion('codex', model, 'xhigh', presets)).toBeUndefined();
    expect(findReasoningSuggestion('codex', model, undefined, presets)).toBeUndefined();
    expect(findReasoningSuggestion('codex', undefined, 'medium', presets)).toBeUndefined();
  });
});
