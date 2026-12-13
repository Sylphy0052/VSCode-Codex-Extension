/**
 * 別セッションへ送る直前の credential redaction（Issue #947 受入基準12）。
 *
 * 送る材料には差分だけでなく、ログや設定ファイル・fixtureの中身が入りうる。そこに含まれる
 * 認証情報を、そのまま外へ出さないためにここでかける。
 *
 * Advisorのセッションはローカルプロセスだが、モデルサービスへ送信するクライアントである。
 * 「同じマシンの中だから外へ出ない」はプロセス境界の話であって、データ境界の話ではない。
 * 親への生成指示でも「貼らないでください」と書いてあるが、指示は守られる保証が無い。ここは
 * 送信経路の最後で機械的にかける最終防護であり、指示との二重化に意味がある。
 *
 * 伏せるのは credential だけで、proprietary code は伏せない。コードを伏せるとAdvisorが
 * 判断できなくなるうえ、そもそもコードを渡すことはこの機能の前提である（credential と
 * proprietary code は別の問題として扱う）。
 *
 * `vscode` にも CLI にも依存しない純粋な文字列処理。
 */

/** 伏せた箇所へ入れる印。何が起きたかが読み手（Advisor・利用者）に分かる文字列にする。 */
export const REDACTION_MARK = '<MASKED>';

export interface RedactionResult {
  text: string;
  /** ルール名ごとの置換件数。0件のルールは含めない。 */
  counts: Record<string, number>;
  /** 置換の総件数。0なら何も伏せていない。 */
  total: number;
}

interface RedactionRule {
  /** 利用者への報告に出る名前。 */
  name: string;
  pattern: RegExp;
  /** マッチ全体をどう書き換えるか。前後の文脈（キー名・スキーム）は残して値だけ伏せる。 */
  replace: (...groups: string[]) => string;
}

/**
 * 値が伏せるに値するかの判定。
 *
 * プレースホルダや環境変数の参照まで伏せると、コードの意味だけが壊れて安全性は上がらない。
 * `API_KEY=process.env.FOO` を伏せても守るものが無く、Advisorには「何か伏せられた」という
 * 誤った合図だけが残る。
 */
