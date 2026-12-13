import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { renderShell } from '../../src/view/chatShared';

function boot(provider: 'codex' | 'claude') {
  const html = renderShell({ cspSource: 'https://webview.test' } as never, {
    agentLabel: provider,
    provider,
    restoreHiddenView: true,
    approvalModes: [],
    showSettings: false,
    review: { mode: 'quickPick' },
  });
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const posted: Array<Record<string, unknown>> = [];
  Object.assign(window, {
    acquireVsCodeApi: () => ({
      postMessage: (message: Record<string, unknown>) => posted.push(message),
      getState: () => undefined,
      setState: () => undefined,
    }),
  });
  window.eval(window.document.querySelector('script')?.textContent ?? '');
  const deliver = (data: unknown): void => {
    window.dispatchEvent(new window.MessageEvent('message', { data }));
  };
  const element = <T extends HTMLElement>(selector: string): T =>
    window.document.querySelector<T>(selector)!;
  return { dom, window, posted, deliver, element };
}

const state = {
  items: [{ id: 'answer', kind: 'agentMessage', text: '固定の応答' }],
  approvals: [
    {
      requestId: 'same-id',
      kind: 'askUserQuestion',
      title: '確認',
      questions: [{ question: '選択', options: [{ label: 'A' }, { label: 'B' }] }],
    },
  ],
  prompts: [
    {
      requestId: 'same-id',
      kind: 'elicitation',
      title: '確認',
      fields: [
        { id: 'comment', label: 'コメント', input: 'text' },
        { id: 'password', label: '伏せ字', input: 'text', secret: true },
      ],
    },
  ],
};

describe.each(['codex', 'claude'] as const)('%sの背面復元', (provider) => {
  it('再表示の全量を描画するとセカンドオピニオンの承認待ちを操作できる', () => {
    const view = boot(provider);
    try {
      view.deliver({ type: 'secondOpinionAdvisor', itemId: 'answer', canUpdateMaterial: true });
      view.deliver({ type: 'secondOpinionHandoff', hasDraft: true });
      view.deliver({ type: 'state', state });
      const approve = [...view.window.document.querySelectorAll('button')].find(
        (button) => button.textContent === '指示を確認して送る',
      )!;
      expect(approve.hidden).toBe(false);
      expect(view.posted).not.toContainEqual({ type: 'secondOpinionApprove' });
      approve.click();
      expect(view.posted).toContainEqual({ type: 'secondOpinionApprove' });
    } finally {
      view.window.close();
    }
  });

  it('非表示中に完成したゴール下書きを復元し、ループを開始しない', () => {
    const first = boot(provider);
    const second = boot(provider);
    try {
      first.element('#loopToggle').click();
      const initial = first.element<HTMLTextAreaElement>('#loopInitial');
      initial.value = '固定の初回指示';
      first.element('#loopStart').click();
      const saved = first.posted
        .filter((message) => message['type'] === 'saveLoopDraftView')
        .at(-1);
      const request = first.posted.find((message) => message['type'] === 'loop/planGoal');
      expect(request?.['text']).toBe('固定の初回指示');

      second.deliver({ type: 'restoreChatView', loopDraft: saved });
      second.deliver({
        type: 'loop/goalDraft',
        id: request?.['id'],
        ok: true,
        start: false,
        goal: { purpose: '固定の目的', acceptanceCriteria: '固定の受入基準' },
      });
      expect(second.element<HTMLTextAreaElement>('#loopInitial').value).toBe('固定の初回指示');
      expect(second.element<HTMLTextAreaElement>('#loopGoalPurpose').value).toBe('固定の目的');
      expect(second.posted.map((message) => message['type'])).not.toContain('loop/start');
      expect(second.posted.map((message) => message['type'])).not.toContain('loop/planGoal');
    } finally {
      first.window.close();
      second.window.close();
    }
  });

  it('承認の選択と質問への未送信入力を別々に復元する', () => {
    const first = boot(provider);
    const second = boot(provider);
    try {
      first.deliver({ type: 'state', state });
      first.element<HTMLInputElement>('#approvals input[value=B]').click();
      const comment = first.element<HTMLInputElement>('#prompts input[type=text]');
      comment.value = '入力途中';
      comment.dispatchEvent(new first.window.Event('input', { bubbles: true }));
      const password = first.element<HTMLInputElement>('#prompts input[type=password]');
      password.value = '非保存の固定値';
      password.dispatchEvent(new first.window.Event('input', { bubbles: true }));

      const drafts = Object.fromEntries(
        first.posted
          .filter((message) => message['type'] === 'saveChatForm')
          .map((message) => [message['key'], message['values']]),
      );
      expect(JSON.stringify(drafts)).not.toContain(password.value);
      second.deliver({ type: 'restoreChatView', forms: drafts });
      second.deliver({ type: 'state', state });
      expect(second.element<HTMLInputElement>('#approvals input[value=B]').checked).toBe(true);
      expect(second.element<HTMLInputElement>('#prompts input[type=text]').value).toBe('入力途中');
      expect(second.element<HTMLInputElement>('#prompts input[type=password]').value).toBe('');
      expect(second.posted.some((message) => message['type'] === 'respondPrompt')).toBe(false);
    } finally {
      first.window.close();
      second.window.close();
    }
  });

  it('履歴末尾の20px手前を末尾追従と区別して保存する', () => {
    const view = boot(provider);
    try {
      view.deliver({ type: 'state', state });
      const log = view.element('#log');
      Object.defineProperties(log, {
        clientHeight: { value: 100 },
        scrollHeight: { value: 500 },
      });
      log.scrollTop = 380;
      log.dispatchEvent(new view.window.Event('scroll'));
      expect(view.posted).toContainEqual(
        expect.objectContaining({
          type: 'saveChatPosition',
          top: 380,
          atBottom: false,
        }),
      );
      log.scrollTop = 400;
      log.dispatchEvent(new view.window.Event('scroll'));
      expect(view.posted).toContainEqual(
        expect.objectContaining({
          type: 'saveChatPosition',
          atBottom: true,
        }),
      );
    } finally {
      view.window.close();
    }
  });

  it.each([false, true])(
    '仮の高さで丸められた復元位置を描画後に合わせる（手動移動%s）',
    (manual) => {
      const view = boot(provider);
      try {
        const log = view.element('#log');
        let height = 500;
        let top = 0;
        const frames: FrameRequestCallback[] = [];
        view.window.requestAnimationFrame = (callback) => frames.push(callback);
        Object.defineProperties(log, {
          clientHeight: { value: 100 },
          scrollHeight: { get: () => height },
          scrollTop: {
            get: () => top,
            set: (next: number) => {
              top = Math.min(next, height - log.clientHeight);
            },
          },
        });
        const rect = view.window.HTMLElement.prototype.getBoundingClientRect;
        view.window.HTMLElement.prototype.getBoundingClientRect = function () {
          if (this.dataset.chatItemId === 'answer') {
            const anchorTop = height === 500 ? 340 : 390;
            return new view.window.DOMRect(0, anchorTop - top, 100, 100);
          }
          return rect.call(this);
        };
        view.deliver({
          type: 'restoreChatView',
          position: { top: 480, atBottom: false, anchor: 'answer', offset: 90 },
        });
        view.deliver({ type: 'state', state });
        expect(top).toBe(400);
        log.dispatchEvent(new view.window.Event('scroll'));
        expect(view.posted.some((message) => message['type'] === 'saveChatPosition')).toBe(false);

        height = 600;
        top = manual ? 440 : 500;
        frames.shift()?.(16);
        frames.shift()?.(32);
        expect(top).toBe(manual ? 440 : 480);
        expect(view.posted).toContainEqual(
          expect.objectContaining({ type: 'saveChatPosition', top, atBottom: false }),
        );
      } finally {
        view.window.close();
      }
    },
  );
});

