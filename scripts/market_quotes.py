# -*- coding: utf-8 -*-
"""
多源实时/收盘行情抓取模块（专为港股 ETF/涡轮、A股、美股设计）
主数据源：腾讯财经 qt.gtimg.cn（实测港股 5 位 ETF 与认购涡轮 07709/11301/18378 精准 3~4 位小数）
备用源 1：新浪财经 hq.sinajs.cn
备用源 2：Yahoo Finance（海外 GitHub Actions 机房高可用热备）
"""

import datetime
import json
import re
import urllib.request
from typing import Dict, List, Optional

TZ_CN = datetime.timezone(datetime.timedelta(hours=8))


def detect_market(code: str) -> tuple[str, str]:
    """
    根据代码自动识别市场与标准代码：
    - 纯字母 -> ('US', UPPER)
    - 5位及以下数字（含前导零，如 07709 / 11301 / 18378 / 700）-> ('HK', 5位补零)
    - 6位数字（6/5/9开头沪市，0/3/1开头深市，8/4开头北交所）-> ('SH'/'SZ'/'BJ', 6位)
    """
    c = str(code or "").strip().upper()
    if re.fullmatch(r"[A-Z][A-Z0-9.\-]*", c):
        return "US", c
    if c.endswith(".HK"):
        num = c[:-3].zfill(5)
        return "HK", num
    digits = re.sub(r"\D", "", c)
    if not digits:
        return "UNKNOWN", c
    if len(digits) <= 5:
        return "HK", digits.zfill(5)
    if len(digits) == 6:
        if digits[0] in ("6", "5", "9"):
            return "SH", digits
        if digits[0] in ("0", "3", "1", "2"):
            return "SZ", digits
        return "BJ", digits
    return "UNKNOWN", c


def to_tencent_symbol(code: str) -> str:
    mkt, norm = detect_market(code)
    if mkt == "HK":
        return f"r_hk{norm}"
    if mkt == "SH":
        return f"sh{norm}"
    if mkt == "SZ":
        return f"sz{norm}"
    if mkt == "BJ":
        return f"bj{norm}"
    if mkt == "US":
        return f"us{norm}"
    return norm


def to_sina_symbol(code: str) -> str:
    mkt, norm = detect_market(code)
    if mkt == "HK":
        return f"rt_hk{norm}"
    if mkt == "SH":
        return f"sh{norm}"
    if mkt == "SZ":
        return f"sz{norm}"
    if mkt == "US":
        return f"gb_{norm.lower()}"
    return norm


def to_yahoo_symbol(code: str) -> str:
    mkt, norm = detect_market(code)
    if mkt == "HK":
        return f"{norm.lstrip('0').zfill(4)}.HK"
    if mkt == "SH":
        return f"{norm}.SS"
    if mkt == "SZ":
        return f"{norm}.SZ"
    if mkt == "US":
        return norm
    return norm