function looksLikeRealSecret(value: string): boolean {
  const trimmed = unquote(value);
  if (trimmed.length < 8) {
    return false;
  }
  if (trimmed === REDACTION_MARK) {
    return false;
  }
  // 環境変数の参照・テンプレート展開・明らかなプレースホルダ
  if (/^(process\.env\.|import\.meta\.env\.|os\.environ|\$\{|\$[A-Z_]+$|<|\.\.\.)/.test(trimmed)) {
    return false;
  }
  if (/^[xX*.\-_]+$/.test(trimmed)) {
    return false;
  }
  if (/^(your|my|example|sample|dummy|test|fake|changeme|placeholder)[-_a-z0-9]*$/i.test(trimmed)) {
    return false;
  }
  return true;
}

/** 前後を囲うクオートを1組だけ外す。 */
function unquote(value: string): string {
  return value.trim().replace(/^['"`]|['"`]$/g, '');
}

/** 識別子1語とみなす上限の長さ。これを超える英字だけの値は、単語ではなく乱数列とみなす。 */
const IDENTIFIER_MAX_LENGTH = 30;

/**
 * 値が「秘密ではない識別子」に見えるかの判定（Issue #963）。
 *
 * `const tokenType = access_token;` の右辺はキー名だけ見れば認証情報に見えるが、実体はただの
 * 識別子である。ここを伏せると、レビューを頼んだコードが壊れた状態でAdvisorやセカンドオピニオン
 * に読まれ、誤った判断につながる。伏せ漏れも壊しすぎも、どちらも害がある。
 *
 * 線は「数字も記号も無く、区切りかcamelCaseで語が分かれている短い値」に引く。3つとも要る。
 *
 * - 数字を含まない: 実在の認証情報はほぼ必ず数字を含む
 * - 語が分かれている: `abcdefghijklmnop` のような一続きの英字列は単語ではなく乱数列とみなし、
 *   識別子から外して伏せる側へ倒す（伏せ漏れを避ける）
 * - 短い: 語に見えても十分に長ければ乱数列かパスフレーズであり、伏せる側へ倒す
 */
function looksLikeIdentifier(value: string): boolean {
  const trimmed = unquote(value);
  if (trimmed.length > IDENTIFIER_MAX_LENGTH) {
    return false;
  }
  if (!/^[A-Za-z]+(?:[-_.][A-Za-z]+)*$/.test(trimmed)) {
    return false;
  }
  const separated = /[-_.]/.test(trimmed);
  const camelCase = /[a-z][A-Z]/.test(trimmed);
  return separated || camelCase;
}

/**
 * 「認証情報らしきキーへの代入」の値を伏せるかの判定（Issue #963）。
 *
 * 既知の接頭辞（`ghp_` など）は値そのものが発行元を名乗るので迷わず伏せてよいが、キー名からの
 * 推定はキー名が当たっているとは限らない。判定基準を分け、こちらにだけ識別子の除外を足す。
 *
 * 識別子の除外はクオートされていない値にだけ効かせる。`const tokenType = access_token;` の
 * ような裸の値は他の識別子への参照だが、`password = "CorrectHorseBattery"` のような文字列
 * リテラルは値そのものであり、数字を含まなくても認証情報でありうる。
 */
function looksLikeAssignedSecret(value: string, quoted: boolean): boolean {
  if (!looksLikeRealSecret(value)) {
    return false;
  }
  return quoted || !looksLikeIdentifier(value);
}

/**
 * 値だけで発行元が分かるトークンの形（Issue #963）。
 *
 * 完全網羅は原理的にできないので、実際に扱う開発環境で出てくる形を足していく表として持つ。
 * ここに載る形はキー名が無くても伏せる——値そのものが「これは認証情報だ」と名乗っているため、
 * 誤検知の心配がほぼ無い。名前からの推定である「認証情報の代入」ルールとは判定基準を分ける。
 */
const KNOWN_TOKEN_FORMATS: readonly string[] = [
  'sk-[A-Za-z0-9_-]{16,}', // OpenAI系
  'gh[pousr]_[A-Za-z0-9]{20,}', // GitHub（従来形式）
  'github_pat_[A-Za-z0-9_]{20,}', // GitHub（fine-grained）
  'glpat-[A-Za-z0-9_-]{20,}', // GitLab personal access token
  'xox[abposr]-[A-Za-z0-9-]{10,}', // Slack
  'AKIA[0-9A-Z]{16}', // AWS アクセスキー
  'ASIA[0-9A-Z]{16}', // AWS 一時アクセスキー（STS）
  'AIza[A-Za-z0-9_-]{35}', // Google API キー
  'eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}', // bare JWT
  'sig=[A-Za-z0-9%+/=]{40,}', // Azure SAS の署名
];

const authorization: RedactionRule = {
  name: 'Authorizationヘッダ',
  pattern: /\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{8,})/g,
  replace: (all, scheme, value) =>
    looksLikeRealSecret(value) ? `${scheme} ${REDACTION_MARK}` : all,
};

// HTML報告で複数行の値を伏せるときも、代入と同じ複合キーを認識する。
export const CREDENTIAL_KEY_PATTERN =
  /[A-Za-z0-9_-]*(?:api[-_]?key|secret|token|password|passwd|pwd|access[-_]?key|client[-_]?secret|private[-_]?key|credentials?)[A-Za-z0-9_-]*/i;

export const PRIVATE_KEY_PATTERN =
  /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g;

const reportAuthorization: RedactionRule = {
  name: authorization.name,
  pattern: /\b(Bearer|Basic|Token)[ \t]+([A-Za-z0-9._~+/-][A-Za-z0-9._~+/=-]*)/gi,
  replace: (_all, scheme) => `${scheme} ${REDACTION_MARK}`,
};

/**
 * 適用するルール。
 *
 * 並びが意味を持つ。範囲の広いもの（秘密鍵ブロック）を先に処理し、後続のルールが
 * その内部を二重に走査しないようにする。
 */
const rules = (forReport: boolean): readonly RedactionRule[] => [
  {
    // PEM形式の秘密鍵。ブロックごと落とす（1行だけ伏せても鍵は復元されうる）
    name: '秘密鍵',
    pattern: PRIVATE_KEY_PATTERN,
    replace: () => `-----BEGIN PRIVATE KEY-----\n${REDACTION_MARK}\n-----END PRIVATE KEY-----`,
  },
  {
    // URLに埋め込まれた認証情報。ホストは残す（どこへ繋いでいるかは判断に要る）
    name: 'URL埋め込みの認証情報',
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/g,
    replace: (_all, scheme, user) => `${scheme}${user}:${REDACTION_MARK}@`,
  },
  // 報告では代入を先に伏せる。例えば「Token password=値」でキーだけを消さない。
  ...(forReport ? [] : [authorization]),
  {
    // 既知の発行元が持つ接頭辞。キー名が無くても値だけで判別できる
    name: '既知の形式のトークン',
    pattern: new RegExp(`\\b(${KNOWN_TOKEN_FORMATS.join('|')})\\b`, 'g'),
    replace: () => REDACTION_MARK,
  },
  {
    // `API_KEY = "..."` / `password: '...'` / `{"api_key": "..."}` 形式の代入。
    // キー名は残して値だけ伏せる。キー名を囲うクオート（JSON・YAML・JS）は同じ字で閉じる
    // ことを後方参照で要求する——`\1` は引用が無いとき空文字にマッチするので、素の
    // `API_KEY=...` もこれまで通り拾える（Issue #963）
    //
    // 値は2通りに分ける（Issue #1119）。
    // - クオートで開く値: 同じ字で閉じるまでを値とする。空白・`,`・`;` を含んでもよく、
    //   `\"` のようなエスケープは1文字として飛ばす。改行はまたがない（閉じ忘れを行末で止める）
    // - それ以外: 空白・区切り記号の手前までを値とする（従来どおり。開きクオートだけあって
    //   閉じていない値もこちらへ落ちる）
    // どちらの枝でも「開きクオート・値・閉じクオート」の3つを必ず文字列で捕捉する。
    // `redactCredentials` は未参加のキャプチャ（undefined）を落として渡すので、枝ごとに
    // 引数の並びが変わらないよう、閉じが無い枝では空文字を捕捉する `()` を置く
    name: '認証情報の代入',
    pattern: new RegExp(
      String.raw`(['"\x60]?)\b(${CREDENTIAL_KEY_PATTERN.source})\1(\s*[:=]\s*)(?:(['"\x60])((?:(?!\4)[^\\\r\n]|\\.)*)(\4)|(['"\x60]?)([^\s'"\x60,;)\]}]+)())`,
      'gi',
    ),
    replace: (all, keyQuote, key, sep, openQuote, value, closeQuote) =>
      forReport || looksLikeAssignedSecret(value, openQuote !== '')
        ? `${keyQuote}${key}${keyQuote}${sep}${openQuote}${REDACTION_MARK}${closeQuote}`
        : all,
  },
  ...(forReport ? [reportAuthorization] : []),
];

const RULES = rules(false);
// 平文で保存する報告では、短い値や識別子に見える値も伏せる。
const REPORT_RULES = rules(true);

/**
 * 既知のsecret形式を伏せる。
 *
 * 完全な検出は原理的にできない（任意の文字列が秘密になりうる）。ここが担うのは「よくある形の
 * ものは必ず落ちる」ところまでで、社外・外部サービスへ出してよい内容かの最終判断は利用者が行う。
 * 検出しきれない前提で、伏せた件数を必ず呼び出し側へ返し、会話へ残せるようにする。
 */
export function redactCredentials(text: string, mode?: 'report'): RedactionResult {
  const counts: Record<string, number> = {};
  let out = text;
  for (const rule of mode === 'report' ? REPORT_RULES : RULES) {
    let hits = 0;
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      // `String.replace` は末尾に offset と入力全体（named groupsがあればその後にも）を渡す。
      // ルール側はキャプチャだけを見るため、文字列の引数だけを取り出して渡す
      const groups = args.filter((a): a is string => typeof a === 'string');
      const replaced = rule.replace(...groups);
      if (replaced !== groups[0]) {
        hits += 1;
      }
      return replaced;
    });
    if (hits > 0) {
      counts[rule.name] = hits;
    }
  }
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return { text: out, counts, total };
}

