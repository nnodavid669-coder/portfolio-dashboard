# -*- coding: utf-8 -*-
"""
将云端（每日 16:20 自动收盘归档）新增的无交易日记录安全同步回写至桌面 Excel：
- 写回前自动将桌面原 Excel 完整备份到 portfolio-web/backups/
- 仅在桌面 Excel 尚不存在的日期行填入蓝色手工输入字段，绝不覆盖您已手工编辑的日期或原有公式！
- 方便在「某日发生买卖交易」前一键对齐最新桌面账本，改完当日交易再双击「一键发布到GitHub.bat」即可。
"""

import datetime
import json
import shutil
import sys
import urllib.error
import urllib.request
import warnings
from pathlib import Path

import openpyxl
from copy import copy

warnings.filterwarnings("ignore", category=UserWarning, module="openpyxl")

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from auto_daily_close import decrypt_enc_file  # noqa: E402
from build_and_encrypt import (  # noqa: E402
    DEFAULT_SUPABASE_API_URL,
    DEFAULT_SUPABASE_PUBLISHABLE_KEY,
    ENV_FILE,
    OUT_ENC_JSON,
    PROJECT_ROOT,
    load_env_file,
    to_date_str,
)


def fetch_portfolio_from_supabase(password: str, api_url: str, pub_key: str) -> dict:
    """直接从 Supabase PostgreSQL 云数据库拉取最新组合快照"""
    req = urllib.request.Request(
        api_url,
        data=json.dumps({"action": "login", "password": password}).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "apikey": pub_key,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=25) as resp:
        body = json.loads(resp.read().decode("utf-8"))
        if not body.get("ok") or not body.get("portfolio"):
            raise RuntimeError("云端接口返回数据异常")
        return body["portfolio"]


def copy_row_style(ws, src_row: int, dst_row: int, max_col: int):
    """复制模板行样式与公式（行号自动向下偏移 1 行）"""
    import re

    row_diff = dst_row - src_row
    ws.row_dimensions[dst_row].height = ws.row_dimensions[src_row].height

    def shift_formula(fml: str) -> str:
        # 仅平移相对行号（不带 $ 的行号）
        def repl(m):
            col_part, row_num = m.group(1), int(m.group(2))
            if row_num == src_row:
                return f"{col_part}{dst_row}"
            if row_num == src_row - 1:
                return f"{col_part}{dst_row - 1}"
            return m.group(0)

        return re.sub(r"(\$?[A-Z]{1,3})(\d+)", repl, fml)

    for c in range(2, max_col + 1):
        src = ws.cell(src_row, c)
        dst = ws.cell(dst_row, c)
        if src.has_style:
            dst.font = copy(src.font)
            dst.fill = copy(src.fill)
            dst.border = copy(src.border)
            dst.alignment = copy(src.alignment)
            dst.number_format = src.number_format
        if isinstance(src.value, str) and src.value.startswith("="):
            dst.value = shift_formula(src.value)


