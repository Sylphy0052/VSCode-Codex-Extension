#!/usr/bin/env bash
# ひえログを導入する。もう一度実行しても、保存済みの記録は消さない。
set -euo pipefail

cd "$(dirname "$0")"

if [ "$(id -u)" -ne 0 ]; then
  echo "管理者の権限で実行してください（sudo ./install.sh）" >&2
  exit 1
fi

code="$(sed -n 's/^store_code = "\(.*\)"$/\1/p' hielog.toml)"
if ! [[ "$code" =~ ^[0-9]{3}$ ]] || [ "$code" = "000" ]; then
  echo "店舗コードが正しくありません" >&2
  exit 1
fi

install -d /etc/hielog /var/lib/hielog
install -m 0644 hielog.toml /etc/hielog/hielog.toml
install -m 0755 hielogd /usr/local/bin/hielogd
install -m 0644 hielog.service /etc/systemd/system/hielog.service
systemctl daemon-reload
systemctl enable hielog.service
systemctl restart hielog.service
echo "導入が終わりました"