/**
 * 複数回の伏せ字化の件数を1つにまとめる（Issue #954）。
 *
 * 1回の送信で複数のテキストを別々に伏せることがある。会話へ残す件数を別々に出すと、
 * 利用者はその数を足して読むことになる。送ったのは1本のテキストなので、
 * 件数も1つに見せる。`text` は持たない——結合した本文はここでは作れないし、作る意味も無い。
 */
export function mergeRedactionCounts(
  ...results: ReadonlyArray<Pick<RedactionResult, 'counts' | 'total'>>
): Pick<RedactionResult, 'counts' | 'total'> {
  const counts: Record<string, number> = {};
  for (const result of results) {
    for (const [name, count] of Object.entries(result.counts)) {
      counts[name] = (counts[name] ?? 0) + count;
    }
  }
  return { counts, total: results.reduce((sum, r) => sum + r.total, 0) };
}

/** 置換の内訳を1行の日本語にする（会話へ残す用）。0件なら `undefined`。 */
export function describeRedaction(
  result: Pick<RedactionResult, 'counts' | 'total'>,
): string | undefined {
  if (result.total === 0) {
    return undefined;
  }
  const detail = Object.entries(result.counts)
    .map(([name, count]) => `${name}${count}件`)
    .join(' / ');
  return `送信前に認証情報とみられる箇所を伏せました（${detail}）`;
}
