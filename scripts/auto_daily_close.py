# -*- coding: utf-8 -*-
"""
每日北京时间 16:20 自动收盘归档脚本（同时支持 GitHub Actions 云端无人值守 & 本地运行）

工作原理：
1. 读取并解密现有 data/portfolio.enc.json（使用环境变量 PORTFOLIO_PASSWORD 或本地 .env.publish）
2. 读取最新一个交易日的活跃持仓（代码、名称、板块、股数、成本价）与收盘现金余额
3. 自动通过多源行情引擎（腾讯 -> 新浪 -> Yahoo）抓取每只持仓的最新官方收盘价
4. 智能交易日校验：
   - 核对行情返回的最新交易日期（默认为今天北京时间 YYYY-MM-DD）
   - 若今天为周末或港股/A股休市日（行情日期仍停留在之前日期），则安全跳过，绝不写入重复假记录
   - 若今天已存在「手工 Excel 导入」记录，默认保护手工交易记录不被覆盖（除非显式传 --force）
5. 按私募级「份额净值法」完整重算全部汇总指标与单标的追踪，并重新用 PBKDF2 + AES-256-GCM 加密写回
"""

import argparse
import base64
import datetime
import json
import os
import sys
from collections import defaultdict
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from build_and_encrypt import (  # noqa: E402
    ENV_FILE,
    OUT_ENC_JS,
    OUT_ENC_JSON,
    WEEKDAY_CN,
    encrypt_payload,
    load_env_file,
)
from market_quotes import TZ_CN, fetch_quotes_with_fallback  # noqa: E402


def decrypt_enc_file(enc_path: Path, password: str) -> dict:
    """解密 data/portfolio.enc.json"""
    if not enc_path.exists():
        raise FileNotFoundError(f"未找到加密数据包：{enc_path}")
    enc = json.loads(enc_path.read_text(encoding="utf-8"))
    salt = base64.b64decode(enc["salt"])
    iv = base64.b64decode(enc["iv"])
    ct = base64.b64decode(enc["ciphertext"])
    aad = enc.get("aad", "portfolio-dashboard-v1").encode("ascii")
    iterations = int(enc.get("iterations", 310000))

    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=iterations,
    )
    key = kdf.derive(password.encode("utf-8"))
    plain = AESGCM(key).decrypt(iv, ct, aad)
    return json.loads(plain.decode("utf-8"))


