import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.1";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-portfolio-token, x-admin-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const WEEKDAY_CN = ["日", "一", "二", "三", "四", "五", "六"];
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
const ADMIN_TOKEN_TTL_MS = 24 * 3600 * 1000;

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function derivePbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const te = new TextEncoder();
  const keyMat = await crypto.subtle.importKey("raw", te.encode(password), { name: "PBKDF2" }, false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    keyMat,
    256
  );
  return new Uint8Array(bits);
}

async function getSigningKey(secretSeed: string): Promise<CryptoKey> {
  const te = new TextEncoder();
  const digest = await crypto.subtle.digest("SHA-256", te.encode("portfolio-session:" + secretSeed));
  return crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function issueToken(secretSeed: string, sub = "internal_viewer", ttlMs = TOKEN_TTL_MS): Promise<string> {
  const payload = JSON.stringify({ sub, iat: Date.now(), exp: Date.now() + ttlMs });
  const payloadB64 = bytesToB64(new TextEncoder().encode(payload));
  const key = await getSigningKey(secretSeed);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
  return `${payloadB64}.${bytesToB64(sig)}`;
}

async function verifyTokenPayload(token: string, secretSeed: string): Promise<{ valid: boolean; sub?: string }> {
  if (!token || !token.includes(".")) return { valid: false };
  const [payloadB64, sigB64] = token.split(".", 2);
  if (!payloadB64 || !sigB64) return { valid: false };
  try {
    const key = await getSigningKey(secretSeed);
    const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64)));
    const actual = b64ToBytes(sigB64);
    if (!timingSafeEqual(expected, actual)) return { valid: false };
    const decoded = JSON.parse(new TextDecoder().decode(b64ToBytes(payloadB64)));
    if (typeof decoded.exp !== "number" || Date.now() >= decoded.exp) {
      return { valid: false };
    }
    return { valid: true, sub: String(decoded.sub || "") };
  } catch {
    return { valid: false };
  }
}

async function verifyToken(token: string, secretSeed: string): Promise<boolean> {
  const res = await verifyTokenPayload(token, secretSeed);
  return res.valid && (res.sub === "internal_viewer" || res.sub === "admin");
}

async function verifyAdminToken(token: string, secretSeed: string): Promise<boolean> {
  const res = await verifyTokenPayload(token, secretSeed);
  return res.valid && res.sub === "admin";
}

async function verifyPasswordByKey(supabase: ReturnType<typeof createClient>, keyName: string, password: string): Promise<boolean> {
  if (!password || typeof password !== "string") return false;
  const { data, error } = await supabase
    .from("portfolio_auth_config")
    .select("iterations, salt_b64, hash_b64")
    .eq("key_name", keyName)
    .maybeSingle();
  if (error || !data) return false;
  const derived = await derivePbkdf2(password, b64ToBytes(data.salt_b64), Number(data.iterations || 150000));
  return timingSafeEqual(derived, b64ToBytes(data.hash_b64));
}

async function verifyPassword(supabase: ReturnType<typeof createClient>, password: string): Promise<boolean> {
  return verifyPasswordByKey(supabase, "internal_access", password);
}

async function updatePasswordByKey(supabase: ReturnType<typeof createClient>, keyName: string, newPassword: string): Promise<void> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const iterations = 150000;
  const derived = await derivePbkdf2(newPassword, salt, iterations);
  const { error } = await supabase.from("portfolio_auth_config").upsert(
    {
      key_name: keyName,
      kdf: "PBKDF2-SHA256",
      iterations,
      salt_b64: bytesToB64(salt),
      hash_b64: bytesToB64(derived),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "key_name" }
  );
  if (error) throw error;
}

function formatCnDateTime(isoOrDate: string | Date): string {
  const d = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) return "";
  const cn = new Date(d.getTime() + 8 * 3600 * 1000).toISOString();
  return `${cn.slice(0, 10)} ${cn.slice(11, 19)}`;
}

// ============================================================================
// 访问审计：真实 IP 提取、设备摘要解析、多源中文 IP 归属地解析与异步零阻塞落库
// ============================================================================
function extractClientIp(req: Request): string {
  const candidates = [
    req.headers.get("cf-connecting-ip"),
    req.headers.get("x-real-ip"),
    req.headers.get("x-forwarded-for"),
    req.headers.get("x-client-ip"),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const first = raw.split(",")[0].trim().replace(/^::ffff:/i, "");
    if (first && first !== "unknown") return first;
  }
  return "";
}

function isPrivateOrLocalIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === "::1" || ip === "localhost" || ip.startsWith("127.") || ip.startsWith("10.") || ip.startsWith("192.168.")) {
    return true;
  }
  const m172 = ip.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function parseDeviceSummary(uaRaw: string): string {
  const ua = String(uaRaw || "");
  if (!ua) return "未知设备";
  let os = "未知系统";
  if (/iPhone/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Windows NT/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = "浏览器";
  if (/MicroMessenger/i.test(ua)) browser = /wxwork/i.test(ua) ? "企业微信" : "微信内置";
  else if (/DingTalk/i.test(ua)) browser = "钉钉";
  else if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = "Chrome";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Python|curl|Postman/i.test(ua)) browser = "脚本/API";
  return `${os} · ${browser}`;
}

