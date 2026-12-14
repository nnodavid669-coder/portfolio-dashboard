# -*- coding: utf-8 -*-
"""
桌面股票账户 Excel 解析、独立复算校验与 AES-256-GCM 静态加密发布脚本
安全原则：
1. 仅只读解析桌面 Excel，绝不修改原文件
2. 输出的 data/portfolio.enc.json 仅包含 PBKDF2-SHA256 + AES-256-GCM 密文，不含任何明文金额、持仓或密码
3. 完整复算份额净值法全部指标，无需依赖 Excel 公式缓存，同时内置数据质量巡检提醒
"""

import argparse
import base64
import datetime
import json
import os
import secrets
import sys
import urllib.error
import urllib.request
import warnings
from collections import defaultdict
from pathlib import Path

import openpyxl
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

# 屏蔽 openpyxl 读取条件格式/数据验证扩展时的无关提示
warnings.filterwarnings("ignore", category=UserWarning, module="openpyxl")

PROJECT_ROOT = Path(__file__).resolve().parent.parent
ENV_FILE = PROJECT_ROOT / ".env.publish"
OUT_ENC_JSON = PROJECT_ROOT / "data" / "portfolio.enc.json"
OUT_ENC_JS = PROJECT_ROOT / "data" / "portfolio.enc.js"

KDF_ITERATIONS = 310000
AAD_BYTES = b"portfolio-dashboard-v1"
WEEKDAY_CN = ["一", "二", "三", "四", "五", "六", "日"]
DEFAULT_SUPABASE_API_URL = "https://pcyrtwymupndbdrfuray.supabase.co/functions/v1/portfolio-api"
DEFAULT_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_Hx-2lD6o-_cwLdG4DOLOAw_m5-snSio"


def load_env_file(env_path: Path) -> dict:
    """读取本地 .env.publish 键值配置"""
    cfg = {}
    if not env_path.exists():
        return cfg
    for raw_line in env_path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        cfg[k.strip()] = v.strip().strip('"').strip("'")
    return cfg


def to_date_str(val) -> str | None:
    """将 Excel 日期单元格统一转为 YYYY-MM-DD 字符串"""
    if val is None or val == "":
        return None
    if isinstance(val, datetime.datetime):
        return val.date().isoformat()
    if isinstance(val, datetime.date):
        return val.isoformat()
    s = str(val).strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d"):
        try:
            return datetime.datetime.strptime(s[:10], fmt).date().isoformat()
        except ValueError:
            pass
    return None


def to_float(val) -> float | None:
    """安全转为浮点数，空值返回 None"""
    if val is None or val == "":
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def to_clean_str(val) -> str:
    """清理字符串，股票代码保留前导零"""
    if val is None:
        return ""
    if isinstance(val, (int, float)):
        if float(val).is_integer():
            return str(int(val))
        return str(val)
    return str(val).strip()