def _parse_date_from_str(s: str) -> Optional[str]:
    if not s:
        return None
    m = re.search(r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m2 = re.fullmatch(r"(\d{4})(\d{2})(\d{2})\d*", s.strip())
    if m2:
        return f"{m2.group(1)}-{m2.group(2)}-{m2.group(3)}"
    return None


def fetch_from_tencent(codes: List[str], timeout: int = 10) -> Dict[str, dict]:
    """通过腾讯财经批量获取多只标的实时/收盘报价"""
    sym_map = {to_tencent_symbol(c): c for c in codes}
    url = "https://qt.gtimg.cn/q=" + ",".join(sym_map.keys())
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    raw = urllib.request.urlopen(req, timeout=timeout).read().decode("gbk", errors="replace")

    result = {}
    for line in raw.strip().splitlines():
        m = re.match(r'^v_([^=]+)="([^"]*)";?', line.strip())
        if not m:
            continue
        sym, body = m.group(1), m.group(2)
        orig_code = sym_map.get(sym)
        if not orig_code or not body:
            continue
        parts = body.split("~")
        if len(parts) < 35:
            continue
        try:
            price = float(parts[3])
            prev_close = float(parts[4]) if parts[4] else 0.0
            change_pct = float(parts[32]) / 100.0 if parts[32] else 0.0
        except ValueError:
            continue
        if price <= 0:
            continue
        quote_time = parts[30].strip()
        trade_date = _parse_date_from_str(quote_time)
        result[orig_code] = {
            "code": orig_code,
            "name": parts[1].strip(),
            "price": price,
            "prevClose": prev_close,
            "changePct": round(change_pct, 6),
            "tradeDate": trade_date,
            "quoteTime": quote_time,
            "source": "tencent",
        }
    return result


def fetch_from_sina(codes: List[str], timeout: int = 10) -> Dict[str, dict]:
    """备用源 1：新浪财经批量行情"""
    sym_map = {to_sina_symbol(c): c for c in codes}
    url = "https://hq.sinajs.cn/list=" + ",".join(sym_map.keys())
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0", "Referer": "https://finance.sina.com.cn"},
    )
    raw = urllib.request.urlopen(req, timeout=timeout).read().decode("gbk", errors="replace")

    result = {}
    for line in raw.strip().splitlines():
        m = re.match(r'^var hq_str_([^=]+)="([^"]*)";?', line.strip())
        if not m:
            continue
        sym, body = m.group(1), m.group(2)
        orig_code = sym_map.get(sym)
        if not orig_code or not body:
            continue
        vals = body.split(",")
        mkt, _ = detect_market(orig_code)
        try:
            if mkt == "HK" and len(vals) > 18:
                price = float(vals[6])
                prev_close = float(vals[3]) if vals[3] else 0.0
                trade_date = _parse_date_from_str(vals[17])
                qtime = f"{vals[17]} {vals[18]}".strip()
                name = vals[1].strip()
            elif mkt in ("SH", "SZ") and len(vals) > 31:
                price = float(vals[3])
                prev_close = float(vals[2]) if vals[2] else 0.0
                trade_date = _parse_date_from_str(vals[30])
                qtime = f"{vals[30]} {vals[31]}".strip()
                name = vals[0].strip()
            else:
                continue
        except ValueError:
            continue
        if price <= 0:
            continue
        chg = ((price - prev_close) / prev_close) if prev_close > 0 else 0.0
        result[orig_code] = {
            "code": orig_code,
            "name": name,
            "price": price,
            "prevClose": prev_close,
            "changePct": round(chg, 6),
            "tradeDate": trade_date,
            "quoteTime": qtime,
            "source": "sina",
        }
    return result


def fetch_from_yahoo(codes: List[str], timeout: int = 10) -> Dict[str, dict]:
    """备用源 2：Yahoo Finance（海外服务器高可用兜底）"""
    result = {}
    for code in codes:
        sym = to_yahoo_symbol(code)
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?interval=1d&range=2d"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            data = json.loads(urllib.request.urlopen(req, timeout=timeout).read().decode("utf-8"))
            meta = data["chart"]["result"][0]["meta"]
            price = float(meta["regularMarketPrice"])
            prev_close = float(meta.get("chartPreviousClose") or meta.get("previousClose") or 0.0)
            ts = meta.get("regularMarketTime")
            if price <= 0:
                continue
            dt_cn = datetime.datetime.fromtimestamp(ts, tz=TZ_CN) if ts else None
            trade_date = dt_cn.date().isoformat() if dt_cn else None
            qtime = dt_cn.strftime("%Y-%m-%d %H:%M:%S") if dt_cn else ""
            chg = ((price - prev_close) / prev_close) if prev_close > 0 else 0.0
            result[code] = {
                "code": code,
                "name": meta.get("shortName") or code,
                "price": price,
                "prevClose": prev_close,
                "changePct": round(chg, 6),
                "tradeDate": trade_date,
                "quoteTime": qtime,
                "source": "yahoo",
            }
        except Exception:
            continue
    return result


def fetch_quotes_with_fallback(codes: List[str]) -> Dict[str, dict]:
    """按优先级依次调用 腾讯 -> 新浪 -> Yahoo，确保全部持仓标的稳定获取精准报价"""
    unique_codes = list(dict.fromkeys([c for c in codes if c]))
    quotes: Dict[str, dict] = {}
    if not unique_codes:
        return quotes

    for name, fetcher in [
        ("腾讯财经", fetch_from_tencent),
        ("新浪财经", fetch_from_sina),
        ("Yahoo Finance", fetch_from_yahoo),
    ]:
        missing = [c for c in unique_codes if c not in quotes]
        if not missing:
            break
        try:
            fetched = fetcher(missing)
            quotes.update(fetched)
        except Exception as exc:
            print(f"[行情提示] {name} 请求异常，将尝试备用源：{exc}")

    return quotes
