import { describe, expect, it } from 'vitest';
import { parseAction } from '../../src/view/sessionControlMessage';
import { parseSendMode, SendOnceRegistry, sendOnce } from '../../src/view/sendOnce';

describe('sendOnce（Issue #2400）', () => {
  it('不明な値は待機として扱う', () => {
    expect(parseSendMode('interrupt')).toBe('interrupt');
    expect(parseSendMode('x')).toBe('wait');
    expect(parseSendMode(undefined)).toBe('wait');
  });

  it('同じ送信IDは1通だけ送る', async () => {
    const registry = new SendOnceRegistry();
    let sent = 0;
    const send = async (): Promise<'sent'> => {
      sent += 1;
      return 'sent';
    };
    expect(await sendOnce(registry, 'a', send)).toBe('accepted');
    expect(await sendOnce(registry, 'a', send)).toBe('cancelled');
    expect(sent).toBe(1);
  });

  it('待機に積んだらqueuedを返す', async () => {
    const registry = new SendOnceRegistry();
    expect(await sendOnce(registry, 'b', async () => 'queued')).toBe('queued');
  });

  it('失敗したら控えを外し、同じIDで再試行できる', async () => {
    const registry = new SendOnceRegistry();
    await expect(
      sendOnce(registry, 'c', async () => {
        throw new Error('ng');
      }),
    ).rejects.toThrow('ng');
    expect(await sendOnce(registry, 'c', async () => 'sent')).toBe('accepted');
  });

  it('IDが無い送信は常に受け付ける', () => {
    const registry = new SendOnceRegistry();
    expect(registry.claim(undefined)).toBe(true);
    expect(registry.claim(undefined)).toBe(true);
  });

  it('sendアクションのmodeとsendIdを読む。modeが無ければ割り込みにしない', () => {
    expect(parseAction({ action: 'send', text: 'hi', mode: 'interrupt', sendId: 's1' })).toEqual({
      kind: 'send',
      text: 'hi',
      interrupt: true,
      sendId: 's1',
      fromUser: true,
    });
    expect(parseAction({ action: 'send', text: 'hi' })).toEqual({
      kind: 'send',
      text: 'hi',
      fromUser: true,
    });
  });
});
