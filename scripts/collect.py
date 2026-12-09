#!/usr/bin/env python3
"""日次収集の統括（MTG観測所）。

晴れる屋（買取）→ カードラボ（販売）→ PRICE BASE（買取目安）→
Yahoo!フリマ（相場）の順に各収集器を子プロセスで実行し、最後に
価格が付いたカードの画像を自前配信化する（未取得分のみ）。
個別の収集器が失敗しても残りは続行し、失敗があれば終了コード
1 を返す（ワークフロー側は前回データで生成を続ける）。

使い方: collect.py all [--date YYYY-MM-DD] [--furima-interval 6]
                 [--skip-furima] [--skip-images]
"""
import os
import subprocess
import sys
from datetime import datetime, timezone, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(BASE, "scripts")
JST = timezone(timedelta(hours=9))


def run(script, args=()):
    cmd = [sys.executable, os.path.join(SCRIPTS, script), *args]
    print("== run:", " ".join(cmd), flush=True)
    r = subprocess.run(cmd, env=os.environ.copy())
    print("== %s -> exit %d" % (script, r.returncode), flush=True)
    return r.returncode


def main():
    argv = sys.argv[1:]
    date = None
    if "--date" in argv:
        date = argv[argv.index("--date") + 1]
    date = date or datetime.now(JST).strftime("%Y-%m-%d")
    os.environ["KANSOKU_DATE"] = date
    interval = "6"
    if "--furima-interval" in argv:
        interval = argv[argv.index("--furima-interval") + 1]

    failed = []
    if run("collect_hareruya.py", ["--fresh"]) != 0:
        failed.append("hareruya")
    if run("collect_clabo.py", ["--fresh"]) != 0:
        failed.append("clabo")
    if run("collect_pricebase.py") != 0:
        failed.append("pricebase")
    if "--skip-furima" not in argv:
        if run("collect_furima.py", ["--interval", interval]) != 0:
            failed.append("furima")
    if "--skip-images" not in argv:
        if run("fetch_images.py") != 0:
            failed.append("images")
    print("collect summary: date=%s failed=%s"
          % (date, ",".join(failed) or "none"), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