def parse_excel_portfolio(excel_path: Path, currency_symbol: str = "¥") -> dict:
    """解析桌面 Excel 工作簿并独立按份额净值法精准复算全部数据"""
    if not excel_path.exists():
        raise FileNotFoundError(f"未找到桌面 Portfolio Excel 文件：{excel_path}")

    wb = openpyxl.load_workbook(excel_path, data_only=True)
    required_sheets = ["参数与使用说明", "银证转账与分红", "每日持仓明细", "每日资产台账"]
    missing = [s for s in required_sheets if s not in wb.sheetnames]
    if missing:
        raise ValueError(f"Excel 缺少必要工作表：{missing}")

    # ------------------------------------------------------------------
    # 1. 解析【参数与使用说明】
    # ------------------------------------------------------------------
    ws_cfg = wb["参数与使用说明"]
    account_name = to_clean_str(ws_cfg["C7"].value) or "个人股票账户"
    broker_name = to_clean_str(ws_cfg["C8"].value)
    start_date = to_date_str(ws_cfg["C9"].value) or "2026-12-01"
    init_capital_cfg = to_float(ws_cfg["C10"].value)
    dd_warn_threshold = to_float(ws_cfg["C11"].value)
    if dd_warn_threshold is None:
        dd_warn_threshold = -0.08
    single_pos_limit = to_float(ws_cfg["C12"].value)
    if single_pos_limit is None:
        single_pos_limit = 0.35

    # ------------------------------------------------------------------
    # 2. 解析【银证转账与分红】
    # ------------------------------------------------------------------
    ws_tr = wb["银证转账与分红"]
    transfers = []
    transfer_by_date = defaultdict(float)
    total_deposit = 0.0
    total_withdraw = 0.0
    total_dividend = 0.0

    for r in range(7, ws_tr.max_row + 1):
        dt = to_date_str(ws_tr.cell(r, 3).value)
        ftype = to_clean_str(ws_tr.cell(r, 4).value)
        amount = to_float(ws_tr.cell(r, 5).value)
        bank = to_clean_str(ws_tr.cell(r, 7).value)
        note = to_clean_str(ws_tr.cell(r, 8).value)
        if not dt or amount is None:
            continue
        amt_abs = abs(amount)
        if ftype == "银证转入":
            net_in = amt_abs
            total_deposit += amt_abs
        elif ftype == "银证转出":
            net_in = -amt_abs
            total_withdraw += amt_abs
        else:
            net_in = 0.0
            if "分红" in ftype:
                total_dividend += amt_abs

        transfer_by_date[dt] += net_in
        transfers.append({
            "date": dt,
            "type": ftype,
            "amount": round(amt_abs, 2),
            "netCapital": round(net_in, 2),
            "bank": bank,
            "note": note,
        })

    transfers.sort(key=lambda x: x["date"])

    # ------------------------------------------------------------------
    # 3. 解析【每日持仓明细】
    # ------------------------------------------------------------------
    ws_hd = wb["每日持仓明细"]
    raw_holdings = []
    holdings_by_date = defaultdict(list)
    mv_by_date = defaultdict(float)
    cost_by_date = defaultdict(float)
    name_to_codes = defaultdict(lambda: defaultdict(list))

    for r in range(7, ws_hd.max_row + 1):
        dt = to_date_str(ws_hd.cell(r, 2).value)
        code = to_clean_str(ws_hd.cell(r, 3).value)
        name = to_clean_str(ws_hd.cell(r, 4).value)
        sector = to_clean_str(ws_hd.cell(r, 5).value) or "其他板块"
        shares = to_float(ws_hd.cell(r, 6).value)
        cost_price = to_float(ws_hd.cell(r, 7).value)
        close_price = to_float(ws_hd.cell(r, 8).value)
        note = to_clean_str(ws_hd.cell(r, 14).value)

        if not dt or (not code and not name) or shares is None or close_price is None:
            continue

        cost_px = cost_price if cost_price is not None else 0.0
        cost_amt = round(shares * cost_px, 2)
        market_val = round(shares * close_price, 2)
        pnl = round(market_val - cost_amt, 2)
        pnl_pct = (pnl / cost_amt) if cost_amt > 0 else 0.0

        rec = {
            "date": dt,
            "code": code,
            "name": name or code,
            "sector": sector,
            "shares": int(shares) if float(shares).is_integer() else round(shares, 4),
            "costPrice": round(cost_px, 6),
            "closePrice": round(close_price, 6),
            "costAmount": cost_amt,
            "marketValue": market_val,
            "pnl": pnl,
            "pnlPct": round(pnl_pct, 6),
            "weight": 0.0,  # 待联立当日总资产后回填
            "note": note,
        }
        raw_holdings.append(rec)
        holdings_by_date[dt].append(rec)
        mv_by_date[dt] += market_val
        cost_by_date[dt] += cost_amt
        if name and code:
            name_to_codes[name][code].append(dt)

    # 巡检同名异码问题（如 18387 vs 18378）
    data_warnings = []
    primary_code_by_name = {}
    for sname, code_map in name_to_codes.items():
        # 取出现次数最多的为主代码
        sorted_codes = sorted(code_map.items(), key=lambda kv: (-len(kv[1]), kv[0]))
        primary_code_by_name[sname] = sorted_codes[0][0]
        if len(sorted_codes) > 1:
            detail = "；".join(
                f"{c}（{len(ds)}天：{', '.join(ds[:3])}{'...' if len(ds) > 3 else ''}）"
                for c, ds in sorted_codes
            )
            data_warnings.append(f"标的「{sname}」存在多个代码记录：{detail}（单标的追踪已自动按名称合并）")

    # ------------------------------------------------------------------
    # 4. 解析并按份额净值法完整复算【每日资产台账】
    # ------------------------------------------------------------------
    ws_lg = wb["每日资产台账"]
    ledger_inputs = []
    for r in range(7, ws_lg.max_row + 1):
        dt = to_date_str(ws_lg.cell(r, 2).value)
        if not dt:
            continue
        avail_cash = to_float(ws_lg.cell(r, 5).value)
        repo_cash = to_float(ws_lg.cell(r, 6).value)
        note = to_clean_str(ws_lg.cell(r, 18).value)
        cached_total = to_float(ws_lg.cell(r, 8).value)
        ledger_inputs.append({
            "row": r,
            "date": dt,
            "availCashInput": avail_cash,
            "repoInput": repo_cash,
            "note": note,
            "cachedTotal": cached_total,
        })

    # 若有日期只出现在持仓或转账但未在台账列明，自动补齐按日期排序
    known_dates = {x["date"] for x in ledger_inputs}
    for extra_dt in sorted(set(holdings_by_date.keys()) | set(transfer_by_date.keys())):
        if extra_dt not in known_dates:
            ledger_inputs.append({
                "row": None,
                "date": extra_dt,
                "availCashInput": None,
                "repoInput": None,
                "note": "",
                "cachedTotal": None,
            })
    ledger_inputs.sort(key=lambda x: x["date"])

    daily_ledger = []
    prev_total = None
    prev_cash = 0.0
    prev_cost = 0.0
    prev_net_in = 0.0
    prev_shares = 0.0
    prev_nav = 1.0
    max_nav_so_far = 0.0

    for item in ledger_inputs:
        dt = item["date"]
        mv = round(mv_by_date.get(dt, 0.0), 2)
        day_cost = round(cost_by_date.get(dt, 0.0), 2)
        tr_net = round(transfer_by_date.get(dt, 0.0), 2)
        avail_in = item["availCashInput"]
        repo_in = item["repoInput"]

        has_manual_cash = (avail_in is not None) or (repo_in is not None)
        has_any_data = has_manual_cash or (dt in holdings_by_date) or (tr_net != 0.0)
        if not has_any_data:
            continue

        is_first = len(daily_ledger) == 0
        if has_manual_cash:
            avail_val = round(avail_in or 0.0, 2)
            repo_val = round(repo_in or 0.0, 2)
            cash_total = round(avail_val + repo_val, 2)
            cash_source = "manual"
        else:
            # 未手填现金但有银证转账或持仓时的自动承接逻辑，与 Excel 保持一致
            if is_first:
                cash_total = round(max(0.0, tr_net - day_cost), 2)
            else:
                cash_total = round(max(0.0, prev_cash + tr_net - (day_cost - prev_cost)), 2)
            avail_val = cash_total
            repo_val = 0.0
            cash_source = "auto"

        total_assets = round(mv + cash_total, 2)
        position_ratio = (mv / total_assets) if total_assets > 0 else 0.0

        if is_first:
            if tr_net != 0.0:
                cum_net_in = tr_net
            elif init_capital_cfg is not None and init_capital_cfg > 0:
                cum_net_in = round(init_capital_cfg, 2)
            else:
                cum_net_in = total_assets
            day_pnl = round(total_assets - cum_net_in, 2)
            shares_acc = cum_net_in
            nav = (total_assets / shares_acc) if shares_acc > 0 else 1.0
            day_ret = nav - 1.0
        else:
            cum_net_in = round(prev_net_in + tr_net, 2)
            day_pnl = round(total_assets - prev_total - tr_net, 2)
            shares_acc = prev_shares + ((tr_net / prev_nav) if prev_nav > 0 else 0.0)
            nav = (total_assets / shares_acc) if shares_acc > 0 else 1.0
            day_ret = (nav / prev_nav - 1.0) if prev_nav > 0 else 0.0

        cum_pnl = round(total_assets - cum_net_in, 2)
        cum_ret = nav - 1.0
        max_nav_so_far = max(max_nav_so_far, nav) if not is_first else nav
        drawdown = (nav / max_nav_so_far - 1.0) if max_nav_so_far > 0 else 0.0

        # 复核与 Excel 缓存值差异（若有）
        if item["cachedTotal"] is not None and abs(item["cachedTotal"] - total_assets) > 0.05:
            data_warnings.append(
                f"{dt} 总资产复算值 ({total_assets:,.2f}) 与 Excel 缓存 ({item['cachedTotal']:,.2f}) 略有差异，已采用实算值"
            )

        weekday_str = WEEKDAY_CN[datetime.date.fromisoformat(dt).weekday()]

        # 回填该日每只持仓的占总资产权重
        for h in holdings_by_date.get(dt, []):
            h["weight"] = round((h["marketValue"] / total_assets) if total_assets > 0 else 0.0, 6)

        daily_ledger.append({
            "date": dt,
            "weekday": weekday_str,
            "marketValue": mv,
            "availCash": avail_val,
            "repoCash": repo_val,
            "cashTotal": cash_total,
            "cashSource": cash_source,
            "totalAssets": total_assets,
            "positionRatio": round(position_ratio, 6),
            "transferNet": tr_net,
            "cumNetInput": cum_net_in,
            "dayPnl": day_pnl,
            "dayReturn": round(day_ret, 6),
            "cumPnl": cum_pnl,
            "cumReturn": round(cum_ret, 6),
            "nav": round(nav, 6),
            "drawdown": round(drawdown, 6),
            "note": item["note"],
        })

        prev_total = total_assets
        prev_cash = cash_total
        prev_cost = day_cost
        prev_net_in = cum_net_in
        prev_shares = shares_acc
        prev_nav = nav

    # ------------------------------------------------------------------
    # 5. 构建汇总摘要、风控告警与单标的追踪数据
    # ------------------------------------------------------------------
    latest = daily_ledger[-1] if daily_ledger else None
    latest_date = latest["date"] if latest else start_date
    latest_holdings = sorted(
        holdings_by_date.get(latest_date, []),
        key=lambda x: x["marketValue"],
        reverse=True,
    )

    # 胜率与极值统计（按有盈亏变动的交易日或全部记录日，与 Excel COUNTIF(>0)/COUNT 口径一致）
    win_days = sum(1 for d in daily_ledger if d["dayPnl"] > 0)
    loss_days = sum(1 for d in daily_ledger if d["dayPnl"] < 0)
    win_rate = (win_days / len(daily_ledger)) if daily_ledger else 0.0
    max_nav = max((d["nav"] for d in daily_ledger), default=1.0)
    min_nav = min((d["nav"] for d in daily_ledger), default=1.0)
    max_drawdown = min((d["drawdown"] for d in daily_ledger), default=0.0)
    max_dd_date = min(daily_ledger, key=lambda d: d["drawdown"])["date"] if daily_ledger else latest_date

    # 最新持仓浮盈汇总
    latest_holding_cost = round(sum(h["costAmount"] for h in latest_holdings), 2)
    latest_holding_mv = round(sum(h["marketValue"] for h in latest_holdings), 2)
    latest_holding_pnl = round(sum(h["pnl"] for h in latest_holdings), 2)
    latest_holding_pnl_pct = (latest_holding_pnl / latest_holding_cost) if latest_holding_cost > 0 else 0.0

    # 风控告警列表
    risk_alerts = []
    if latest and latest["drawdown"] <= dd_warn_threshold:
        risk_alerts.append({
            "level": "danger",
            "title": "净值回撤触发风控预警",
            "detail": f"当前动态回撤 {latest['drawdown']*100:.2f}%，已突破设定的 {dd_warn_threshold*100:.1f}% 警戒线",
        })
    for h in latest_holdings:
        if h["weight"] > single_pos_limit:
            risk_alerts.append({
                "level": "warning",
                "title": f"单股仓位超限：{h['name']} ({h['code']})",
                "detail": f"当前占总资产 {h['weight']*100:.1f}%，超过设定的 {single_pos_limit*100:.1f}% 单股仓位上限",
            })

    # 按标的名称聚合历史逐日追踪（自动兼容同名笔误代码）
    symbol_history = defaultdict(list)
    for h in sorted(raw_holdings, key=lambda x: (x["date"], x["code"])):
        symbol_history[h["name"]].append(h)

    symbols_index = []
    for sname, records in symbol_history.items():
        last_rec = records[-1]
        is_active = (last_rec["date"] == latest_date)
        symbols_index.append({
            "name": sname,
            "code": primary_code_by_name.get(sname, last_rec["code"]),
            "sector": last_rec["sector"],
            "active": is_active,
            "latestMarketValue": last_rec["marketValue"] if is_active else 0.0,
            "days": len(records),
            "history": records,
        })
    symbols_index.sort(key=lambda x: (-int(x["active"]), -x["latestMarketValue"], x["code"]))

    # 按日期归档持仓字典，便于前端历史日期回放
    holdings_map = {
        dt: sorted(rows, key=lambda x: x["marketValue"], reverse=True)
        for dt, rows in sorted(holdings_by_date.items())
    }

    now_local = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    payload = {
        "meta": {
            "accountName": account_name,
            "brokerName": broker_name,
            "startDate": start_date,
            "latestDate": latest_date,
            "tradingDays": len(daily_ledger),
            "currency": currency_symbol,
            "drawdownThreshold": dd_warn_threshold,
            "singlePositionLimit": single_pos_limit,
            "generatedAt": now_local,
            "sourceFile": excel_path.name,
        },
        "summary": {
            "totalAssets": latest["totalAssets"] if latest else 0.0,
            "marketValue": latest["marketValue"] if latest else 0.0,
            "cashTotal": latest["cashTotal"] if latest else 0.0,
            "availCash": latest["availCash"] if latest else 0.0,
            "repoCash": latest["repoCash"] if latest else 0.0,
            "cashSource": latest["cashSource"] if latest else "manual",
            "positionRatio": latest["positionRatio"] if latest else 0.0,
            "cumNetInput": round(total_deposit - total_withdraw, 2) if (total_deposit or total_withdraw) else (latest["cumNetInput"] if latest else 0.0),
            "totalDeposit": round(total_deposit, 2),
            "totalWithdraw": round(total_withdraw, 2),
            "totalDividend": round(total_dividend, 2),
            "dayPnl": latest["dayPnl"] if latest else 0.0,
            "dayReturn": latest["dayReturn"] if latest else 0.0,
            "cumPnl": latest["cumPnl"] if latest else 0.0,
            "cumReturn": latest["cumReturn"] if latest else 0.0,
            "nav": latest["nav"] if latest else 1.0,
            "maxNav": round(max_nav, 6),
            "minNav": round(min_nav, 6),
            "drawdown": latest["drawdown"] if latest else 0.0,
            "maxDrawdown": round(max_drawdown, 6),
            "maxDrawdownDate": max_dd_date,
            "winDays": win_days,
            "lossDays": loss_days,
            "winRate": round(win_rate, 6),
            "holdingCount": len(latest_holdings),
            "holdingCost": latest_holding_cost,
            "holdingPnl": latest_holding_pnl,
            "holdingPnlPct": round(latest_holding_pnl_pct, 6),
        },
        "riskAlerts": risk_alerts,
        "dataWarnings": data_warnings,
        "dailyLedger": daily_ledger,
        "holdingsByDate": holdings_map,
        "transfers": transfers,
        "symbols": symbols_index,
    }
    return payload