function composeLocationText(country: string, region: string, city: string): string {
  const parts: string[] = [];
  for (const item of [country, region, city]) {
    const t = String(item || "").trim();
    if (!t) continue;
    if (!parts.includes(t)) parts.push(t);
  }
  return parts.join(" · ") || "未知地区";
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 2600): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveIpGeo(
  supabase: ReturnType<typeof createClient>,
  ip: string,
  cfCountryHint = ""
): Promise<{ country: string; region: string; city: string; isp: string; location: string }> {
  if (!ip || isPrivateOrLocalIp(ip)) {
    return { country: "", region: "", city: "", isp: "", location: "本地/内网" };
  }

  // 1. 优先复用近 7 天内已成功解析的同 IP 归属地缓存（0ms）
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
    const { data: cached } = await supabase
      .from("portfolio_access_logs")
      .select("ip_country, ip_region, ip_city, ip_isp, ip_location")
      .eq("ip_address", ip)
      .gte("visited_at", sevenDaysAgo)
      .neq("ip_location", "")
      .neq("ip_location", "未知地区")
      .order("visited_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (cached && cached.ip_location) {
      return {
        country: String(cached.ip_country || ""),
        region: String(cached.ip_region || ""),
        city: String(cached.ip_city || ""),
        isp: String(cached.ip_isp || ""),
        location: String(cached.ip_location),
      };
    }
  } catch {
    // 忽略缓存读取异常，继续实时解析
  }

  // 2. 主源：ip-api.com 简体中文省市与运营商
  const d1 = await fetchJsonWithTimeout(
    `http://ip-api.com/json/${encodeURIComponent(ip)}?lang=zh-CN&fields=status,country,regionName,city,isp,org`
  );
  if (d1 && d1.status === "success") {
    const country = String(d1.country || "");
    const region = String(d1.regionName || "");
    const city = String(d1.city || "");
    const isp = String(d1.isp || d1.org || "");
    return { country, region, city, isp, location: composeLocationText(country, region, city) };
  }

  // 3. 备用源 1：ipwho.is (HTTPS)
  const d2 = await fetchJsonWithTimeout(`https://ipwho.is/${encodeURIComponent(ip)}`);
  if (d2 && d2.success) {
    const country = String(d2.country || "");
    const region = String(d2.region || "");
    const city = String(d2.city || "");
    const isp = String(d2.connection?.isp || d2.connection?.org || "");
    return { country, region, city, isp, location: composeLocationText(country, region, city) };
  }

  // 4. 备用源 2：ipinfo.io (HTTPS)
  const d3 = await fetchJsonWithTimeout(`https://ipinfo.io/${encodeURIComponent(ip)}/json`);
  if (d3 && (d3.country || d3.city)) {
    const country = String(d3.country || "");
    const region = String(d3.region || "");
    const city = String(d3.city || "");
    const isp = String(d3.org || "");
    return { country, region, city, isp, location: composeLocationText(country, region, city) };
  }

  if (cfCountryHint) {
    return { country: cfCountryHint, region: "", city: "", isp: "", location: cfCountryHint };
  }
  return { country: "", region: "", city: "", isp: "", location: "未知地区" };
}

function scheduleAccessLog(
  supabase: ReturnType<typeof createClient>,
  req: Request,
  eventType: string,
  detail = ""
): void {
  const ip = extractClientIp(req);
  const ua = String(req.headers.get("user-agent") || "").slice(0, 300);
  const cfCountry = String(req.headers.get("cf-ipcountry") || "").trim();
  const deviceSummary = parseDeviceSummary(ua);

  const task = (async () => {
    try {
      // 对 page_view 做 60 秒轻度去重，避免单次刷新或连点产生重复刷屏行
      if (eventType === "page_view" && ip) {
        const oneMinAgo = new Date(Date.now() - 60 * 1000).toISOString();
        const { data: recent } = await supabase
          .from("portfolio_access_logs")
          .select("id")
          .eq("ip_address", ip)
          .in("event_type", ["login_success", "page_view"])
          .gte("visited_at", oneMinAgo)
          .limit(1)
          .maybeSingle();
        if (recent) return;
      }

      const geo = await resolveIpGeo(supabase, ip, cfCountry);
      await supabase.from("portfolio_access_logs").insert({
        event_type: eventType,
        ip_address: ip || "未知IP",
        ip_country: geo.country,
        ip_region: geo.region,
        ip_city: geo.city,
        ip_isp: geo.isp,
        ip_location: geo.location,
        device_summary: deviceSummary,
        user_agent: ua,
        detail,
      });
    } catch (e) {
      console.warn("access log write error:", e);
    }
  })();

  const er = (globalThis as any).EdgeRuntime;
  if (er && typeof er.waitUntil === "function") {
    er.waitUntil(task);
  }
}

function getCnNow(): { dateStr: string; dateTimeStr: string } {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const iso = now.toISOString();
  return {
    dateStr: iso.slice(0, 10),
    dateTimeStr: `${iso.slice(0, 10)} ${iso.slice(11, 19)}`,
  };
}

function weekdayCn(dateStr: string): string {
  const d = new Date(`${dateStr}T12:00:00+08:00`);
  return WEEKDAY_CN[d.getDay()] || "";
}

function roundN(v: number, digits = 2): number {
  const f = Math.pow(10, digits);
  return Math.round((Number(v) + Number.EPSILON) * f) / f;
}

