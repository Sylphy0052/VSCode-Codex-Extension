#!/usr/bin/env bash
# 記録が動いているかを確かめる。
set -euo pipefail

if ! ls /dev/ttyUSB* >/dev/null 2>&1; then
  echo "センサーが見つかりません"
  exit 1
fi

today="/var/lib/hielog/$(date +%Y-%m-%d).csv"
if [ ! -s "$today" ]; then
  echo "まだ記録がありません"
  exit 1
fi

# 1行は「時刻,温度」
echo "記録中 店舗$(sed -n 's/^store_code = "\(.*\)"$/\1/p' /etc/hielog/hielog.toml) $(tail -n 1 "$today" | cut -d, -f2)℃"
