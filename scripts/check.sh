#!/usr/bin/env bash
# マージ前の検査。CIも同じものを使う。
# 書式・lint・型・テストを同時に走らせ、1つでも落ちたら失敗にする。全部通ったらビルドする。
set -uo pipefail
cd "$(dirname "$0")/.."

logs="$(mktemp -d)"
trap 'rm -rf "$logs"' EXIT

names=(format:check lint typecheck test)
pids=()
for name in "${names[@]}"; do
  npm run --silent "$name" >"$logs/${name//:/-}" 2>&1 &
  pids+=("$!")
done

failed=0
for i in "${!names[@]}"; do
  if wait "${pids[$i]}"; then
    echo "ok   ${names[$i]}"
  else
    failed=1
    echo "FAIL ${names[$i]}"
    tail -n 200 "$logs/${names[$i]//:/-}"
  fi
done
[ "$failed" -eq 0 ] || exit 1

npm run --silent build