def recompute_portfolio_metrics(payload: dict) -> dict:
    """基于 dailyLedger / holdingsByDate / transfers 完整重算全量衍生统计指标，确保 100% 一致"""
    meta = payload["meta"]
    daily_ledger = sorted(payload["dailyLedger"], key=lambda x: x["date"])
    holdings_by_date = payload["holdingsByDate"]
    transfers = sorted(payload.get("transfers", []), key=lambda x: x["date"])

    transfer_by_date = defaultdict(float)
    total_deposit = 0.0
    total_withdraw = 0.0
    total_dividend = 0.0
    for t in transfers:
        amt = abs(float(t.get("amount", 0.0)))
        ftype = t.get("type", "")
        if ftype == "银证转入":
            transfer_by_date[t["date"]] += amt
            total_deposit += amt
        elif ftype == "银证转出":
            transfer_by_date[t["date"]] -= amt
            total_withdraw += amt
        elif "分红" in ftype:
            total_dividend += amt

    prev_total = None
    prev_net_in = 0.0
    prev_shares = 0.0
    prev_nav = 1.0
    max_nav_so_far = 0.0

    for idx, row in enumerate(daily_ledger):
        dt = row["date"]
        h_list = holdings_by_date.get(dt, [])
        mv = round(sum(float(h["marketValue"]) for h in h_list), 2)
        cash_total = round(float(row["cashTotal"]), 2)
        total_assets = round(mv + cash_total, 2)
        tr_net = round(transfer_by_date.get(dt, float(row.get("transferNet", 0.0))), 2)
        pos_ratio = (mv / total_assets) if total_assets > 0 else 0.0

        if idx == 0:
            cum_net_in = round(float(row.get("cumNetInput") or (tr_net if tr_net != 0 else total_assets)), 2)
            day_pnl = round(total_assets - cum_net_in, 2)
            shares_acc = cum_net_in
            nav = (total_assets / shares_acc) if shares_acc > 0 else 1.0
            day_ret = nav - 1.0
            max_nav_so_far = nav
        else:
            cum_net_in = round(prev_net_in + tr_net, 2)
            day_pnl = round(total_assets - prev_total - tr_net, 2)
            shares_acc = prev_shares + ((tr_net / prev_nav) if prev_nav > 0 else 0.0)
            nav = (total_assets / shares_acc) if shares_acc > 0 else 1.0
            day_ret = (nav / prev_nav - 1.0) if prev_nav > 0 else 0.0
            max_nav_so_far = max(max_nav_so_far, nav)

        cum_pnl = round(total_assets - cum_net_in, 2)
        cum_ret = nav - 1.0
        dd = (nav / max_nav_so_far - 1.0) if max_nav_so_far > 0 else 0.0

        for h in h_list:
            h["weight"] = round((float(h["marketValue"]) / total_assets) if total_assets > 0 else 0.0, 6)

        row["weekday"] = WEEKDAY_CN[datetime.date.fromisoformat(dt).weekday()]
        row["marketValue"] = mv
        row["totalAssets"] = total_assets
        row["positionRatio"] = round(pos_ratio, 6)
        row["transferNet"] = tr_net
        row["cumNetInput"] = cum_net_in
        row["dayPnl"] = day_pnl
        row["dayReturn"] = round(day_ret, 6)
        row["cumPnl"] = cum_pnl
        row["cumReturn"] = round(cum_ret, 6)
        row["nav"] = round(nav, 6)
        row["drawdown"] = round(dd, 6)

        prev_total = total_assets
        prev_net_in = cum_net_in
        prev_shares = shares_acc
        prev_nav = nav

    latest = daily_ledger[-1]
    latest_date = latest["date"]
    latest_holdings = sorted(holdings_by_date.get(latest_date, []), key=lambda x: x["marketValue"], reverse=True)

    win_days = sum(1 for d in daily_ledger if d["dayPnl"] > 0)
    loss_days = sum(1 for d in daily_ledger if d["dayPnl"] < 0)
    win_rate = (win_days / len(daily_ledger)) if daily_ledger else 0.0
    max_nav = max((d["nav"] for d in daily_ledger), default=1.0)
    min_nav = min((d["nav"] for d in daily_ledger), default=1.0)
    max_dd = min((d["drawdown"] for d in daily_ledger), default=0.0)
    max_dd_date = min(daily_ledger, key=lambda d: d["drawdown"])["date"]

    latest_h_cost = round(sum(float(h["costAmount"]) for h in latest_holdings), 2)
    latest_h_pnl = round(sum(float(h["pnl"]) for h in latest_holdings), 2)
    latest_h_pnl_pct = (latest_h_pnl / latest_h_cost) if latest_h_cost > 0 else 0.0

    # 重建单标的追踪索引（按标的名称合并）
    symbol_history = defaultdict(list)
    code_counts = defaultdict(lambda: defaultdict(int))
    for dt in sorted(holdings_by_date.keys()):
        for h in holdings_by_date[dt]:
            symbol_history[h["name"]].append(h)
            code_counts[h["name"]][h["code"]] += 1

    symbols_index = []
    for sname, recs in symbol_history.items():
        recs.sort(key=lambda x: x["date"])
        last_rec = recs[-1]
        is_active = (last_rec["date"] == latest_date)
        primary_code = sorted(code_counts[sname].items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
        symbols_index.append({
            "name": sname,
            "code": primary_code,
            "sector": last_rec["sector"],
            "active": is_active,
            "latestMarketValue": last_rec["marketValue"] if is_active else 0.0,
            "days": len(recs),
            "history": recs,
        })
    symbols_index.sort(key=lambda x: (-int(x["active"]), -x["latestMarketValue"], x["code"]))

    now_cn = datetime.datetime.now(TZ_CN).strftime("%Y-%m-%d %H:%M:%S")
    meta["latestDate"] = latest_date
    meta["tradingDays"] = len(daily_ledger)
    meta["generatedAt"] = now_cn

    payload["dailyLedger"] = daily_ledger
    payload["holdingsByDate"] = {
        dt: sorted(rows, key=lambda x: x["marketValue"], reverse=True)
        for dt, rows in sorted(holdings_by_date.items())
    }
    payload["symbols"] = symbols_index
    payload["summary"] = {
        "totalAssets": latest["totalAssets"],
        "marketValue": latest["marketValue"],
        "cashTotal": latest["cashTotal"],
        "availCash": latest["availCash"],
        "repoCash": latest["repoCash"],
        "cashSource": latest.get("cashSource", "manual"),
        "positionRatio": latest["positionRatio"],
        "cumNetInput": round(total_deposit - total_withdraw, 2) if (total_deposit or total_withdraw) else latest["cumNetInput"],
        "totalDeposit": round(total_deposit, 2),
        "totalWithdraw": round(total_withdraw, 2),
        "totalDividend": round(total_dividend, 2),
        "dayPnl": latest["dayPnl"],
        "dayReturn": latest["dayReturn"],
        "cumPnl": latest["cumPnl"],
        "cumReturn": latest["cumReturn"],
        "nav": latest["nav"],
        "maxNav": round(max_nav, 6),
        "minNav": round(min_nav, 6),
        "drawdown": latest["drawdown"],
        "maxDrawdown": round(max_dd, 6),
        "maxDrawdownDate": max_dd_date,
        "winDays": win_days,
        "lossDays": loss_days,
        "winRate": round(win_rate, 6),
        "holdingCount": len(latest_holdings),
        "holdingCost": latest_h_cost,
        "holdingPnl": latest_h_pnl,
        "holdingPnlPct": round(latest_h_pnl_pct, 6),
    }
    return payload


def run_auto_daily_close(password: str, dry_run: bool = False, force: bool = False) -> bool:
    """执行一次每日自动收盘估值与归档；返回 True 表示已写入新数据，False 表示休市跳过"""
    payload = decrypt_enc_file(OUT_ENC_JSON, password)
    daily_ledger = sorted(payload["dailyLedger"], key=lambda x: x["date"])
    if not daily_ledger:
        raise RuntimeError("当前投资组合尚无任何基线交易日记录，请先从桌面 Excel 导入首日建账数据。")

    today_cn = datetime.datetime.now(TZ_CN).date().isoformat()
    latest_row = daily_ledger[-1]
    latest_date = latest_row["date"]

    # 如果今天已存在「手工 Excel 导入」记录，保护手工数据不被自动覆盖
    if latest_date == today_cn and latest_row.get("recordSource") != "auto_close" and not force:
        print(f"[跳过] {today_cn} 已存在手工录入记录，自动收盘任务保留您的手工交易数据。")
        return False

    # 确定作为持仓基线的上一个交易日
    base_row = daily_ledger[-2] if (latest_date == today_cn and len(daily_ledger) >= 2) else latest_row
    base_date = base_row["date"]
    base_holdings = payload["holdingsByDate"].get(base_date, [])

    if not base_holdings:
        print(f"[提示] 基线日期 {base_date} 为空仓状态，无需拉取股价。")
        return False

    codes = [h["code"] for h in base_holdings]
    print(f"[1/4] 正在拉取 {len(codes)} 只持仓标的实时/收盘行情：{', '.join(codes)}")
    quotes = fetch_quotes_with_fallback(codes)

    missing = [c for c in codes if c not in quotes]
    if missing:
        raise RuntimeError(f"以下标的未能获取行情：{', '.join(missing)}，为保证账务严谨本次已中止更新。")

    # 校验行情日期，确认是否为有效的新交易日（避免周末或香港公众假期生成重复日记录）
    quote_dates = [q["tradeDate"] for q in quotes.values() if q.get("tradeDate")]
    market_date = max(quote_dates) if quote_dates else today_cn
    print(f"[2/4] 行情抓取成功（市场最新交易日：{market_date}，当前北京时间日期：{today_cn}）")
    for c in codes:
        q = quotes[c]
        print(f"      {c} {q['name']}: 现价 {q['price']} (昨收 {q['prevClose']}, {q['changePct']*100:+.2f}%, 源:{q['source']}, 时间:{q['quoteTime']})")

    if market_date <= base_date and not force:
        print(f"[跳过] 市场最新交易日 ({market_date}) 未晚于已有记录 ({base_date})，判定为休市/非交易日，跳过写入。")
        return False

    # 生成 market_date 的持仓快照（沿用基线日股数、成本价、板块与现金余额）
    new_holdings = []
    for bh in base_holdings:
        q = quotes[bh["code"]]
        close_px = round(float(q["price"]), 6)
        shares = bh["shares"]
        cost_px = float(bh["costPrice"])
        cost_amt = round(shares * cost_px, 2)
        mv = round(shares * close_px, 2)
        pnl = round(mv - cost_amt, 2)
        pnl_pct = (pnl / cost_amt) if cost_amt > 0 else 0.0
        new_holdings.append({
            "date": market_date,
            "code": bh["code"],
            "name": bh["name"],
            "sector": bh["sector"],
            "shares": shares,
            "costPrice": cost_px,
            "closePrice": close_px,
            "costAmount": cost_amt,
            "marketValue": mv,
            "pnl": pnl,
            "pnlPct": round(pnl_pct, 6),
            "weight": 0.0,
            "note": f"自动收盘价({q['source']})",
        })

    payload["holdingsByDate"][market_date] = new_holdings

    # 写入或更新当日台账行（现金余额沿用基线日，因无买卖交易）
    new_ledger_row = {
        "date": market_date,
        "weekday": WEEKDAY_CN[datetime.date.fromisoformat(market_date).weekday()],
        "marketValue": round(sum(h["marketValue"] for h in new_holdings), 2),
        "availCash": base_row["availCash"],
        "repoCash": base_row["repoCash"],
        "cashTotal": base_row["cashTotal"],
        "cashSource": base_row.get("cashSource", "manual"),
        "totalAssets": 0.0,
        "positionRatio": 0.0,
        "transferNet": 0.0,
        "cumNetInput": 0.0,
        "dayPnl": 0.0,
        "dayReturn": 0.0,
        "cumPnl": 0.0,
        "cumReturn": 0.0,
        "nav": 1.0,
        "drawdown": 0.0,
        "note": "每日16:20自动收盘归档（无交易变动）",
        "recordSource": "auto_close",
    }

    # 替换已有同日记录或追加
    existing_idx = next((i for i, r in enumerate(payload["dailyLedger"]) if r["date"] == market_date), None)
    if existing_idx is not None:
        payload["dailyLedger"][existing_idx] = new_ledger_row
    else:
        payload["dailyLedger"].append(new_ledger_row)

    payload = recompute_portfolio_metrics(payload)
    s = payload["summary"]
    cur = payload["meta"].get("currency", "¥")
    print(f"[3/4] 复算完成（{market_date}）：")
    print(f"      总资产: {cur}{s['totalAssets']:,.2f} | 持仓: {cur}{s['marketValue']:,.2f} | 现金: {cur}{s['cashTotal']:,.2f}")
    print(f"      当日盈亏: {cur}{s['dayPnl']:+,.2f} ({s['dayReturn']*100:+.2f}%) | 单位净值: {s['nav']:.4f} | 累计收益: {cur}{s['cumPnl']:+,.2f}")

    if dry_run:
        print("[试运行模式 --dry-run] 未写入磁盘密文文件。")
        return True

    enc_obj = encrypt_payload(payload, password)
    enc_text = json.dumps(enc_obj, ensure_ascii=False, indent=2)
    OUT_ENC_JSON.write_text(enc_text, encoding="utf-8")
    OUT_ENC_JS.write_text(f"window.__ENCRYPTED_PORTFOLIO__ = {enc_text};\n", encoding="utf-8")
    print(f"[4/4] 已重新 AES-256-GCM 加密写入：{OUT_ENC_JSON}")
    return True


def main():
    parser = argparse.ArgumentParser(description="每日 16:20 自动拉取最新收盘价并加密归档")
    parser.add_argument("--password", help="访问密码（默认读取环境变量 PORTFOLIO_PASSWORD 或 .env.publish）")
    parser.add_argument("--dry-run", action="store_true", help="仅试算演示，不修改加密文件")
    parser.add_argument("--force", action="store_true", help="强制更新当日数据")
    args = parser.parse_args()

    cfg = load_env_file(ENV_FILE)
    password = args.password or os.environ.get("PORTFOLIO_PASSWORD") or cfg.get("PORTFOLIO_PASSWORD", "")
    if not password:
        raise ValueError("未提供 PORTFOLIO_PASSWORD（请在 GitHub Secrets 或本地 .env.publish 配置）。")

    run_auto_daily_close(password=password, dry_run=args.dry_run, force=args.force)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"\n[错误] {exc}", file=sys.stderr)
        sys.exit(1)
