import * as vscode from 'vscode';
import {
  MAX_BACKUP_GENERATIONS,
  previewSync,
  syncConfig,
  type SyncDeps,
} from '../configSync/apply';
import type {
  McConfigCli,
  McConfigSyncApplied,
  McConfigSyncPreview,
} from '../webview/missionControl/protocol';

/** 設定の同期（Issue #2414）の拡張ホスト側の入口。値の検証と確認ダイアログはここで行う。 */
export interface McConfigSyncPort {
  preview(
    from: McConfigCli,
    to: McConfigCli,
  ): Promise<{ ok: true; preview: McConfigSyncPreview } | { ok: false; error: string }>;
  apply(request: {
    from: McConfigCli;
    to: McConfigCli;
    destVersion: string;
    selectedIds: string[];
  }): Promise<
    | { ok: true; applied: McConfigSyncApplied }
    | { ok: false; error: string; stale?: boolean | undefined }
  >;
}

const CLI_LABEL: Record<McConfigCli, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export function isConfigCli(value: unknown): value is McConfigCli {
  return value === 'claude' || value === 'codex' || value === 'antigravity';
}

export function createMcConfigSyncPort(deps: () => SyncDeps): McConfigSyncPort {
  return {
    async preview(from, to) {
      const result = await previewSync(from, to, deps());
      if (!result.ok) return result;
      return {
        ok: true,
        preview: {
          from,
          to,
          destVersion: result.destVersion,
          items: result.diff.items.map((item) => ({
            id: item.id,
            kind: item.kind,
            name: item.name,
            status: item.status,
            reason: item.reason,
            summary: item.summary,
          })),
        },
      };
    },
    async apply(request) {
      const current = deps();
      // 確認の文に件数を出すため、ここでも比較して選択を検証する
      const preview = await previewSync(request.from, request.to, current);
      if (!preview.ok) return { ok: false, error: preview.error };
      if (preview.destVersion !== request.destVersion) {
        return {
          ok: false,
          stale: true,
          error: '同期先の設定がプレビュー後に変わりました。もう一度比較してください',
        };
      }
      const chosen = preview.diff.items.filter((item) => request.selectedIds.includes(item.id));
      const overwrites = chosen.filter((item) => item.status === 'update').length;
      const detail = [
        `${CLI_LABEL[request.from]} から ${CLI_LABEL[request.to]} へ ${chosen.length} 件を反映します。`,
        overwrites > 0
          ? `うち ${overwrites} 件は同名の既存設定を上書きします。反映前の内容は、拡張の保存領域へ本人だけが読める権限で退避します。退避には上書き前の値（環境変数などを含む）がそのまま入り、直近 ${MAX_BACKUP_GENERATIONS} 回分を残します。`
          : '同名の既存設定の上書きはありません。',
        '認証情報を含む設定は対象に含まれません。',
      ].join('\n');
      const answer = await vscode.window.showWarningMessage(
        '設定を同期します',
        { modal: true, detail },
        '反映する',
      );
      if (answer !== '反映する') return { ok: false, error: '反映を取りやめました' };
      const result = await syncConfig(request, current);
      if (result.ok) {
        return { ok: true, applied: { applied: result.applied, backupDir: result.backupDir } };
      }
      const restore =
        result.restoreErrors.length > 0
          ? ` 戻せなかった項目があります: ${result.restoreErrors.join(' / ')}`
          : result.rolledBack
            ? ' 変更は元に戻しました。'
            : '';
      return {
        ok: false,
        stale: result.kind === 'stale',
        error: `${result.error}${restore}`,
      };
    },
  };
}
