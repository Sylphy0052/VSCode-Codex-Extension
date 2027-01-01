/** 配布・配備・クラウド・データベースのコマンドのうち、利用者に聞く物。 */
import { irreversible, operands, publish, security, type Finding } from './finding';

type Rule = readonly [test: RegExp, finding: Finding];

const deploy = publish('外へ配布するか、動いている環境へ反映する');
const erase = irreversible('動いている環境の物を消す');
const secret = security('認証情報を扱う');

const PACKAGES: readonly Rule[] = [
  [/^(?:publish|dist-tag|deprecate|owner|access|yank|push|upload)\b/, deploy],
  [/^(?:run|run-script) \S*(?:publish|release|deploy)/, deploy],
  [/^(?:nuget push|deploy)\b/, deploy],
  [/^unpublish\b/, erase],
  [/^(?:login|logout|adduser|token|signin)\b/, secret],
  [/^config set \S*(?:auth|token|password)/i, secret],
];
const CLUSTER: readonly Rule[] = [
  [/^(?:apply|create|replace|patch|edit|scale|rollout|set|annotate|label|expose|run)\b/, deploy],
  [/^(?:delete|drain)\b/, erase],
  [/^(?:get|describe) \S*secret|^config view\b/, secret],
];
const CLOUD: readonly Rule[] = [
  [/(?:^|[ -])(?:delete|terminate|destroy|remove|purge|rm|rb)(?:-|\b)/, erase],
  [
    /(?:^| )(?:auth|configure|login|secrets?|secretsmanager|get-(?:access-token|session-token|parameters?))\b/,
    secret,
  ],
  [
    /(?:^| )(?:cp|mv|mb|sync|deploy|create|update|set|add|put|modify|publish|send|start|stop|reboot|invoke|run|restart|up|promote)(?:-|\b)/,
    deploy,
  ],
];
const STACK: readonly Rule[] = [
  [/^(?:destroy|down|remove|state rm)\b/, erase],
  [/^(?:apply|up|import|deploy|push|login)\b/, deploy],
];
const HOSTING: readonly Rule[] = [
  [/^(?:deploy|publish|promote|rollback|alias|hosting|functions:deploy|pages)\b/, deploy],
  [/^(?:delete|remove|rm|destroy)\b/, erase],
  [/^(?:login|secret|secrets|env)\b/, secret],
];
const RULES: Record<string, readonly Rule[]> = {
  ...Object.fromEntries(
    (
      'npm pnpm yarn bun cargo gem twine uv poetry flit hatch dotnet mvn gradle vsce ovsx ' +
      'nuget lerna changeset'
    )
      .split(' ')
      .map((name) => [name, PACKAGES]),
  ),
  ...Object.fromEntries('kubectl oc'.split(' ').map((name) => [name, CLUSTER])),
  ...Object.fromEntries('aws gcloud az gsutil doctl'.split(' ').map((name) => [name, CLOUD])),
  ...Object.fromEntries(
    'terraform tofu terragrunt pulumi serverless sls cdk eb'.split(' ').map((n) => [n, STACK]),
  ),
  ...Object.fromEntries(
    'firebase vercel netlify fly flyctl wrangler heroku'.split(' ').map((name) => [name, HOSTING]),
  ),
  helm: [
    [/^(?:install|upgrade|rollback|push)\b/, deploy],
    [/^(?:uninstall|delete)\b/, erase],
  ],
  'redis-cli': [[/\bflush(?:all|db)\b/i, irreversible('データベースの中身を消す')]],
  pass: [[/^(?!ls\b|find\b|help\b)./, secret]],
  op: [[/^(?:read|item|document|inject|run)\b/, secret]],
  vault: [[/^(?!status\b|version\b)./, secret]],
  security: [[/^(?:find|dump|export|unlock)/, secret]],
  'ssh-add': [[/^/, secret]],
  'ssh-copy-id': [[/^/, secret]],
};

const CONTAINERS = new Set(['docker', 'podman', 'nerdctl', 'docker-compose']);

function reviewContainer(name: string, args: readonly string[]): Finding[] {
  const all = operands(args, ['-f', '--file', '-p', '--project-name', '-c', '--context', '-H']);
  const [first = '', second = ''] = name === 'docker-compose' ? ['compose', ...all] : all;
  const found: Finding[] = [];
  // `image push`のほか、知らない指定の値が前に残ることがある
  const isPushing = all.slice(0, 3).includes('push');
  // `docker build --push`と`docker buildx build --push`
  const isBuilt = /^(?:build|buildx)$/.test(first) && args.includes('--push');
  if (isPushing || isBuilt) found.push(publish('コンテナのイメージを送る'));
  const isVolume = first === 'volume' && /^(?:rm|remove|prune)$/.test(second);
  const isPrune = first === 'system' && second === 'prune';
  const isDown =
    first === 'compose' &&
    /^(?:down|rm)$/.test(second) &&
    args.some((arg) => arg === '-v' || arg === '--volumes');
  if (isVolume || isPrune || isDown) found.push(irreversible('コンテナのデータを消す'));
  if (first === 'login' || first === 'secret') found.push(secret);
  return found;
}

const TAKING = (
  '--registry -w --workspace --filter -F -C --prefix --dir --cwd --tag --access --otp -p --package ' +
  '--manifest-path --token --region --profile --project --context -n --namespace --kubeconfig -chdir'
).split(' ');
/** 間に入る語（`yarn workspace <名前> publish`、`cargo +nightly publish`など）を外す。 */
function plainWords(args: readonly string[]): string {
  const words = operands(args, TAKING);
  while (words.length > 0) {
    const [first = ''] = words;
    if (first === 'workspace') words.splice(0, 2);
    else if (
      /^(?:workspaces|foreach|recursive|npm|image|compose|manifest|plugin|\+.*)$/.test(first)
    )
      words.shift();
    else break;
  }
  return words.join(' ');
}

export const isRemote = (name: string): boolean =>
  CONTAINERS.has(name) || Object.hasOwn(RULES, name);

export function reviewRemote(name: string, args: readonly string[]): Finding[] {
  if (CONTAINERS.has(name)) return reviewContainer(name, args);
  if (!Object.hasOwn(RULES, name)) return [];
  const words = plainWords(args);
  return (RULES[name] ?? [])
    .filter(([test]) => test.test(words))
    .slice(0, 1)
    .map(([, finding]) => finding);
}

const SQL_CLIENTS = new Set(
  (
    'psql mysql mariadb sqlite3 sqlcmd sqlplus duckdb clickhouse clickhouse-client mongosh mongo ' +
    'cqlsh bq prisma'
  ).split(' '),
);
export const isSqlClient = (name: string): boolean => SQL_CLIENTS.has(name);

/** SQLなどの文が、表やデータベースを消すか。 */
export function erasesData(text: string): boolean {
  return (
    /\bdrop\s+(?:table|database|schema|view|index|role|user|column|collection)\b/i.test(text) ||
    /\btruncate\s+(?:table\s+)?[\w."`[]/i.test(text) ||
    /\bdelete\s+from\s+[\w."`[\]]+\s*(?:;|$)/i.test(text) ||
    /\bdrop(?:Database|Collection)?\(\)/.test(text)
  );
}