// ============================================================================
// 核心：从 PostgreSQL 读取账户全量数据并按私募份额净值法精准重算 & 组装前端 JSON
// ============================================================================
async function recomputeAndPersist(supabase: ReturnType<typeof createClient>, accountId: number) {
  const [{ data: acct }, { data: transfersRaw }, { data: ledgerRaw }, { data: holdingsRaw }] = await Promise.all([
    supabase.from("portfolio_accounts").select("*").eq("id", accountId).single(),
    supabase.from("portfolio_transfers").select("*").eq("account_id", accountId).order("transfer_date", { ascending: true }).order("id", { ascending: true }),
    supabase.from("portfolio_daily_ledger").select("*").eq("account_id", accountId).order("trade_date", { ascending: true }),
    supabase.from("portfolio_daily_holdings").select("*").eq("account_id", accountId).order("trade_date", { ascending: true }).order("code", { ascending: true }),
  ]);

  if (!acct) throw new Error("未找到主账户配置");

  const transfers = transfersRaw || [];
  const holdingsByDate = new Map<string, any[]>();
  for (const h of holdingsRaw || []) {
    const dt = String(h.trade_date);
    if (!holdingsByDate.has(dt)) holdingsByDate.set(dt, []);
    holdingsByDate.get(dt)!.push(h);
  }

  const transferNetByDate = new Map<string, number>();
  for (const t of transfers) {
    const dt = String(t.transfer_date);
    const amt = Math.abs(Number(t.amount || 0));
    const net = t.transfer_type === "银证转入" ? amt : t.transfer_type === "银证转出" ? -amt : 0;
    transferNetByDate.set(dt, roundN((transferNetByDate.get(dt) || 0) + net, 2));
  }

  const ledgerByDate = new Map<string, any>();
  for (const r of ledgerRaw || []) {
    ledgerByDate.set(String(r.trade_date), r);
  }

  // 合并所有出现过的交易日（台账 / 持仓 / 转账）
  const allDates = Array.from(new Set([
    ...ledgerByDate.keys(),
    ...holdingsByDate.keys(),
    ...transferNetByDate.keys(),
  ])).sort();

  let prevTotal = 0;
  let prevCash = 0;
  let prevCost = 0;
  let prevNetIn = 0;
  let prevShares = 0;
  let prevNav = 1;
  let maxNavSoFar = 0;

  const ledgerUpdates: any[] = [];
  const holdingUpdates: any[] = [];

  for (let i = 0; i < allDates.length; i++) {
    const dt = allDates[i];
    const existing = ledgerByDate.get(dt);
    const hRows = holdingsByDate.get(dt) || [];
    const trNet = roundN(transferNetByDate.get(dt) || 0, 2);

    let mv = 0;
    let dayCost = 0;
    for (const h of hRows) {
      const sh = Number(h.shares || 0);
      const cp = Number(h.cost_price || 0);
      const px = Number(h.close_price || 0);
      const ca = roundN(sh * cp, 2);
      const hmv = roundN(sh * px, 2);
      mv += hmv;
      dayCost += ca;
    }
    mv = roundN(mv, 2);
    dayCost = roundN(dayCost, 2);

    let availCash = 0;
    let repoCash = 0;
    let cashTotal = 0;
    let cashSource = "manual";

    if (existing && existing.cash_source === "manual") {
      availCash = roundN(Number(existing.avail_cash || 0), 2);
      repoCash = roundN(Number(existing.repo_cash || 0), 2);
      cashTotal = roundN(availCash + repoCash, 2);
      cashSource = "manual";
    } else if (existing && existing.cash_total !== null && existing.cash_total !== undefined && existing.cash_source !== "auto") {
      availCash = roundN(Number(existing.avail_cash || 0), 2);
      repoCash = roundN(Number(existing.repo_cash || 0), 2);
      cashTotal = roundN(Number(existing.cash_total || 0), 2);
      cashSource = "manual";
    } else {
      cashTotal = i === 0
        ? roundN(Math.max(0, trNet - dayCost), 2)
        : roundN(Math.max(0, prevCash + trNet - (dayCost - prevCost)), 2);
      availCash = cashTotal;
      repoCash = 0;
      cashSource = "auto";
    }

    const totalAssets = roundN(mv + cashTotal, 2);
    const posRatio = totalAssets > 0 ? roundN(mv / totalAssets, 6) : 0;

    let cumNetIn = 0;
    let dayPnl = 0;
    let sharesAcc = 0;
    let nav = 1;
    let dayRet = 0;

    if (i === 0) {
      if (trNet !== 0) cumNetIn = trNet;
      else if (acct.initial_capital && Number(acct.initial_capital) > 0) cumNetIn = roundN(Number(acct.initial_capital), 2);
      else cumNetIn = totalAssets;
      dayPnl = roundN(totalAssets - cumNetIn, 2);
      sharesAcc = cumNetIn;
      nav = sharesAcc > 0 ? roundN(totalAssets / sharesAcc, 6) : 1;
      dayRet = roundN(nav - 1, 6);
      maxNavSoFar = nav;
    } else {
      cumNetIn = roundN(prevNetIn + trNet, 2);
      dayPnl = roundN(totalAssets - prevTotal - trNet, 2);
      sharesAcc = prevShares + (prevNav > 0 ? trNet / prevNav : 0);
      nav = sharesAcc > 0 ? roundN(totalAssets / sharesAcc, 6) : 1;
      dayRet = prevNav > 0 ? roundN(nav / prevNav - 1, 6) : 0;
      maxNavSoFar = Math.max(maxNavSoFar, nav);
    }

    const cumPnl = roundN(totalAssets - cumNetIn, 2);
    const cumRet = roundN(nav - 1, 6);
    const drawdown = maxNavSoFar > 0 ? roundN(nav / maxNavSoFar - 1, 6) : 0;

    ledgerUpdates.push({
      account_id: accountId,
      trade_date: dt,
      market_value: mv,
      avail_cash: availCash,
      repo_cash: repoCash,
      cash_total: cashTotal,
      cash_source: cashSource,
      total_assets: totalAssets,
      position_ratio: posRatio,
      transfer_net: trNet,
      cum_net_input: cumNetIn,
      day_pnl: dayPnl,
      day_return: dayRet,
      cum_pnl: cumPnl,
      cum_return: cumRet,
      nav,
      drawdown,
      note: existing?.note || "",
      record_source: existing?.record_source || "manual_web",
      updated_at: new Date().toISOString(),
    });

    for (const h of hRows) {
      const sh = Number(h.shares || 0);
      const cp = Number(h.cost_price || 0);
      const px = Number(h.close_price || 0);
      const ca = roundN(sh * cp, 2);
      const hmv = roundN(sh * px, 2);
      const hpnl = roundN(hmv - ca, 2);
      const hpnlPct = ca > 0 ? roundN(hpnl / ca, 6) : 0;
      const wt = totalAssets > 0 ? roundN(hmv / totalAssets, 6) : 0;
      holdingUpdates.push({
        account_id: accountId,
        trade_date: dt,
        code: String(h.code),
        name: String(h.name),
        sector: String(h.sector || "其他板块"),
        shares: sh,
        cost_price: cp,
        close_price: px,
        cost_amount: ca,
        market_value: hmv,
        pnl: hpnl,
        pnl_pct: hpnlPct,
        weight: wt,
        note: String(h.note || ""),
        record_source: String(h.record_source || "manual_web"),
        updated_at: new Date().toISOString(),
      });
    }

    prevTotal = totalAssets;
    prevCash = cashTotal;
    prevCost = dayCost;
    prevNetIn = cumNetIn;
    prevShares = sharesAcc;
    prevNav = nav;
  }

  if (ledgerUpdates.length > 0) {
    const { error: le } = await supabase
      .from("portfolio_daily_ledger")
      .upsert(ledgerUpdates, { onConflict: "account_id,trade_date" });
    if (le) throw le;
  }
  if (holdingUpdates.length > 0) {
    const { error: he } = await supabase
      .from("portfolio_daily_holdings")
      .upsert(holdingUpdates, { onConflict: "account_id,trade_date,code" });
    if (he) throw he;
  }
}

