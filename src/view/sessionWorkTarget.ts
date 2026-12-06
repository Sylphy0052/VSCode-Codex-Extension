import { detectForgeHost, type ForgeHost } from '../orchestrator/forge';
import { nodeGitCommandRunner } from '../orchestrator/worktree';

type TargetKind = 'issue' | 'pr' | 'mr';

interface Repository {
  forge: ForgeHost;
  host: string;
  path: string;
}

export interface SessionWorkTarget {
  repository: Repository;
  kind: TargetKind;
  number: number;
}

const WORK_URL = /(?:(?<![A-Za-z])(Issue|PR|MR)[ \t]+)?(https?:\/\/[^\s<>()[\]{}"'、。]+)/giu;
const GITHUB_TARGET = /^\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)(?:\/|$)/u;
const GITLAB_TARGET = /^\/(.+)\/-\/(issues|merge_requests)\/(\d+)(?:\/|$)/u;
const SHORT_TARGET =
  /(?<![\w./@#!-])(?:(?<label>issue|pr|mr)[ \t]*(?<mark>[#!])?|(?:(?<path>[\w.-]+(?:\/[\w.-]+)+))?(?<shortMark>[#!]))(?<number>\d+)(?![\w/#!-]|\.\d)/giu;
const THIS_TARGET =
  /(?:この|同じ)(Issue|PR|MR)(?![A-Za-z\d])(?:[ \t]*(以外|を除|(?:で(?:は|も)?|じゃ)(?:なく|ない|ありません)|と(?:は|も)?(?:別|異な|違)))?/giu;

function repository(forge: ForgeHost, host: string, path: string): Repository | undefined {
  const normalized = path.replace(/\.git$/u, '');
  if (
    !/^[\w.-]+(?:\/[\w.-]+)+$/u.test(normalized) ||
    normalized.split('/').some((part) => part === '.' || part === '..') ||
    (forge === 'github' && normalized.split('/').length !== 2)
  ) {
    return undefined;
  }
  return { forge, host, path: forge === 'github' ? normalized.toLowerCase() : normalized };
}

export async function resolveSessionRepository(
  cwd: string | undefined,
): Promise<Repository | undefined> {
  if (cwd === undefined) return undefined;
  const result = await nodeGitCommandRunner.run(['remote', 'get-url', 'origin'], cwd, {
    timeoutMs: 2_000,
  });
  if (result.code !== 0) return undefined;
  const remote = result.stdout.trim();
  const scp = /^[^@\s]+@([^:/\s]+):([^\s]+)$/u.exec(remote);
  try {
    const url = new URL(scp === null ? remote : `ssh://${scp[1]}/${scp[2]}`);
    const forge = detectForgeHost(url.href);
    if (forge === undefined || !['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) {
      return undefined;
    }
    return repository(forge, url.host, url.pathname.slice(1).replace(/\/$/u, ''));
  } catch {
    return undefined;
  }
}

function workUrl(raw: string): SessionWorkTarget | undefined {
  try {
    const url = new URL(raw.replace(/[.,;:]+$/u, ''));
    const forge = detectForgeHost(url.href);
    if (forge === undefined || url.username !== '' || url.password !== '') return undefined;
    const match = (forge === 'github' ? GITHUB_TARGET : GITLAB_TARGET).exec(url.pathname);
    if (match === null) return undefined;
    const repo = repository(forge, url.host, match[1]!);
    const number = Number(match[3]);
    if (repo === undefined || !Number.isSafeInteger(number) || number <= 0) return undefined;
    const kind = match[2] === 'pull' ? 'pr' : match[2] === 'merge_requests' ? 'mr' : 'issue';
    return { repository: repo, kind, number };
  } catch {
    return undefined;
  }
}

export function hasWorkUrl(text: string): boolean {
  return [...text.matchAll(WORK_URL)].some((match) => workUrl(match[2]!) !== undefined);
}

function sameRepository(a: Repository, b: Repository): boolean {
  return a.forge === b.forge && a.host === b.host && a.path === b.path;
}

export function sameSessionWorkTarget(a: SessionWorkTarget, b: SessionWorkTarget): boolean {
  return a.kind === b.kind && a.number === b.number && sameRepository(a.repository, b.repository);
}

export function sessionWorkTarget(
  user: string,
  assistant: string,
  origin: Repository | undefined,
  previous: SessionWorkTarget | undefined,
  hasWorkReference: (text: string) => boolean,
): SessionWorkTarget | undefined {
  const targets: SessionWorkTarget[] = [];
  const mentions: TargetKind[] = [];
  let unresolved = false;
  const scan = (text: string): boolean => {
    let mentioned = false;
    const remaining = text
      .replace(WORK_URL, (_match: string, label: string | undefined, url: string) => {
        const target = workUrl(url);
        if (target !== undefined && (label === undefined || label.toLowerCase() === target.kind)) {
          targets.push(target);
        } else if (
          label !== undefined ||
          /\/(?:issues|pull|pulls|merge_requests)(?:[/?#]|$)/iu.test(url)
        ) {
          unresolved = true;
        }
        return ' ';
      })
      .replace(SHORT_TARGET, (...args: unknown[]) => {
        const groups = args.at(-1) as Record<string, string | undefined>;
        const number = Number(groups['number']);
        const path = groups['path'];
        const label = groups['label']?.toLowerCase() as TargetKind | undefined;
        const mark = groups['mark'] ?? groups['shortMark'];
        const repo =
          origin === undefined || path === undefined
            ? origin
            : repository(origin.forge, origin.host, path);
        if (repo === undefined || !Number.isSafeInteger(number) || number <= 0) {
          unresolved = true;
          return ' ';
        }
        const kind =
          label ??
          (mark === '!'
            ? 'mr'
            : previous?.kind === 'pr' &&
                previous.number === number &&
                sameRepository(repo, previous.repository)
              ? 'pr'
              : 'issue');
        if (
          (mark === '!' && kind !== 'mr') ||
          (mark === '#' && kind === 'mr') ||
          (kind === 'pr' && repo.forge !== 'github') ||
          (kind === 'mr' && repo.forge !== 'gitlab')
        ) {
          unresolved = true;
        } else {
          targets.push({ repository: repo, kind, number });
        }
        return ' ';
      })
      .replace(THIS_TARGET, (_match: string, kind: string, exclusion: string | undefined) => {
        if (exclusion === undefined) {
          mentioned = true;
          mentions.push(kind.toLowerCase() as TargetKind);
        } else {
          unresolved = true;
        }
        return ' ';
      });
    unresolved ||= hasWorkReference(remaining);
    return mentioned;
  };
  const userMentioned = scan(user);
  if (userMentioned) {
    if (previous === undefined) return undefined;
    targets.push(previous);
  }
  if (targets.length === 0) return undefined;
  scan(assistant);
  const target = targets[0];
  return !unresolved &&
    target !== undefined &&
    targets.every((other) => sameSessionWorkTarget(target, other)) &&
    mentions.every((kind) => kind === target.kind)
    ? target
    : undefined;
}
