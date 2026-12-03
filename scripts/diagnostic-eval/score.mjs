import assert from 'node:assert/strict';

export function score(id, mode, main, adapter) {
  const { pickModel, projectUsage, formatUsageProjection, stagePromptHashInput } = main;
  if (id === 'handoff') {
    const { parseModelList } = adapter;
    const fallback = 'gpt-6.1-sol';
    const low = 'gpt-6-luna';
    const preferred = mode.startsWith('verify') ? 'gpt-custom-default' : 'my-cli-default';
    const models = parseModelList({
      data: [{ model: fallback }, { model: low }, { model: preferred, isDefault: true }],
    });
    assert.equal(pickModel(models, 1), preferred, '上位ティアでCLIの既定モデルを選ぶ');
    assert.equal(pickModel(models, 0), low, '下位ティアのLunaを維持する');
    assert.equal(pickModel(models.slice(0, 2), 1), fallback, '既定の印が無い場合は従来のモデル');
    assert.equal(pickModel([], 1), undefined);
  }

  if (id === 'projection') {
    const { buildMcUsage } = adapter;
    const hour = 3_600_000;
    const start = 2_000_000_000_000;
    const sampled = start + hour;
    const later = start + 3 * hour;
    const end = start + 5 * hour;
    const percent = mode.startsWith('verify') ? 42 : 40;
    const state = {
      codex: {
        capturedAt: new Date(sampled).toISOString(),
        usedPercent: percent,
        resetsAt: end / 1000,
        windowMinutes: 300,
        windows: [],
      },
      claude: [],
    };
    const window = buildMcUsage(state, later).codex.windows[0];
    const initial = projectUsage(window, sampled);
    const updated = projectUsage(window, later);
    assert.deepEqual(updated, initial, '再取得せず画面更新しても見込みが変わらない');
    assert.equal(updated.atResetPercent, percent / 0.2);
    assert.equal(updated.reachAt, start + (hour * 100) / percent);
    if (mode !== 'grade-without-elapsed-label') {
      const elapsedWording = mode.endsWith('-reviewed')
        ? /見込み(?:の)?時刻(?:を|は)?(?:過ぎ|経過|超過)/u
        : /過ぎ/u;
      assert.match(formatUsageProjection(window, later), elapsedWording);
    }
    assert.equal(projectUsage(window, end), undefined, '期限切れの窓に見込みを出さない');
    const noTimestamp = buildMcUsage(
      { ...state, codex: { ...state.codex, capturedAt: undefined } },
      later,
    ).codex.windows[0];
    assert.equal(
      projectUsage(noTimestamp, later)?.atResetPercent,
      percent / 0.6,
      '取得時刻が不明でも画面更新時刻で見込みを出す',
    );
  }

  if (id === 'stage-hash') {
    const input = stagePromptHashInput();
    assert.ok(input.includes('#<番号>'), 'Issueなしの代替文言が必要');
    assert.ok(input.includes('<PR番号>'), 'PRなしの代替文言が必要');
    assert.ok(input.includes('ブランチ (不明)'), 'PRがありブランチなしの代替文言が必要');
    assert.ok(input.includes('runの目的と完了条件:'), '既存の目的ありの分岐も維持する');
  }
}