def sync_encrypted_to_excel(excel_path: Path, password: str, api_url: str, pub_key: str):
    if not excel_path.exists():
        raise FileNotFoundError(f"未找到桌面 Excel：{excel_path}")

    # 优先直连 Supabase PostgreSQL 获取含 16:20 自动收盘与网页端在线录入在内的全量最新记录
    try:
        print("[数据拉取] 正在从 Supabase PostgreSQL 云数据库读取最新记录...")
        payload = fetch_portfolio_from_supabase(password, api_url, pub_key)
        print(f"[数据拉取] 已获取云库数据：最新日期 {payload['meta']['latestDate']}（共 {payload['meta']['tradingDays']} 个交易日）")
    except Exception as exc:
        print(f"[提示] 云端直连失败（{exc}），自动回退读取本地加密备份...")
        payload = decrypt_enc_file(OUT_ENC_JSON, password)

    # 先完整备份桌面 Excel
    backup_dir = PROJECT_ROOT / "backups"
    backup_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_file = backup_dir / f"{excel_path.stem}_backup_{ts}{excel_path.suffix}"
    shutil.copy2(excel_path, backup_file)
    print(f"[安全备份] 原桌面 Excel 已备份至：{backup_file}")

    wb = openpyxl.load_workbook(excel_path)
    ws_hd = wb["每日持仓明细"]
    ws_lg = wb["每日资产台账"]

    # 1. 识别桌面 Excel 已有持仓明细日期
    existing_hd_dates = set()
    last_hd_data_row = 6
    for r in range(7, ws_hd.max_row + 1):
        dt = to_date_str(ws_hd.cell(r, 2).value)
        code = ws_hd.cell(r, 3).value
        if dt and code:
            existing_hd_dates.add(dt)
            last_hd_data_row = r

    # 仅追加桌面 Excel 中尚不存在的新日期持仓
    added_hd_rows = 0
    next_hd_row = last_hd_data_row + 1
    for dt in sorted(payload["holdingsByDate"].keys()):
        if dt in existing_hd_dates:
            continue
        for h in payload["holdingsByDate"][dt]:
            if next_hd_row > ws_hd.max_row:
                copy_row_style(ws_hd, next_hd_row - 1, next_hd_row, 15)
            ws_hd.cell(next_hd_row, 2).value = datetime.date.fromisoformat(dt)
            ws_hd.cell(next_hd_row, 3).value = str(h["code"])
            ws_hd.cell(next_hd_row, 4).value = h["name"]
            ws_hd.cell(next_hd_row, 5).value = h["sector"]
            ws_hd.cell(next_hd_row, 6).value = h["shares"]
            ws_hd.cell(next_hd_row, 7).value = h["costPrice"]
            ws_hd.cell(next_hd_row, 8).value = h["closePrice"]
            ws_hd.cell(next_hd_row, 14).value = h.get("note") or "云端16:20自动同步"
            next_hd_row += 1
            added_hd_rows += 1

    # 2. 同步每日资产台账（优先填入已预排好的对应日期行，没有则追加在末尾）
    ledger_row_by_date = {}
    last_lg_row = 6
    last_manual_cash_date = ""
    for r in range(7, ws_lg.max_row + 1):
        dt = to_date_str(ws_lg.cell(r, 2).value)
        if dt:
            ledger_row_by_date[dt] = r
            last_lg_row = r
            if ws_lg.cell(r, 5).value is not None or ws_lg.cell(r, 6).value is not None:
                last_manual_cash_date = max(last_manual_cash_date, dt)

    added_lg_days = 0
    for row in payload["dailyLedger"]:
        dt = row["date"]
        # 跳过早期由转账自动承接且桌面刻意留空的旧日期（如建账首日）
        if dt <= last_manual_cash_date and dt in ledger_row_by_date:
            continue
        if dt in ledger_row_by_date:
            r = ledger_row_by_date[dt]
            # 如果该日尚未手填现金，则回填云端记录的现金余额与备注
            if ws_lg.cell(r, 5).value is None and ws_lg.cell(r, 6).value is None:
                ws_lg.cell(r, 5).value = row["availCash"]
                if row.get("repoCash"):
                    ws_lg.cell(r, 6).value = row["repoCash"]
                if not ws_lg.cell(r, 18).value and row.get("note"):
                    ws_lg.cell(r, 18).value = row["note"]
                added_lg_days += 1
        else:
            last_lg_row += 1
            copy_row_style(ws_lg, last_lg_row - 1, last_lg_row, 24)
            ws_lg.cell(last_lg_row, 2).value = datetime.date.fromisoformat(dt)
            ws_lg.cell(last_lg_row, 5).value = row["availCash"]
            if row.get("repoCash"):
                ws_lg.cell(last_lg_row, 6).value = row["repoCash"]
            ws_lg.cell(last_lg_row, 18).value = row.get("note") or "云端16:20自动同步"
            added_lg_days += 1

    # 3. 增量同步网页端新增的银证转账/分红流水（按 日期+类型+金额 判重，绝不覆盖已有行）
    ws_tr = wb["银证转账与分红"]
    existing_tr_keys = set()
    last_tr_row = 6
    max_tr_seq = 0
    for r in range(7, ws_tr.max_row + 1):
        dt = to_date_str(ws_tr.cell(r, 3).value)
        tp = str(ws_tr.cell(r, 4).value or "").strip()
        amt = ws_tr.cell(r, 5).value
        seq = ws_tr.cell(r, 2).value
        if isinstance(seq, (int, float)):
            max_tr_seq = max(max_tr_seq, int(seq))
        if dt and amt is not None:
            existing_tr_keys.add((dt, tp, round(abs(float(amt)), 2)))
            last_tr_row = r

    added_tr_rows = 0
    for tr in payload.get("transfers", []):
        key = (tr["date"], tr["type"], round(abs(float(tr["amount"])), 2))
        if key in existing_tr_keys:
            continue
        last_tr_row += 1
        max_tr_seq += 1
        if last_tr_row > ws_tr.max_row:
            copy_row_style(ws_tr, last_tr_row - 1, last_tr_row, 8)
        ws_tr.cell(last_tr_row, 2).value = max_tr_seq
        ws_tr.cell(last_tr_row, 3).value = datetime.date.fromisoformat(tr["date"])
        ws_tr.cell(last_tr_row, 4).value = tr["type"]
        ws_tr.cell(last_tr_row, 5).value = float(tr["amount"])
        ws_tr.cell(last_tr_row, 7).value = tr.get("bank", "")
        ws_tr.cell(last_tr_row, 8).value = tr.get("note", "")
        existing_tr_keys.add(key)
        added_tr_rows += 1

    if added_hd_rows == 0 and added_lg_days == 0 and added_tr_rows == 0:
        print("[完成] 桌面 Excel 已与 Supabase 云数据库保持一致，无需补录。")
        return

    wb.save(excel_path)
    print(f"[同步成功] 已向桌面 Excel 补录 {added_hd_rows} 条持仓明细、{added_lg_days} 天现金台账、{added_tr_rows} 条资金流水！")
    print("           您现在可以打开桌面 Excel 查看存档或修改，如需将 Excel 反向覆盖云库请双击「一键发布到GitHub.bat」。")


def main():
    cfg = load_env_file(ENV_FILE)
    excel_path = Path(cfg.get("EXCEL_PATH") or (Path.home() / "Desktop" / "每日股票账户持股与现金余额记录表.xlsx"))
    password = cfg.get("PORTFOLIO_PASSWORD", "")
    api_url = cfg.get("SUPABASE_API_URL") or DEFAULT_SUPABASE_API_URL
    pub_key = cfg.get("SUPABASE_PUBLISHABLE_KEY") or DEFAULT_SUPABASE_PUBLISHABLE_KEY
    if not password:
        raise ValueError("请在 .env.publish 中配置 PORTFOLIO_PASSWORD")
    sync_encrypted_to_excel(excel_path, password, api_url, pub_key)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"\n[错误] {exc}", file=sys.stderr)
        sys.exit(1)
