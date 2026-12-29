#!/usr/bin/env bash
# 仮想ディスプレイの上で、専用のプロファイルを持つVS Codeを起動し、拡張機能を実際に動かして確かめる。
# 普段のVS Codeの設定・会話には触れない。
set -euo pipefail
cd "$(dirname "$0")/.."
exec xvfb-run -a node test/e2e/run.mjs "$@"
