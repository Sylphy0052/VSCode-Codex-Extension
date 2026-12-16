import type { McKeyCommand } from './keys';

/**
 * ブラウザー版のMission Control（Issue #2517）で隠す操作（Issue #2518）。許可表で拒否される
 * 操作と、許可されていても結果が配信担当のVS Codeの画面にだけ出る操作を、画面の側で出さない。
 */

/** ブラウザーでは使えない操作を選ばれたときの理由。 */
export const BROWSER_UNAVAILABLE_REASON =
  'この操作はブラウザーでは使えません。VS CodeのMission Controlで操作してください';

/**
 * キーの表の操作のうち、ブラウザーでは出さないもの。
 * - クリア・巻き戻し: 許可表で拒否される
 * - 分岐・引き継ぎ: 新しい会話がVS Code側に開き、失敗の通知もVS Code側にだけ出る
 * - 工程の停止: 確認のダイアログがVS Code側に出る（許可表で拒否される）
 * - セッションの削除: 元に戻せないので許可表で拒否される
 */
export function isBrowserHiddenCommand(command: McKeyCommand): boolean {
  switch (command.kind) {
    case 'sessionOp':
      return (
        command.op === 'clear' ||
        command.op === 'rewind' ||
        command.op === 'fork' ||
        command.op === 'handoff'
      );
    case 'taskOp':
      return command.op === 'stop';
    case 'lifecycle':
      return command.op === 'delete';
    default:
      return false;
  }
}