async function buildPortfolioResponse(supabase: ReturnType<typeof createClient>) {
  const { data: acct, error: ae } = await supabase
    .from("portfolio_accounts")
    .select("*")
    .eq("slug", "main")
    .single();
  if (ae || !acct) throw new Error("主账户配置读取失败");

  const [{ data: transfersRaw }, { data: ledgerRaw }, { data: holdingsRaw }] = await Promise.all([
    supabase.from("portfolio_transfers").select("*").eq("account_id", acct.id).order("transfer_date", { ascending: true }).order("id", { ascending: true }),
    supabase.from("portfolio_daily_ledger").select("*").eq("account_id", acct.id).order("trade_date", { ascending: true }),
    supabase.from("portfolio_daily_holdings").select("*").eq("account_id", acct.id).order("trade_date", { ascending: true }).order("market_value", { ascending: false }),
  ]);

  const dailyLedger = (ledgerRaw || []).map((r: any) => ({
    date: String(r.trade_date),
    weekday: weekdayCn(String(r.trade_date)),
    marketValue: Number(r.market_value),
    availCash: Number(r.avail_cash),
    repoCash: Number(r.repo_cash),
    cashTotal: Number(r.cash_total),
    cashSource: String(r.cash_source || "manual"),
    totalAssets: Number(r.total_assets),
    positionRatio: Number(r.position_ratio),
    transferNet: Number(r.transfer_net),
    cumNetInput: Number(r.cum_net_input),
    dayPnl: Number(r.day_pnl),
    dayReturn: Number(r.day_return),
    cumPnl: Number(r.cum_pnl),
    cumReturn: Number(r.cum_return),
    nav: Number(r.nav),
    drawdown: Number(r.drawdown),
    note: String(r.note || ""),
    recordSource: String(r.record_source || "manual_excel"),
  }));

  const holdingsByDate: Record<string, any[]> = {};
  const symbolHistMap = new Map<string, any[]>();
  const codeCountByName = new Map<string, Map<string, number>>();

  for (const h of holdingsRaw || []) {
    const dt = String(h.trade_date);
    const rec = {
      date: dt,
      code: String(h.code),
      name: String(h.name),
      sector: String(h.sector || "其他板块"),
      shares: Number(h.shares),
      costPrice: Number(h.cost_price),
      closePrice: Number(h.close_price),
      costAmount: Number(h.cost_amount),
      marketValue: Number(h.market_value),
      pnl: Number(h.pnl),
      pnlPct: Number(h.pnl_pct),
      weight: Number(h.weight),
      note: String(h.note || ""),
      recordSource: String(h.record_source || "manual_excel"),
    };
    if (!holdingsByDate[dt]) holdingsByDate[dt] = [];
    holdingsByDate[dt].push(rec);

    if (!symbolHistMap.has(rec.name)) symbolHistMap.set(rec.name, []);
    symbolHistMap.get(rec.name)!.push(rec);

    if (!codeCountByName.has(rec.name)) codeCountByName.set(rec.name, new Map());
    const cm = codeCountByName.get(rec.name)!;
    cm.set(rec.code, (cm.get(rec.code) || 0) + 1);
  }

  for (const dt of Object.keys(holdingsByDate)) {
    holdingsByDate[dt].sort((a, b) => b.marketValue - a.marketValue);
  }

  const transfers = (transfersRaw || []).map((t: any) => ({
    id: Number(t.id),
    date: String(t.transfer_date),
    type: String(t.transfer_type),
    amount: Number(t.amount),
    netCapital: Number(t.net_capital),
    bank: String(t.bank || ""),
    note: String(t.note || ""),
  }));

  const latest = dailyLedger.length ? dailyLedger[dailyLedger.length - 1] : null;
  const latestDate = latest ? latest.date : String(acct.start_date);
  const latestHoldings = holdingsByDate[latestDate] || [];

  const totalDeposit = roundN(transfers.filter((t) => t.type === "银证转入").reduce((s, t) => s + t.amount, 0), 2);
  const totalWithdraw = roundN(transfers.filter((t) => t.type === "银证转出").reduce((s, t) => s + t.amount, 0), 2);
  const totalDividend = roundN(transfers.filter((t) => t.type.includes("分红")).reduce((s, t) => s + t.amount, 0), 2);

  const winDays = dailyLedger.filter((d) => d.dayPnl > 0).length;
  const lossDays = dailyLedger.filter((d) => d.dayPnl < 0).length;
  const winRate = dailyLedger.length ? roundN(winDays / dailyLedger.length, 6) : 0;
  const maxNav = dailyLedger.length ? Math.max(...dailyLedger.map((d) => d.nav)) : 1;
  const minNav = dailyLedger.length ? Math.min(...dailyLedger.map((d) => d.nav)) : 1;
  const maxDD = dailyLedger.length ? Math.min(...dailyLedger.map((d) => d.drawdown)) : 0;
  const maxDDDate = dailyLedger.length
    ? dailyLedger.reduce((a, b) => (b.drawdown < a.drawdown ? b : a), dailyLedger[0]).date
    : latestDate;

  const latestHCost = roundN(latestHoldings.reduce((s, h) => s + h.costAmount, 0), 2);
  const latestHPnl = roundN(latestHoldings.reduce((s, h) => s + h.pnl, 0), 2);

  const symbols = Array.from(symbolHistMap.entries()).map(([sname, recs]) => {
    recs.sort((a, b) => a.date.localeCompare(b.date));
    const lastRec = recs[recs.length - 1];
    const active = lastRec.date === latestDate;
    const cm = codeCountByName.get(sname)!;
    const primaryCode = Array.from(cm.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
    return {
      name: sname,
      code: primaryCode,
      sector: lastRec.sector,
      active,
      latestMarketValue: active ? lastRec.marketValue : 0,
      days: recs.length,
      history: recs,
    };
  });
  symbols.sort((a, b) => Number(b.active) - Number(a.active) || b.latestMarketValue - a.latestMarketValue || a.code.localeCompare(b.code));

  return {
    meta: {
      accountName: String(acct.account_name),
      brokerName: String(acct.broker_name || ""),
      startDate: String(acct.start_date),
      latestDate,
      tradingDays: dailyLedger.length,
      currency: String(acct.currency || "¥"),
      drawdownThreshold: Number(acct.drawdown_threshold),
      singlePositionLimit: Number(acct.single_position_limit),
      generatedAt: getCnNow().dateTimeStr,
      sourceFile: "Supabase PostgreSQL 云数据库",
      backend: "supabase",
    },
    summary: {
      totalAssets: latest ? latest.totalAssets : 0,
      marketValue: latest ? latest.marketValue : 0,
      cashTotal: latest ? latest.cashTotal : 0,
      availCash: latest ? latest.availCash : 0,
      repoCash: latest ? latest.repoCash : 0,
      cashSource: latest ? latest.cashSource : "manual",
      positionRatio: latest ? latest.positionRatio : 0,
      cumNetInput: (totalDeposit || totalWithdraw) ? roundN(totalDeposit - totalWithdraw, 2) : (latest ? latest.cumNetInput : 0),
      totalDeposit,
      totalWithdraw,
      totalDividend,
      dayPnl: latest ? latest.dayPnl : 0,
      dayReturn: latest ? latest.dayReturn : 0,
      cumPnl: latest ? latest.cumPnl : 0,
      cumReturn: latest ? latest.cumReturn : 0,
      nav: latest ? latest.nav : 1,
      maxNav: roundN(maxNav, 6),
      minNav: roundN(minNav, 6),
      drawdown: latest ? latest.drawdown : 0,
      maxDrawdown: roundN(maxDD, 6),
      maxDrawdownDate: maxDDDate,
      winDays,
      lossDays,
      winRate,
      holdingCount: latestHoldings.length,
      holdingCost: latestHCost,
      holdingPnl: latestHPnl,
      holdingPnlPct: latestHCost > 0 ? roundN(latestHPnl / latestHCost, 6) : 0,
    },
    riskAlerts: [],
    dataWarnings: [],
    dailyLedger,
    holdingsByDate,
    transfers,
    symbols,
  };
}

// ============================================================================
// 服务端收盘行情抓取（用于 16:20 自动归档写库：腾讯主源 + Yahoo 备用源）
// ============================================================================
function toTencentSym(code: string): string {
  const c = String(code || "").trim().toUpperCase();
  if (/^[A-Z][A-Z0-9.\-]*$/.test(c)) return `us${c}`;
  const digits = c.replace(/\D/g, "");
  if (digits.length <= 5) return `r_hk${digits.padStart(5, "0")}`;
  if (digits.length === 6) return "659".includes(digits[0]) ? `sh${digits}` : `sz${digits}`;
  return c;
}

function toYahooSym(code: string): string {
  const c = String(code || "").trim().toUpperCase();
  if (/^[A-Z][A-Z0-9.\-]*$/.test(c)) return c;
  const digits = c.replace(/\D/g, "");
  if (digits.length <= 5) return `${digits.replace(/^0+/, "").padStart(4, "0")}.HK`;
  if (digits.length === 6) return "659".includes(digits[0]) ? `${digits}.SS` : `${digits}.SZ`;
  return c;
}

async function fetchQuotesServer(codes: string[]): Promise<Record<string, { price: number; tradeDate: string; source: string; quoteTime: string }>> {
  const uniq = Array.from(new Set(codes.filter(Boolean)));
  const out: Record<string, { price: number; tradeDate: string; source: string; quoteTime: string }> = {};
  if (!uniq.length) return out;

  // 1. 腾讯财经主源
  try {
    const symMap = new Map<string, string>();
    for (const c of uniq) symMap.set(toTencentSym(c), c);
    const resp = await fetch(`https://qt.gtimg.cn/q=${Array.from(symMap.keys()).join(",")}`, {
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    const buf = await resp.arrayBuffer();
    let raw = "";
    try {
      raw = new TextDecoder("gbk").decode(buf);
    } catch {
      raw = new TextDecoder("utf-8").decode(buf);
    }
    for (const line of raw.trim().split(/\r?\n/)) {
      const m = line.trim().match(/^v_([^=]+)="([^"]*)";?/);
      if (!m) continue;
      const orig = symMap.get(m[1]);
      if (!orig || !m[2]) continue;
      const parts = m[2].split("~");
      if (parts.length < 35) continue;
      const price = Number(parts[3]);
      if (!Number.isFinite(price) || price <= 0) continue;
      const qt = (parts[30] || "").trim();
      const dm = qt.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      const td = dm ? `${dm[1]}-${dm[2].padStart(2, "0")}-${dm[3].padStart(2, "0")}` : getCnNow().dateStr;
      out[orig] = { price, tradeDate: td, source: "tencent", quoteTime: qt };
    }
  } catch (e) {
    console.warn("Tencent quote error:", e);
  }

  // 2. Yahoo Finance 备用源补齐缺失标的
  const missing = uniq.filter((c) => !out[c]);
  for (const c of missing) {
    try {
      const sym = toYahooSym(c);
      const resp = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=2d`, {
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      const data = await resp.json();
      const meta = data?.chart?.result?.[0]?.meta;
      const price = Number(meta?.regularMarketPrice);
      if (!Number.isFinite(price) || price <= 0) continue;
      const ts = Number(meta?.regularMarketTime || 0);
      const dtIso = ts ? new Date(ts * 1000 + 8 * 3600 * 1000).toISOString() : new Date(Date.now() + 8 * 3600 * 1000).toISOString();
      out[c] = { price, tradeDate: dtIso.slice(0, 10), source: "yahoo", quoteTime: `${dtIso.slice(0, 10)} ${dtIso.slice(11, 19)}` };
    } catch (e) {
      console.warn(`Yahoo quote error for ${c}:`, e);
    }
  }
  return out;
}

// ============================================================================
// HTTP 入口路由
// ============================================================================
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResp({ error: "仅支持 POST 请求" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!supabaseUrl || !serviceKey) {
    return jsonResp({ error: "服务端环境变量未就绪" }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return jsonResp({ error: "请求体必须为有效 JSON" }, 400);
  }

  const action = String(body.action || "");

  try {
    // 0. 隐藏管理员登录（独立 admin_access 密码哈希校验，签发 24h admin 角色令牌）
    if (action === "admin_login") {
      const ok = await verifyPasswordByKey(supabase, "admin_access", String(body.password || ""));
      if (!ok) {
        scheduleAccessLog(supabase, req, "admin_login_failed", "管理员密码校验未通过");
        return jsonResp({ error: "管理员密码错误。" }, 401);
      }
      const adminToken = await issueToken(serviceKey, "admin", ADMIN_TOKEN_TTL_MS);
      scheduleAccessLog(supabase, req, "admin_login", "管理员登录访问审计面板");
      return jsonResp({ ok: true, adminToken });
    }

    // 0.5 管理员专属接口（严格要求独立 admin 角色令牌，普通访客令牌直接返回 403）
    if (action === "admin_get_logs" || action === "admin_change_password") {
      const adminHdr = req.headers.get("x-admin-token") || "";
      const isAdmin = adminHdr ? await verifyAdminToken(adminHdr, serviceKey) : false;
      if (!isAdmin) {
        return jsonResp({ error: "需要有效的管理员登录会话。" }, 403);
      }

      if (action === "admin_get_logs") {
        const rawLimit = Number(body.limit || 200);
        const limit = Math.max(10, Math.min(500, Number.isFinite(rawLimit) ? rawLimit : 200));
        const { data: rows, error: logErr } = await supabase
          .from("portfolio_access_logs")
          .select("id, visited_at, event_type, ip_address, ip_country, ip_region, ip_city, ip_isp, ip_location, device_summary, detail")
          .order("visited_at", { ascending: false })
          .limit(limit);
        if (logErr) throw logErr;

        // 统计近 7 天真实访客指标（排除管理员自身操作）
        const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
        const { data: statRows } = await supabase
          .from("portfolio_access_logs")
          .select("visited_at, event_type, ip_address")
          .gte("visited_at", sevenDaysAgoIso)
          .limit(2000);

        const todayCn = getCnNow().dateStr;
        const visitorEvents = new Set(["login_success", "page_view", "trade_edit"]);
        let todayVisits = 0;
        let last7dVisits = 0;
        let failedAttempts7d = 0;
        const ipSet = new Set<string>();

        for (const r of statRows || []) {
          const ev = String(r.event_type || "");
          const dtCn = formatCnDateTime(String(r.visited_at || "")).slice(0, 10);
          if (visitorEvents.has(ev)) {
            last7dVisits += 1;
            if (dtCn === todayCn) todayVisits += 1;
            if (r.ip_address) ipSet.add(String(r.ip_address));
          } else if (ev === "login_failed" || ev === "admin_login_failed") {
            failedAttempts7d += 1;
          }
        }

        const logs = (rows || []).map((r: any) => ({
          id: Number(r.id),
          visitedAt: String(r.visited_at || ""),
          visitedAtCn: formatCnDateTime(String(r.visited_at || "")),
          eventType: String(r.event_type || ""),
          ipAddress: String(r.ip_address || ""),
          ipCountry: String(r.ip_country || ""),
          ipRegion: String(r.ip_region || ""),
          ipCity: String(r.ip_city || ""),
          ipIsp: String(r.ip_isp || ""),
          ipLocation: String(r.ip_location || "未知地区"),
          deviceSummary: String(r.device_summary || ""),
          detail: String(r.detail || ""),
        }));

        return jsonResp({
          ok: true,
          stats: {
            todayVisits,
            last7dVisits,
            uniqueIps7d: ipSet.size,
            failedAttempts7d,
            returnedCount: logs.length,
          },
          logs,
        });
      }

      if (action === "admin_change_password") {
        const currentPassword = String(body.currentPassword || "");
        const newPassword = String(body.newPassword || "");
        if (newPassword.length < 6) {
          return jsonResp({ error: "新管理员密码长度不能少于 6 位。" }, 400);
        }
        const curOk = await verifyPasswordByKey(supabase, "admin_access", currentPassword);
        if (!curOk) {
          return jsonResp({ error: "当前管理员密码不正确。" }, 401);
        }
        await updatePasswordByKey(supabase, "admin_access", newPassword);
        const newAdminToken = await issueToken(serviceKey, "admin", ADMIN_TOKEN_TTL_MS);
        scheduleAccessLog(supabase, req, "admin_login", "已在线更新管理员密码");
        return jsonResp({ ok: true, adminToken: newAdminToken });
      }
    }

    // 1. 普通访客登录签发 7 天 HMAC 会话令牌，并直接返回最新全量组合数据
    if (action === "login") {
      const ok = await verifyPassword(supabase, String(body.password || ""));
      if (!ok) {
        scheduleAccessLog(supabase, req, "login_failed", "访客密码错误");
        return jsonResp({ error: "密码错误，请重新输入内部访问密码。" }, 401);
      }
      const token = await issueToken(serviceKey);
      const portfolio = await buildPortfolioResponse(supabase);
      scheduleAccessLog(supabase, req, "login_success", "密码登录查看看板");
      return jsonResp({ ok: true, token, portfolio });
    }

    // 2. 其他接口必须通过签名 Token 或密码验证
    const hdrToken = req.headers.get("x-portfolio-token") || "";
    const tokenOk = hdrToken ? await verifyToken(hdrToken, serviceKey) : false;
    const pwdOk = !tokenOk && body.password ? await verifyPassword(supabase, String(body.password)) : false;
    if (!tokenOk && !pwdOk) {
      return jsonResp({ error: "登录会话已过期或未授权，请重新输入密码。" }, 401);
    }

    const { data: acct } = await supabase.from("portfolio_accounts").select("id").eq("slug", "main").single();
    if (!acct) return jsonResp({ error: "账户不存在" }, 404);
    const accountId = Number(acct.id);

    // 读取最新全量数据（后台 2 分钟静默轮询带 silent:true 不重复记入访问日志）
    if (action === "get_portfolio") {
      const portfolio = await buildPortfolioResponse(supabase);
      if (!body.silent) {
        scheduleAccessLog(
          supabase,
          req,
          "page_view",
          body.manualRefresh ? "手动刷新云端数据" : "免密令牌打开看板"
        );
      }
      return jsonResp({ ok: true, portfolio });
    }

    // 在线录入/编辑某日交易持仓与收盘现金余额
    if (action === "save_day") {
      const tradeDate = String(body.tradeDate || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
        return jsonResp({ error: "请提供有效的交易日期 (YYYY-MM-DD)" }, 400);
      }
      const availCash = roundN(Number(body.availCash ?? 0), 2);
      const repoCash = roundN(Number(body.repoCash ?? 0), 2);
      const note = String(body.note || "");
      const holdings = Array.isArray(body.holdings) ? body.holdings : [];

      // 先替换该日持仓（若当日清仓则仅保留空仓）
      const { error: delErr } = await supabase
        .from("portfolio_daily_holdings")
        .delete()
        .eq("account_id", accountId)
        .eq("trade_date", tradeDate);
      if (delErr) throw delErr;

      if (holdings.length > 0) {
        const rows = holdings
          .filter((h: any) => String(h.code || "").trim() && Number(h.shares) > 0)
          .map((h: any) => ({
            account_id: accountId,
            trade_date: tradeDate,
            code: String(h.code).trim(),
            name: String(h.name || h.code).trim(),
            sector: String(h.sector || "其他板块").trim(),
            shares: Number(h.shares),
            cost_price: Number(h.costPrice || 0),
            close_price: Number(h.closePrice || 0),
            note: String(h.note || ""),
            record_source: "manual_web",
          }));
        if (rows.length > 0) {
          const { error: insErr } = await supabase
            .from("portfolio_daily_holdings")
            .upsert(rows, { onConflict: "account_id,trade_date,code" });
          if (insErr) throw insErr;
        }
      }

      const { error: lgErr } = await supabase
        .from("portfolio_daily_ledger")
        .upsert(
          {
            account_id: accountId,
            trade_date: tradeDate,
            avail_cash: availCash,
            repo_cash: repoCash,
            cash_total: roundN(availCash + repoCash, 2),
            cash_source: "manual",
            note,
            record_source: "manual_web",
            updated_at: new Date().toISOString(),
          },
          { onConflict: "account_id,trade_date" }
        );
      if (lgErr) throw lgErr;

      await recomputeAndPersist(supabase, accountId);
      const portfolio = await buildPortfolioResponse(supabase);
      scheduleAccessLog(supabase, req, "trade_edit", `保存 ${tradeDate} 持仓与现金（${holdings.length} 只标的）`);
      return jsonResp({ ok: true, portfolio });
    }

    // 新增银证转账或分红流水
    if (action === "add_transfer") {
      const transferDate = String(body.transferDate || "").trim();
      const transferType = String(body.transferType || "银证转入").trim();
      const amount = Math.abs(Number(body.amount || 0));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(transferDate) || amount <= 0) {
        return jsonResp({ error: "请填写有效的发生日期与正数金额" }, 400);
      }
      const netCapital = transferType === "银证转入" ? amount : transferType === "银证转出" ? -amount : 0;
      const { error: trErr } = await supabase.from("portfolio_transfers").insert({
        account_id: accountId,
        transfer_date: transferDate,
        transfer_type: transferType,
        amount: roundN(amount, 2),
        net_capital: roundN(netCapital, 2),
        bank: String(body.bank || "").trim(),
        note: String(body.note || "").trim(),
      });
      if (trErr) throw trErr;

      await recomputeAndPersist(supabase, accountId);
      const portfolio = await buildPortfolioResponse(supabase);
      scheduleAccessLog(supabase, req, "trade_edit", `登记资金流水 ${transferDate} ${transferType} ${amount}`);
      return jsonResp({ ok: true, portfolio });
    }

    // 删除单条银证转账流水
    if (action === "delete_transfer") {
      const id = Number(body.id || 0);
      if (!id) return jsonResp({ error: "无效的记录 ID" }, 400);
      const { error: delErr } = await supabase
        .from("portfolio_transfers")
        .delete()
        .eq("account_id", accountId)
        .eq("id", id);
      if (delErr) throw delErr;

      await recomputeAndPersist(supabase, accountId);
      const portfolio = await buildPortfolioResponse(supabase);
      scheduleAccessLog(supabase, req, "trade_edit", `删除资金流水 #${id}`);
      return jsonResp({ ok: true, portfolio });
    }

    // 批量导入完整桌面 Excel 解析结果（一键覆盖同步至数据库）
    if (action === "import_full_snapshot") {
      const p = body.payload;
      if (!p || !Array.isArray(p.dailyLedger)) {
        return jsonResp({ error: "导入数据包格式无效" }, 400);
      }
      if (p.meta) {
        await supabase.from("portfolio_accounts").update({
          account_name: String(p.meta.accountName || "个人股票账户"),
          broker_name: String(p.meta.brokerName || ""),
          currency: String(p.meta.currency || "¥"),
          updated_at: new Date().toISOString(),
        }).eq("id", accountId);
      }
      // 替换转账表
      const { error: dtErr } = await supabase.from("portfolio_transfers").delete().eq("account_id", accountId);
      if (dtErr) throw dtErr;
      if (Array.isArray(p.transfers) && p.transfers.length > 0) {
        const { error: itErr } = await supabase.from("portfolio_transfers").insert(
          p.transfers.map((t: any) => ({
            account_id: accountId,
            transfer_date: t.date,
            transfer_type: t.type,
            amount: roundN(Number(t.amount || 0), 2),
            net_capital: roundN(Number(t.netCapital || 0), 2),
            bank: String(t.bank || ""),
            note: String(t.note || ""),
          }))
        );
        if (itErr) throw itErr;
      }
      // 替换台账与持仓
      const { error: dhErr } = await supabase.from("portfolio_daily_holdings").delete().eq("account_id", accountId);
      if (dhErr) throw dhErr;
      const { error: dlErr } = await supabase.from("portfolio_daily_ledger").delete().eq("account_id", accountId);
      if (dlErr) throw dlErr;

      const lgRows = p.dailyLedger.map((r: any) => ({
        account_id: accountId,
        trade_date: r.date,
        avail_cash: roundN(Number(r.availCash || 0), 2),
        repo_cash: roundN(Number(r.repoCash || 0), 2),
        cash_total: roundN(Number(r.cashTotal || 0), 2),
        cash_source: String(r.cashSource || "manual"),
        note: String(r.note || ""),
        record_source: String(r.recordSource || "manual_excel"),
      }));
      if (lgRows.length > 0) {
        const { error: ilErr } = await supabase.from("portfolio_daily_ledger").insert(lgRows);
        if (ilErr) throw ilErr;
      }

      const hdRows: any[] = [];
      for (const [dt, list] of Object.entries(p.holdingsByDate || {})) {
        for (const h of list as any[]) {
          hdRows.push({
            account_id: accountId,
            trade_date: dt,
            code: String(h.code),
            name: String(h.name),
            sector: String(h.sector || "其他板块"),
            shares: Number(h.shares || 0),
            cost_price: Number(h.costPrice || 0),
            close_price: Number(h.closePrice || 0),
            note: String(h.note || ""),
            record_source: String(h.recordSource || "manual_excel"),
          });
        }
      }
      if (hdRows.length > 0) {
        const { error: ihErr } = await supabase.from("portfolio_daily_holdings").upsert(hdRows, { onConflict: "account_id,trade_date,code" });
        if (ihErr) throw ihErr;
      }

      await recomputeAndPersist(supabase, accountId);
      const portfolio = await buildPortfolioResponse(supabase);
      return jsonResp({ ok: true, portfolio });
    }

    // 每日北京时间 16:20 自动收盘归档（云端直抓行情写入 PostgreSQL，智能跳过休市日与手工交易日）
    if (action === "auto_daily_close") {
      const force = Boolean(body.force);
      const todayCn = getCnNow().dateStr;
      const { data: ledgers } = await supabase
        .from("portfolio_daily_ledger")
        .select("*")
        .eq("account_id", accountId)
        .order("trade_date", { ascending: true });

      if (!ledgers || ledgers.length === 0) {
        return jsonResp({ ok: false, skipped: true, reason: "尚无基线交易日记录" });
      }
      const latestRow = ledgers[ledgers.length - 1];
      const latestDate = String(latestRow.trade_date);

      if (latestDate === todayCn && latestRow.record_source !== "auto_close" && !force) {
        return jsonResp({ ok: true, skipped: true, reason: `${todayCn} 已存在手工交易记录，已保护未覆盖` });
      }

      const baseRow = (latestDate === todayCn && ledgers.length >= 2) ? ledgers[ledgers.length - 2] : latestRow;
      const baseDate = String(baseRow.trade_date);

      const { data: baseHoldings } = await supabase
        .from("portfolio_daily_holdings")
        .select("*")
        .eq("account_id", accountId)
        .eq("trade_date", baseDate);

      if (!baseHoldings || baseHoldings.length === 0) {
        return jsonResp({ ok: true, skipped: true, reason: `基线日 ${baseDate} 无持仓` });
      }

      const codes = baseHoldings.map((h: any) => String(h.code));
      const quotes = await fetchQuotesServer(codes);
      const missing = codes.filter((c) => !quotes[c]);
      if (missing.length > 0) {
        return jsonResp({ error: `部分标的未获取到行情：${missing.join(", ")}` }, 502);
      }

      const marketDate = Object.values(quotes).map((q) => q.tradeDate).sort().slice(-1)[0] || todayCn;
      const existingMarketRow = ledgers.find((r: any) => String(r.trade_date) === marketDate);
      if (existingMarketRow && existingMarketRow.record_source !== "auto_close" && !force) {
        return jsonResp({ ok: true, skipped: true, reason: `${marketDate} 已存在手工交易记录，已保护未覆盖` });
      }
      if (marketDate <= baseDate && !force) {
        return jsonResp({ ok: true, skipped: true, reason: `最新行情日期 (${marketDate}) 未晚于已有记录 (${baseDate})，休市跳过` });
      }

      const { error: delHErr } = await supabase.from("portfolio_daily_holdings").delete().eq("account_id", accountId).eq("trade_date", marketDate);
      if (delHErr) throw delHErr;
      const newHoldings = baseHoldings.map((bh: any) => ({
        account_id: accountId,
        trade_date: marketDate,
        code: String(bh.code),
        name: String(bh.name),
        sector: String(bh.sector || "其他板块"),
        shares: Number(bh.shares),
        cost_price: Number(bh.cost_price),
        close_price: Number(quotes[String(bh.code)].price),
        note: `16:20自动收盘(${quotes[String(bh.code)].source})`,
        record_source: "auto_close",
      }));
      const { error: insHErr } = await supabase.from("portfolio_daily_holdings").insert(newHoldings);
      if (insHErr) throw insHErr;

      const { error: upLErr } = await supabase.from("portfolio_daily_ledger").upsert({
        account_id: accountId,
        trade_date: marketDate,
        avail_cash: Number(baseRow.avail_cash),
        repo_cash: Number(baseRow.repo_cash),
        cash_total: Number(baseRow.cash_total),
        cash_source: "manual",
        note: "每日16:20自动收盘归档（无交易变动）",
        record_source: "auto_close",
        updated_at: new Date().toISOString(),
      }, { onConflict: "account_id,trade_date" });
      if (upLErr) throw upLErr;

      await recomputeAndPersist(supabase, accountId);
      const portfolio = await buildPortfolioResponse(supabase);
      return jsonResp({ ok: true, skipped: false, tradeDate: marketDate, summary: portfolio.summary });
    }

    return jsonResp({ error: `未知操作类型：${action}` }, 400);
  } catch (err: any) {
    console.error("portfolio-api error:", err);
    return jsonResp({ error: err?.message || "服务端处理失败" }, 500);
  }
});