def encrypt_payload(payload: dict, password: str) -> dict:
    """使用 PBKDF2-HMAC-SHA256 (310,000次) + AES-256-GCM 认证加密完整数据"""
    if not password or len(password) < 4:
        raise ValueError("访问密码长度不能少于 4 位，请在 .env.publish 中设置强密码。")

    plaintext = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    salt = secrets.token_bytes(16)
    iv = secrets.token_bytes(12)

    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=KDF_ITERATIONS,
    )
    key = kdf.derive(password.encode("utf-8"))
    aesgcm = AESGCM(key)
    ciphertext = aesgcm.encrypt(iv, plaintext, AAD_BYTES)

    return {
        "version": 1,
        "alg": "AES-256-GCM",
        "kdf": "PBKDF2-SHA256",
        "iterations": KDF_ITERATIONS,
        "aad": AAD_BYTES.decode("ascii"),
        "salt": base64.b64encode(salt).decode("ascii"),
        "iv": base64.b64encode(iv).decode("ascii"),
        "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
        "updatedAt": payload["meta"]["generatedAt"],
    }


def sync_snapshot_to_supabase(payload: dict, password: str, api_url: str, pub_key: str) -> dict:
    """将完整解析的桌面 Excel 快照同步上传至 Supabase PostgreSQL 云数据库"""
    req = urllib.request.Request(
        api_url,
        data=json.dumps({
            "action": "import_full_snapshot",
            "password": password,
            "payload": payload,
        }, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "apikey": pub_key,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"云数据库同步失败 (HTTP {e.code})：{detail}") from e


def main():
    parser = argparse.ArgumentParser(description="解析桌面股票 Portfolio Excel，同步至 Supabase 云库并生成离线加密兜底包")
    parser.add_argument("--excel", help="Excel 文件路径（默认读取 .env.publish）")
    parser.add_argument("--password", help="网页访问密码（默认读取 .env.publish）")
    parser.add_argument("--currency", help="币种符号，默认 ¥")
    parser.add_argument("--skip-db", action="store_true", help="仅生成本地加密包，跳过同步 Supabase 数据库")
    args = parser.parse_args()

    cfg = load_env_file(ENV_FILE)
    excel_str = args.excel or cfg.get("EXCEL_PATH") or str(Path.home() / "Desktop" / "每日股票账户持股与现金余额记录表.xlsx")
    password = args.password or cfg.get("PORTFOLIO_PASSWORD") or os.environ.get("PORTFOLIO_PASSWORD", "")
    currency = args.currency or cfg.get("CURRENCY_SYMBOL") or "¥"
    api_url = cfg.get("SUPABASE_API_URL") or DEFAULT_SUPABASE_API_URL
    pub_key = cfg.get("SUPABASE_PUBLISHABLE_KEY") or DEFAULT_SUPABASE_PUBLISHABLE_KEY

    excel_path = Path(excel_str)
    print(f"[1/4] 正在读取桌面 Excel：{excel_path}")
    payload = parse_excel_portfolio(excel_path, currency_symbol=currency)

    meta = payload["meta"]
    s = payload["summary"]
    print(f"[2/4] 复算完成：截至 {meta['latestDate']}（共 {meta['tradingDays']} 个交易日）")
    print(f"      总资产: {currency}{s['totalAssets']:,.2f} | 持仓: {currency}{s['marketValue']:,.2f} ({s['positionRatio']*100:.1f}%) | 现金: {currency}{s['cashTotal']:,.2f}")
    print(f"      单位净值: {s['nav']:.4f} | 累计盈亏: {currency}{s['cumPnl']:+,.2f} ({s['cumReturn']*100:+.2f}%) | 最大回撤: {s['maxDrawdown']*100:.2f}%")

    if payload["dataWarnings"]:
        print("      [数据质量提醒]")
        for w in payload["dataWarnings"]:
            print(f"       ⚠ {w}")

    print(f"[3/4] 正在生成离线兜底 AES-256-GCM 加密文件...")
    enc_obj = encrypt_payload(payload, password)

    OUT_ENC_JSON.parent.mkdir(parents=True, exist_ok=True)
    enc_json_text = json.dumps(enc_obj, ensure_ascii=False, indent=2)
    OUT_ENC_JSON.write_text(enc_json_text, encoding="utf-8")
    # 同步生成 JS 兜底文件（避免某些内网/离线静态预览场景的跨域限制，依然为纯密文）
    OUT_ENC_JS.write_text(f"window.__ENCRYPTED_PORTFOLIO__ = {enc_json_text};\n", encoding="utf-8")
    print(f"      离线密文包已更新：{OUT_ENC_JSON} ({len(enc_json_text):,} 字节)")

    if not args.skip_db:
        print("[4/4] 正在全量同步至 Supabase PostgreSQL 云数据库...")
        res = sync_snapshot_to_supabase(payload, password, api_url, pub_key)
        db_meta = (res.get("portfolio") or {}).get("meta") or {}
        print(f"      云数据库同步成功！已入库 {db_meta.get('tradingDays', meta['tradingDays'])} 个交易日（最新日期：{db_meta.get('latestDate', meta['latestDate'])}）")
    else:
        print("[4/4] 已按参数 --skip-db 跳过云数据库同步。")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"\n[错误] {exc}", file=sys.stderr)
        sys.exit(1)
