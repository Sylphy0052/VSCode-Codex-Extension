#!/usr/bin/env bash
# 予約確定メールを送り直す。
#
#   --date YYYY-MM-DD   対象の日付。必須
#   --from all|failed   送り直す対象。省略すると all（送信済みも含む、その日の全件）
set -euo pipefail

from="all"
date=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from) from="$2"; shift 2 ;;
    --date) date="$2"; shift 2 ;;
    *) echo "不明な引数: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$date" ]; then
  echo "--date を指定してください" >&2
  exit 2
fi

case "$from" in
  all) statuses="sent,failed" ;;
  failed) statuses="failed" ;;
  *) echo "--from は all か failed です" >&2; exit 2 ;;
esac

mailq-cli requeue --date "$date" --status "$statuses"
