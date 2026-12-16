import { describe, expect, it } from 'vitest';
import {
  extractPreviewCandidates,
  MAX_PREVIEW_CANDIDATES,
  normalizePreviewUrl,
  PreviewRegistry,
  type PreviewScope,
} from '../../src/view/previewPorts';

const local: PreviewScope = {
  provider: 'codex',
  environmentId: 'local',
  rootId: '/repo/a',
  generation: 1,
  sessionId: 's1',
};

describe('extractPreviewCandidates', () => {
  it('ループバックでポートを持つURLだけを拾い、localhostへ揃える', () => {
    const output = [
      '  ➜  Local:   http://localhost:5173/',
      '  ➜  Network: http://192.168.1.10:5173/',
      'Listening on http://0.0.0.0:3000.',
      'see https://example.com:8443/docs',
      'ipv6 http://[::1]:8080/app?token=x#frag',
      'no port http://localhost/',
      'again http://localhost:5173/',
    ].join('\n');
    expect(extractPreviewCandidates(output)).toEqual([
      { port: 5173, uri: 'http://localhost:5173/' },
      { port: 3000, uri: 'http://localhost:3000/' },
      { port: 8080, uri: 'http://localhost:8080/app' },
    ]);
  });

  it('認証情報付きや範囲外のポートは捨てる', () => {
    expect(normalizePreviewUrl('http://user:pw@localhost:3000/')).toBeUndefined();
    expect(normalizePreviewUrl('http://localhost:70000/')).toBeUndefined();
    expect(normalizePreviewUrl('file://localhost:3000/')).toBeUndefined();
    expect(normalizePreviewUrl('not a url')).toBeUndefined();
  });
});

describe('PreviewRegistry', () => {
  it('確かめるまでは未確認で、応答したものだけがverifiedUrisに入る', () => {
    const registry = new PreviewRegistry();
    registry.register(local, 'http://localhost:5173/ http://localhost:3000/');
    let list = registry.listPreviews('local', '/repo/a', 1);
    expect(list.ports).toEqual([5173, 3000]);
    expect(list.verifiedUris).toEqual([]);
    expect(list.owner).toEqual({ provider: 'codex', sessionId: 's1' });

    registry.markProbe(local, 'http://localhost:5173/', true);
    registry.markProbe(local, 'http://localhost:3000/', false);
    list = registry.listPreviews('local', '/repo/a', 1);
    expect(list.verifiedUris).toEqual(['http://localhost:5173/']);
    expect(list.entries[1]?.reason).toBe('ポートが応答しません');
  });

  it('実行環境・作業ルート・世代が違えば別の一覧になる', () => {
    const registry = new PreviewRegistry();
    const remote = { ...local, environmentId: 'wsl', sessionId: 's2' };
    registry.register(local, 'http://localhost:3000/');
    registry.register(remote, 'http://localhost:3000/');
    registry.markProbe(remote, 'http://localhost:3000/', true);
    // ローカルとリモートで同じポートでも、互いに失効させず、確認結果も混ざらない
    expect(registry.listPreviews('local', '/repo/a', 1).verifiedUris).toEqual([]);
    expect(registry.listPreviews('wsl', '/repo/a', 1).verifiedUris).toEqual([
      'http://localhost:3000/',
    ]);
    expect(registry.listPreviews('local', '/repo/a', 2).entries).toEqual([]);
    expect(registry.listPreviews('local', '/repo/b', 1).entries).toEqual([]);
  });

  it('同じ実行環境の同じポートを別の会話が出力したら、前の会話の登録を失効させる', () => {
    const registry = new PreviewRegistry();
    const other = { ...local, rootId: '/repo/b', sessionId: 's2' };
    registry.register(local, 'http://localhost:3000/');
    registry.markProbe(local, 'http://localhost:3000/', true);
    registry.register(other, 'http://localhost:3000/');
    registry.markProbe(local, 'http://localhost:3000/', true);
    const before = registry.listPreviews('local', '/repo/a', 1);
    expect(before.verifiedUris).toEqual([]);
    expect(before.entries[0]?.reason).toBe('同じポートを別の会話が使っています');
    expect(registry.probeTargets(local)).toEqual([]);

    // 前の会話の出力に出直したら持ち主を取り戻す
    registry.register(local, 'http://localhost:3000/\nhttp://localhost:3000/');
    registry.markProbe(local, 'http://localhost:3000/', true);
    expect(registry.listPreviews('local', '/repo/a', 1).verifiedUris).toEqual([
      'http://localhost:3000/',
    ]);
    expect(registry.listPreviews('local', '/repo/b', 1).verifiedUris).toEqual([]);
  });

  it('応答が途切れたポートは、出力にURLが出直すまで応答しても開かない', () => {
    const registry = new PreviewRegistry();
    const uri = 'http://localhost:3000/';
    registry.register(local, uri);
    registry.markProbe(local, uri, true);
    registry.markProbe(local, uri, false);
    // 別のプロセスが同じポートで待ち受けた
    registry.markProbe(local, uri, true);
    expect(registry.listPreviews('local', '/repo/a', 1).verifiedUris).toEqual([]);
    expect(registry.probeTargets(local)).toEqual([]);

    registry.register(local, `${uri}\n${uri}`);
    registry.markProbe(local, uri, true);
    expect(registry.listPreviews('local', '/repo/a', 1).verifiedUris).toEqual([uri]);
  });

  it('同じ作業ルート・世代を別の会話が使い始めたら前の登録を持ち越さない', () => {
    const registry = new PreviewRegistry();
    registry.register(local, 'http://localhost:3000/');
    registry.register({ ...local, sessionId: 's9' }, 'http://localhost:4000/');
    const list = registry.listPreviews('local', '/repo/a', 1);
    expect(list.ports).toEqual([4000]);
    expect(list.owner?.sessionId).toBe('s9');
  });

  it('retainに無い会話の登録を消す', () => {
    const registry = new PreviewRegistry();
    registry.register(local, 'http://localhost:3000/');
    registry.retain([{ ...local, generation: 2 }]);
    expect(registry.listPreviews('local', '/repo/a', 1).entries).toEqual([]);
  });

  it('候補は上限までしか覚えない', () => {
    const registry = new PreviewRegistry();
    const output = Array.from(
      { length: MAX_PREVIEW_CANDIDATES + 5 },
      (_, i) => `http://localhost:${String(3000 + i)}/`,
    ).join('\n');
    registry.register(local, output);
    expect(registry.listPreviews('local', '/repo/a', 1).entries).toHaveLength(
      MAX_PREVIEW_CANDIDATES,
    );
  });
});