it('Codexの検証失敗を下書きに追加した時点で保存する', () => {
  const view = boot('codex');
  try {
    view.deliver({
      type: 'state',
      state: { ...state, loop: { running: false, stopReason: 'fail' } },
    });
    view.deliver({
      type: 'loopEvidence',
      evidence: {
        entries: [{ command: 'fixture check', exitCode: 1, outcome: 'fail', stage: 'task' }],
      },
    });
    const draft = [...view.window.document.querySelectorAll('button')].find(
      (button) => button.textContent === '失敗内容を入力欄に追加',
    );
    draft?.click();
    const input = view.element<HTMLTextAreaElement>('#input');
    expect(input.value).toContain('fixture check');
    expect(view.posted).toContainEqual({ type: 'saveComposerDraft', text: input.value });
  } finally {
    view.window.close();
  }
});

it('F046 最終応答と同文の質問だけを描画した場合はその質問へ移動する', () => {
  const view = boot('codex');
  try {
    const item = { kind: 'agentMessage', text: '確認しますか？', turnId: 't' };
    const items = [
      { ...item, id: 'q', codexMessageKind: 'asyncQuestion' },
      { ...item, id: 'a', codexMessageKind: 'finalAnswer' },
    ];
    view.deliver({ type: 'state', state: { ...state, items } });
    const row = view.element('#log > :first-child');
    let scrolled = false;
    row.scrollIntoView = () => {
      scrolled = true;
    };
    row.getClientRects = () => [new view.window.DOMRect()] as unknown as DOMRectList;
    view.deliver({ type: 'showUnread', row: { kind: 'item', id: 'a' }, requestId: 1 });
    expect(scrolled).toBe(true);
    expect(view.posted).toContainEqual({ type: 'unreadShown', requestId: 1 });
  } finally {
    view.window.close();
  }
});
