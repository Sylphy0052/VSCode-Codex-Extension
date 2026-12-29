// package.jsonとpackage-lock.jsonの版を上げる。
//
// 使い方: node scripts/bump-version.mjs [patch|minor]
//   patch（既定）: PRごと。minor: 作り直し版の「順」が1つ合格したとき（Issue #2943）
import { readFileSync, writeFileSync } from 'node:fs';

const kind = process.argv[2] ?? 'patch';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.version);
if (match === null) throw new Error(`版の形が違う: ${pkg.version}`);
const [major, minor, patch] = match.slice(1).map(Number);
if (major >= 2026) throw new Error(`日付で採番した旧版の番号は上げられない: ${pkg.version}`);
if (kind !== 'patch' && kind !== 'minor') throw new Error(`patchかminorを指定する: ${kind}`);

const version = kind === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
pkg.version = version;
lock.version = version;
lock.packages[''].version = version;
writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
writeFileSync('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
console.log(`version: ${version}`);
