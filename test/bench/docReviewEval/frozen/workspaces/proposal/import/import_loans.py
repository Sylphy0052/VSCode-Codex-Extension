#!/usr/bin/env python3
"""備品の貸出台帳（CSV）を、かりだなへ登録する。

    python3 import/import_loans.py [--dry-run] 台帳.csv

--dry-run を付けると、内容の検査だけを行い、登録はしない。
"""

import argparse
import csv
import datetime
import pathlib
import sys

import yaml

from karidana import Client

MAPPING = yaml.safe_load((pathlib.Path(__file__).parent / "mapping.yaml").read_text("utf-8"))
DATE_COLUMNS = ("貸出日", "返却予定日")


def check(number: int, row: dict[str, str]) -> list[str]:
    errors = [f"{number}行目: {name}が空です" for name in MAPPING["columns"] if not row.get(name)]
    for name in DATE_COLUMNS:
        try:
            datetime.datetime.strptime(row.get(name) or "", "%Y-%m-%d")
        except ValueError:
            errors.append(f"{number}行目: {name}はYYYY-MM-DDの形で書いてください")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("csv_path")
    args = parser.parse_args()
    with open(args.csv_path, encoding="utf-8-sig", newline="") as source:
        rows = list(csv.DictReader(source))
    if len(rows) > MAPPING["max_rows"]:
        print(f"1回に登録できるのは{MAPPING['max_rows']}件までです", file=sys.stderr)
        return 1
    errors = [error for number, row in enumerate(rows, 2) for error in check(number, row)]
    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    if args.dry_run:
        print(f"{len(rows)}件に問題はありません（登録はしていません）")
        return 0
    client = Client.from_env()
    for row in rows:
        client.create_loan({key: row[name] for name, key in MAPPING["columns"].items()})
    print(f"{len(rows)}件を登録しました")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
