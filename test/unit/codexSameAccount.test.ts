import { describe, expect, it } from 'vitest';
import { isSameChatgptAccount, parseAccountRead } from '../../src/codex/accountStatus';

const chatgpt = (email: unknown, planType: string, workspaceName?: string) =>
  parseAccountRead({
    account: { type: 'chatgpt', email, planType, ...(workspaceName ? { workspaceName } : {}) },
  });

describe('isSameChatgptAccount（Issue #2427）', () => {
  it('email（大文字小文字を無視）・plan・workspaceがすべて一致なら同じ', () => {
    expect(isSameChatgptAccount(chatgpt('A@x.com', 'plus'), chatgpt('a@X.com', 'plus'))).toBe(true);
    expect(
      isSameChatgptAccount(chatgpt('a@x.com', 'team', 'W'), chatgpt('a@x.com', 'team', 'W')),
    ).toBe(true);
  });

  it('どれかが違えば別', () => {
    expect(isSameChatgptAccount(chatgpt('a@x.com', 'plus'), chatgpt('b@x.com', 'plus'))).toBe(
      false,
    );
    expect(isSameChatgptAccount(chatgpt('a@x.com', 'plus'), chatgpt('a@x.com', 'pro'))).toBe(false);
    expect(
      isSameChatgptAccount(chatgpt('a@x.com', 'team', 'W1'), chatgpt('a@x.com', 'team', 'W2')),
    ).toBe(false);
    expect(isSameChatgptAccount(chatgpt('a@x.com', 'team', 'W'), chatgpt('a@x.com', 'team'))).toBe(
      false,
    );
  });

  it('emailがnull・ChatGPT以外・未ログインは判定しない', () => {
    expect(isSameChatgptAccount(chatgpt(null, 'plus'), chatgpt(null, 'plus'))).toBe(false);
    const api = parseAccountRead({ account: { type: 'apiKey' } });
    expect(isSameChatgptAccount(api, api)).toBe(false);
    const none = parseAccountRead({ account: null });
    expect(isSameChatgptAccount(none, chatgpt('a@x.com', 'plus'))).toBe(false);
  });

  it('workspaceNameを読み取る', () => {
    expect(chatgpt('a@x.com', 'team', 'W').workspaceName).toBe('W');
  });
});
