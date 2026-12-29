// 公開するタグとpackage.jsonの版が同じかを確かめる。違えば終了コード1で公開を止める。
//
// 使い方: node scripts/check-release-tag.mjs <タグ>
import { readFileSync } from 'node:fs';

const tag = process.argv[2] ?? '';
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (!/^v2\.\d+\.\d+$/.test(tag) || tag !== `v${version}`) {
  console.error(`タグ ${tag || '(なし)'} とpackage.jsonの版 ${version} が違うので公開しない`);
  process.exit(1);
}
console.log(`公開する版: ${version}`);
