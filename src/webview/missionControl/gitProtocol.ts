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

export type GitRequest =
  | { action: 'read' }
  | { action: 'preview'; token: string; selection: GitSelection }
  | { action: 'apply'; token: string };

export interface GitScreen extends GitChanges {
  token: string;
  repository: string;
  root: string;
  head: string;
  branch: string;
  branches: string[];
  preview?: { selection: GitSelection; diff: string };
}
