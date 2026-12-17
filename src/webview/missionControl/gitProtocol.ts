/** 配信担当以外のウィンドウの会話へGitの読み取り・操作・差分を求められたときの文言（Issue #2519）。 */
export const OTHER_WINDOW_GIT =
  '別のVS Codeウィンドウの会話です。Gitの表示と操作は、そのウィンドウのMission Controlで行ってください';

export interface GitFile {
  path: string;
  from?: string;
  status: string;
  partial: boolean;
}

export interface GitChanges {
  staged: GitFile[];
  unstaged: GitFile[];
}

export type GitSelection =
  { op: 'stage' | 'unstage'; index: number } | { op: 'create' | 'switch'; branch: string };

export type GitRequest = (
  | { action: 'read' }
  | { action: 'preview'; token: string; selection: GitSelection }
  | { action: 'apply'; token: string }
) & {
  /** 会話に追加したリポジトリのルート（Issue #2420）。省略は作業フォルダ。 */
  root?: string;
};

export interface GitScreen extends GitChanges {
  token: string;
  repository: string;
  root: string;
  /** この会話で選べるルート（作業フォルダと追加したリポジトリ。Issue #2420）。 */
  choices?: string[];
  head: string;
  branch: string;
  branches: string[];
  preview?: { selection: GitSelection; diff: string };
}
