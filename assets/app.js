/* ==========================================================================
   内部股票投资组合监控看板 · 核心加密解密引擎与交互逻辑
   ========================================================================== */
(() => {
  "use strict";

  const SUPABASE_API_URL = "https://pcyrtwymupndbdrfuray.supabase.co/functions/v1/portfolio-api";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_Hx-2lD6o-_cwLdG4DOLOAw_m5-snSio";
  const LEGACY_SESSION_KEY = "portfolio_internal_auth_v1";
  const TOKEN_STORAGE_KEY = "portfolio_supabase_token_v2";
  const ADMIN_TOKEN_KEY = "portfolio_admin_session_v1";
  const SCHEME_KEY = "portfolio_color_scheme_v1";
  const REMEMBER_DAYS = 7;

  // 全局运行时状态
  const state = {
    encPayload: null,
    authToken: null,
    adminToken: null,
    adminLogs: [],
    adminStats: null,
    backendMode: "supabase", // "supabase" | "offline"
    data: null,
    selectedDate: null,
    pieMode: "symbol",       // "symbol" | "sector"
    activeTab: "holdings",   // "holdings" | "ledger" | "transfers" | "symbol"
    modalTab: "day",         // "day" | "transfer" | "sync"
    ledgerDesc: true,
    selectedSymbol: null,
    greenUp: false,          // 默认红涨绿跌（false）
    liveMode: false,         // 是否处于盘中实时估价视图
    liveQuotes: null,        // { code: { price, prevClose, changePct, tradeDate, quoteTime } }
    liveUpdatedAt: "",
    liveTimer: null,         // 每 30 秒静默自动刷新定时器
    charts: {},
  };

  // DOM 捷径
  const $ = (id) => document.getElementById(id);

  // ==========================================================================
  // 1. 数值与精度格式化工具（专门适配港股涡轮 4 位小数与通用金融格式）
  // ==========================================================================
  function cur() {
    return (state.data && state.data.meta && state.data.meta.currency) || "¥";
  }

  function fmtMoney(val, signed = false) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "-";
    const n = Number(val);
    const absStr = Math.abs(n).toLocaleString("zh-CN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    if (signed) {
      if (n > 0) return `+${cur()}${absStr}`;
      if (n < 0) return `-${cur()}${absStr}`;
      return `${cur()}0.00`;
    }
    return n < 0 ? `-${cur()}${absStr}` : `${cur()}${absStr}`;
  }

  function fmtMoneyInt(val, signed = false) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "-";
    const n = Number(val);
    const absStr = Math.round(Math.abs(n)).toLocaleString("zh-CN");
    if (signed) {
      if (n > 0) return `+${cur()}${absStr}`;
      if (n < 0) return `-${cur()}${absStr}`;
      return `${cur()}0`;
    }
    return n < 0 ? `-${cur()}${absStr}` : `${cur()}${absStr}`;
  }

  function fmtPrice(val) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "-";
    const n = Number(val);
    if (n === 0) return "0.00";
    // 小于 1（如港股涡轮 0.0210、0.1588）固定保留 4 位小数；
    // 大于等于 1 时若有第 3~4 位非零小数（如 17.6233）则显示 4 位，否则 2 位
    const absN = Math.abs(n);
    if (absN < 1) {
      return n.toFixed(4);
    }
    const rounded2 = Math.round(n * 100) / 100;
    if (Math.abs(n - rounded2) > 1e-6) {
      return n.toFixed(4).replace(/0+$/, "").replace(/\.(\d)$/, ".$10");
    }
    return n.toFixed(2);
  }

  function fmtInt(val) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "-";
    return Number(val).toLocaleString("zh-CN");
  }

  function fmtPct(val, digits = 2, signed = false) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "-";
    const pct = Number(val) * 100;
    const str = Math.abs(pct).toFixed(digits) + "%";
    if (signed) {
      if (pct > 0) return `+${str}`;
      if (pct < 0) return `-${str}`;
      return (0).toFixed(digits) + "%";
    }
    return pct < 0 ? `-${str}` : str;
  }

  function fmtNav(val) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "1.0000";
    return Number(val).toFixed(4);
  }

  function pnlClass(val) {
    const n = Number(val || 0);
    if (n > 1e-9) return "txt-up";
    if (n < -1e-9) return "txt-down";
    return "txt-flat";
  }

  function pillClass(val) {
    const n = Number(val || 0);
    if (n > 1e-9) return "pill-up";
    if (n < -1e-9) return "pill-down";
    return "pill-flat";
  }

  function getSemanticColors() {
    return state.greenUp
      ? { up: "#15803d", down: "#c53030", downArea: "rgba(197, 48, 48, 0.16)" }
      : { up: "#c53030", down: "#15803d", downArea: "rgba(21, 128, 61, 0.16)" };
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ==========================================================================
  // 2. 加密密文加载与浏览器原生 Web Crypto (PBKDF2 + AES-256-GCM) 解密
  // ==========================================================================
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  async function loadEncryptedBundle() {
    // 优先通过 fetch 拉取最新 portfolio.enc.json（附加时间戳彻底防 CDN 缓存）
    try {
      const resp = await fetch(`./data/portfolio.enc.json?t=${Date.now()}`, { cache: "no-store" });
      if (resp.ok) {
        const obj = await resp.json();
        if (obj && obj.ciphertext) return obj;
      }
    } catch (_) {
      // file:// 离线场景降级读取 script 注入的纯密文对象
    }
    if (window.__ENCRYPTED_PORTFOLIO__ && window.__ENCRYPTED_PORTFOLIO__.ciphertext) {
      return window.__ENCRYPTED_PORTFOLIO__;
    }
    throw new Error("未能加载加密数据包 data/portfolio.enc.json，请确认已完成首次构建发布。");
  }

  async function decryptPortfolio(encObj, password) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("当前浏览器环境不支持 Web Crypto 加密接口，请通过 HTTPS (GitHub Pages) 或 localhost 访问。");
    }
    const te = new TextEncoder();
    const td = new TextDecoder();

    const baseKey = await window.crypto.subtle.importKey(
      "raw",
      te.encode(password),
      { name: "PBKDF2" },
      false,
      ["deriveKey"]
    );

    const aesKey = await window.crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: b64ToBytes(encObj.salt),
        iterations: Number(encObj.iterations || 310000),
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );

    try {
      const plainBuf = await window.crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: b64ToBytes(encObj.iv),
          additionalData: te.encode(encObj.aad || "portfolio-dashboard-v1"),
        },
        aesKey,
        b64ToBytes(encObj.ciphertext)
      );
      return JSON.parse(td.decode(plainBuf));
    } catch (_) {
      throw new Error("密码错误或数据包校验未通过，请重新输入内部访问密码。");
    }
  }

  function saveSessionToken(token) {
    try {
      localStorage.removeItem(LEGACY_SESSION_KEY);
      const expiresAt = Date.now() + REMEMBER_DAYS * 24 * 3600 * 1000;
      localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify({ t: token, exp: expiresAt }));
    } catch (_) {}
  }

  function loadSessionToken() {
    try {
      localStorage.removeItem(LEGACY_SESSION_KEY);
      const raw = localStorage.getItem(TOKEN_STORAGE_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !obj.t || Date.now() > Number(obj.exp || 0)) {
        localStorage.removeItem(TOKEN_STORAGE_KEY);
        return null;
      }
      return obj.t;
    } catch (_) {
      return null;
    }
  }

  function clearSessionToken() {
    try {
      localStorage.removeItem(LEGACY_SESSION_KEY);
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch (_) {}
  }

  function getCnTodayStr() {
    const cn = new Date(Date.now() + 8 * 3600 * 1000);
    return cn.toISOString().slice(0, 10);
  }

  async function callPortfolioApi(action, payload = {}, tokenOverride = null) {
    const headers = {
      "Content-Type": "application/json",
      apikey: SUPABASE_PUBLISHABLE_KEY,
    };
    const tok = tokenOverride !== null ? tokenOverride : state.authToken;
    if (tok) {
      headers["x-portfolio-token"] = tok;
    }
    const resp = await fetch(SUPABASE_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ action, ...payload }),
    });
    let data = {};
    try {
      data = await resp.json();
    } catch (_) {
      data = {};
    }
    if (!resp.ok) {
      const err = new Error(data.error || `云端接口返回异常 (${resp.status})`);
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  // ==========================================================================
  // 2.5 浏览器端零跨域实时行情拉取（直连腾讯财经 HTTPS，支持港股/A股/美股）
  // ==========================================================================
  function toTencentSymbol(code) {
    const c = String(code || "").trim().toUpperCase();
    if (/^[A-Z][A-Z0-9.\-]*$/.test(c)) return `us${c}`;
    const digits = c.replace(/\D/g, "");
    if (!digits) return c;
    if (digits.length <= 5) return `r_hk${digits.padStart(5, "0")}`;
    if (digits.length === 6) {
      if ("659".includes(digits[0])) return `sh${digits}`;
      if ("0312".includes(digits[0])) return `sz${digits}`;
      return `bj${digits}`;
    }
    return c;
  }

  function parseDateFromQuoteTime(s) {
    const m = String(s || "").match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (!m) return "";
    return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }

  function fetchLiveQuotesBrowser(codes) {
    return new Promise((resolve, reject) => {
      const uniq = [...new Set(codes.filter(Boolean))];
      if (!uniq.length) {
        resolve({});
        return;
      }
      const symMap = {};
      uniq.forEach((c) => {
        symMap[toTencentSymbol(c)] = c;
      });
      const script = document.createElement("script");
      script.charset = "gbk";
      script.src = `https://qt.gtimg.cn/q=${Object.keys(symMap).join(",")}&_t=${Date.now()}`;
      const timer = setTimeout(() => {
        script.remove();
        reject(new Error("实时行情请求超时，请稍后重试"));
      }, 9000);

      script.onload = () => {
        clearTimeout(timer);
        const out = {};
        for (const [sym, origCode] of Object.entries(symMap)) {
          const raw = window[`v_${sym}`];
          if (!raw) continue;
          const parts = String(raw).split("~");
          if (parts.length < 35) continue;
          const price = Number(parts[3]);
          const prevClose = Number(parts[4] || 0);
          const changePct = parts[32] !== "" ? Number(parts[32]) / 100 : (prevClose > 0 ? (price - prevClose) / prevClose : 0);
          if (!Number.isFinite(price) || price <= 0) continue;
          const quoteTime = (parts[30] || "").trim();
          out[origCode] = {
            code: origCode,
            price,
            prevClose,
            changePct,
            quoteTime,
            tradeDate: parseDateFromQuoteTime(quoteTime),
          };
        }
        script.remove();
        if (!Object.keys(out).length) {
          reject(new Error("未获取到有效实时行情报价"));
          return;
        }
        resolve(out);
      };

      script.onerror = () => {
        clearTimeout(timer);
        script.remove();
        reject(new Error("实时行情接口连接失败，请检查网络环境"));
      };

      document.head.appendChild(script);
    });
  }

  // ==========================================================================
  // 3. 按当前选择的「快照日期」实时截取切片指标（支持历史任意交易日回放 + 盘中实时估价）
  // ==========================================================================
  function getSnapshotContext() {
    const d = state.data;
    const ledger = d.dailyLedger || [];
    const targetDate = state.selectedDate || d.meta.latestDate;
    let idx = ledger.findIndex((r) => r.date === targetDate);
    if (idx < 0) idx = ledger.length - 1;

    const slicedLedger = idx >= 0 ? ledger.slice(0, idx + 1) : [];
    const baseRow = idx >= 0 ? ledger[idx] : null;
    const snapDate = baseRow ? baseRow.date : d.meta.latestDate;
    const baseHoldings = (d.holdingsByDate && d.holdingsByDate[snapDate]) || [];
    const isLatest = snapDate === d.meta.latestDate;

    // 截至快照日期的累计转入/转出
    const trUpTo = (d.transfers || []).filter((t) => t.date <= snapDate);
    const dep = trUpTo.filter((t) => t.type === "银证转入").reduce((s, t) => s + t.amount, 0);
    const wdr = trUpTo.filter((t) => t.type === "银证转出").reduce((s, t) => s + t.amount, 0);

    // 预先建立前一交易日持仓查找表（用于精准计算单标的当日/今日盈亏金额）
    const prevLedgerRow = idx > 0 ? ledger[idx - 1] : null;
    const prevHoldingsList = prevLedgerRow && d.holdingsByDate ? (d.holdingsByDate[prevLedgerRow.date] || []) : [];
    const findPrevHolding = (h) =>
      prevHoldingsList.find((p) => p.code === h.code) ||
      prevHoldingsList.find((p) => p.name && p.name === h.name) ||
      null;

    // 若处于最新日且已启用「盘中实时估价」，按实时盘口价格即时重算持仓与净值
    if (isLatest && state.liveMode && state.liveQuotes && baseRow) {
      // 判断行情是否属于新交易日（相对最新收盘日）
      const qDates = Object.values(state.liveQuotes).map((q) => q.tradeDate).filter(Boolean);
      const liveDate = qDates.length ? qDates.sort().slice(-1)[0] : snapDate;
      const isNewTradingDay = liveDate > snapDate;

      let liveMv = 0;
      const liveHoldings = baseHoldings.map((h) => {
        const q = state.liveQuotes[h.code];
        const livePx = q ? q.price : h.closePrice;
        const mv = Number((h.shares * livePx).toFixed(2));
        const pnl = Number((mv - h.costAmount).toFixed(2));
        const pnlPct = h.costAmount > 0 ? pnl / h.costAmount : 0;

        // 单标的今日盈亏金额：
        // - 若当前为新交易日（相对账本最新收盘日），按昨收基准（账本最新收盘价）精准计算，合计与顶部当日总盈亏一分不差；
        // - 若当日已收盘入库，则优先按腾讯昨收价或前一日账本收盘价计算。
        let refPrevPx = h.closePrice;
        if (!isNewTradingDay) {
          const prevH = findPrevHolding(h);
          if (q && q.prevClose > 0) refPrevPx = q.prevClose;
          else if (prevH && prevH.closePrice > 0) refPrevPx = prevH.closePrice;
          else refPrevPx = h.costPrice;
        }
        const todayPnl = Number((h.shares * (livePx - refPrevPx)).toFixed(2));

        liveMv += mv;
        return {
          ...h,
          closePrice: livePx,
          marketValue: mv,
          pnl,
          pnlPct,
          todayPnl,
          liveChangePct: q ? q.changePct : (refPrevPx > 0 ? (livePx - refPrevPx) / refPrevPx : 0),
          liveQuoteTime: q ? q.quoteTime : "",
        };
      });
      liveMv = Number(liveMv.toFixed(2));
      const liveTotal = Number((liveMv + baseRow.cashTotal).toFixed(2));
      const livePosRatio = liveTotal > 0 ? liveMv / liveTotal : 0;

      liveHoldings.forEach((h) => {
        h.weight = liveTotal > 0 ? h.marketValue / liveTotal : 0;
      });
      liveHoldings.sort((a, b) => b.marketValue - a.marketValue);

      const refRow = isNewTradingDay ? baseRow : (idx > 0 ? ledger[idx - 1] : null);
      const liveDayPnl = refRow
        ? Number((liveTotal - refRow.totalAssets - (isNewTradingDay ? 0 : baseRow.transferNet)).toFixed(2))
        : Number((liveTotal - baseRow.cumNetInput).toFixed(2));
      const liveDayRet = refRow && refRow.totalAssets > 0
        ? liveDayPnl / refRow.totalAssets
        : (baseRow.cumNetInput > 0 ? liveDayPnl / baseRow.cumNetInput : 0);

      const liveNav = refRow
        ? Number((refRow.nav * (1 + liveDayRet)).toFixed(6))
        : (baseRow.cumNetInput > 0 ? liveTotal / baseRow.cumNetInput : 1);

      const liveCumPnl = Number((liveTotal - baseRow.cumNetInput).toFixed(2));
      const liveCumRet = liveNav - 1;

      const histMaxNav = slicedLedger.length ? Math.max(...slicedLedger.map((r) => r.nav)) : 1;
      const maxNav = Math.max(histMaxNav, liveNav);
      const minNav = Math.min(...slicedLedger.map((r) => r.nav), liveNav);
      const liveDD = maxNav > 0 ? liveNav / maxNav - 1 : 0;

      const weekdayMap = ["日", "一", "二", "三", "四", "五", "六"];
      const liveWeekday = weekdayMap[new Date(`${liveDate}T12:00:00+08:00`).getDay()] || baseRow.weekday;

      const liveRow = {
        ...baseRow,
        date: liveDate,
        weekday: liveWeekday,
        marketValue: liveMv,
        totalAssets: liveTotal,
        positionRatio: livePosRatio,
        dayPnl: liveDayPnl,
        dayReturn: liveDayRet,
        cumPnl: liveCumPnl,
        cumReturn: liveCumRet,
        nav: liveNav,
        drawdown: liveDD,
      };

      const virtualLedger = isNewTradingDay
        ? [...slicedLedger, liveRow]
        : [...slicedLedger.slice(0, -1), liveRow];
      const winDays = virtualLedger.filter((r) => r.dayPnl > 0).length;
      const maxDD = Math.min(...virtualLedger.map((r) => r.drawdown));
      const holdingCost = liveHoldings.reduce((acc, h) => acc + (h.costAmount || 0), 0);
      const holdingPnl = liveHoldings.reduce((acc, h) => acc + (h.pnl || 0), 0);

      return {
        isLatest: true,
        isLive: true,
        snapDate: liveDate,
        row: liveRow,
        slicedLedger: virtualLedger,
        holdings: liveHoldings,
        winRate: virtualLedger.length ? winDays / virtualLedger.length : 0,
        maxNav,
        minNav,
        maxDD,
        holdingCost,
        holdingPnl,
        holdingPnlPct: holdingCost > 0 ? holdingPnl / holdingCost : 0,
        totalDeposit: dep,
        totalWithdraw: wdr,
      };
    }

    const winDays = slicedLedger.length ? slicedLedger.filter((r) => r.dayPnl > 0).length : 0;
    const winRate = slicedLedger.length ? winDays / slicedLedger.length : 0;
    const maxNav = slicedLedger.length ? Math.max(...slicedLedger.map((r) => r.nav)) : 1;
    const minNav = slicedLedger.length ? Math.min(...slicedLedger.map((r) => r.nav)) : 1;
    const maxDD = slicedLedger.length ? Math.min(...slicedLedger.map((r) => r.drawdown)) : 0;

    const holdingCost = baseHoldings.reduce((acc, h) => acc + (h.costAmount || 0), 0);
    const holdingPnl = baseHoldings.reduce((acc, h) => acc + (h.pnl || 0), 0);
    const holdingPnlPct = holdingCost > 0 ? holdingPnl / holdingCost : 0;

    // 历史收盘快照模式下计算每只标的当日盈亏金额（相对前一日收盘价；新开仓则相对持仓成本价）
    const enrichedHoldings = baseHoldings.map((h) => {
      const prevH = findPrevHolding(h);
      const refPx = prevH && prevH.closePrice > 0 ? prevH.closePrice : h.costPrice;
      const todayPnl = Number((h.shares * (h.closePrice - refPx)).toFixed(2));
      return { ...h, todayPnl };
    });

    return {
      isLatest,
      isLive: false,
      snapDate,
      row: baseRow,
      slicedLedger,
      holdings: enrichedHoldings,
      winRate,
      maxNav,
      minNav,
      maxDD,
      holdingCost,
      holdingPnl,
      holdingPnlPct,
      totalDeposit: dep,
      totalWithdraw: wdr,
    };
  }

  // ==========================================================================
  // 4. 页面渲染：顶部、告警、KPI 卡片、图表、4 大明细表
  // ==========================================================================
  function renderHeader() {
    const meta = state.data.meta;
    $("hdr-account-name").textContent = meta.accountName || "个人股票账户";
    $("hdr-date-badge").textContent = `统计截至：${meta.latestDate}`;
    $("hdr-broker-text").textContent = meta.brokerName ? `券商：${meta.brokerName} ·` : "";
    $("hdr-trading-days").textContent = `已记录 ${meta.tradingDays} 个交易日`;
    $("footer-sync-info").textContent =
      state.backendMode === "supabase"
        ? `数据来源：Supabase PostgreSQL 云数据库 · 每日 16:20 自动收盘归档 · 同步时间：${meta.generatedAt}`
        : `离线加密备份只读模式 · 最近发布时间：${meta.generatedAt}`;

    const tradeBtn = $("open-trade-modal-btn");
    if (tradeBtn) {
      tradeBtn.classList.toggle("hidden", state.backendMode !== "supabase");
    }

    // 填充快照日期下拉菜单（最新日期置顶）
    const sel = $("snapshot-date-select");
    const datesDesc = [...(state.data.dailyLedger || [])].reverse();
    sel.innerHTML = datesDesc
      .map((r, i) => `<option value="${r.date}">${r.date}${i === 0 ? " (最新)" : ""}</option>`)
      .join("");
    sel.value = state.selectedDate || meta.latestDate;
  }

  function renderAlerts(ctx) {
    // 盘中实时行情横幅
    const liveBanner = $("live-banner");
    const liveBtn = $("live-quote-btn");
    if (ctx.isLive && ctx.row) {
      liveBtn.classList.add("active");
      $("live-quote-label").textContent = "实时估值中";
      liveBanner.classList.remove("hidden");
      const qTimes = Object.values(state.liveQuotes || {}).map((q) => q.quoteTime).filter(Boolean).sort();
      const latestQt = qTimes.length ? qTimes[qTimes.length - 1] : state.liveUpdatedAt;
      $("live-banner-text").innerHTML =
        `已自动开启实时估值（行情：${escapeHtml(latestQt)}，每30秒自动刷新） · 实时总资产 <strong class="num">${fmtMoney(ctx.row.totalAssets)}</strong>` +
        `（较上日收盘 <strong class="num ${pnlClass(ctx.row.dayPnl)}">${fmtMoney(ctx.row.dayPnl, true)} / ${fmtPct(ctx.row.dayReturn, 2, true)}</strong>，每日 16:20 自动归档官方收盘）`;
    } else {
      liveBtn.classList.remove("active");
      $("live-quote-label").textContent = "实时行情";
      liveBanner.classList.add("hidden");
    }

    // 历史回放横幅（仅在切换查看历史交易日快照时提示）
    const replayBanner = $("replay-banner");
    if (!ctx.isLatest) {
      replayBanner.classList.remove("hidden");
      $("replay-banner-text").textContent = `当前正在回看历史快照：${ctx.snapDate}（周${ctx.row ? ctx.row.weekday : ""}），核心 KPI、持仓明细与权重图已同步切换至当日状态。`;
    } else {
      replayBanner.classList.add("hidden");
    }

    // 按要求不展示风控预警与顶部提示横幅，保持看板清爽简洁
    const container = $("alerts-stack");
    container.classList.add("hidden");
    container.innerHTML = "";
  }

  function renderKpis(ctx) {
    const meta = state.data.meta;
    const r = ctx.row || {
      totalAssets: 0, marketValue: 0, cashTotal: 0, availCash: 0, repoCash: 0,
      cashSource: "manual", positionRatio: 0, cumNetInput: 0, dayPnl: 0,
      dayReturn: 0, cumPnl: 0, cumReturn: 0, nav: 1, drawdown: 0,
    };

    $("kpi-section-title").textContent = ctx.isLive
      ? `核心资产与绩效指标概览（盘中实时预估 · ${ctx.snapDate}）`
      : ctx.isLatest
        ? `核心资产与绩效指标概览（截至 ${ctx.snapDate} 收盘）`
        : `历史快照指标回放（${ctx.snapDate}）`;

    const maxDDRow = ctx.slicedLedger.length
      ? ctx.slicedLedger.reduce((minR, curR) => (curR.drawdown < minR.drawdown ? curR : minR), ctx.slicedLedger[0])
      : null;
    const cashSubText =
      r.cashSource === "auto"
        ? "由银证转账自动承接"
        : `可用 ${fmtMoneyInt(r.availCash)} + 逆回购 ${fmtMoneyInt(r.repoCash)}`;

    const cards = [
      {
        accent: "accent-navy",
        label: "账户总资产",
        value: fmtMoney(r.totalAssets),
        valClass: "",
        subLeft: `持股 ${ctx.holdings.length} 只`,
        subRight: `总仓位 ${fmtPct(r.positionRatio, 1)}`,
      },
      {
        accent: "accent-steel",
        label: "股票持仓市值",
        value: fmtMoney(r.marketValue),
        valClass: "",
        subLeft: `占总资产 ${fmtPct(r.positionRatio, 1)}`,
        subRight: `持仓浮盈 <span class="num ${pnlClass(ctx.holdingPnl)}">${fmtMoneyInt(ctx.holdingPnl, true)}</span>`,
      },
      {
        accent: "accent-teal",
        label: "账户现金余额合计",
        value: fmtMoney(r.cashTotal),
        valClass: "",
        subLeft: cashSubText,
        subRight: `现金比 ${fmtPct(1 - r.positionRatio, 1)}`,
      },
      {
        accent: "accent-gold",
        label: "累计净投入本金",
        value: fmtMoney(r.cumNetInput),
        valClass: "",
        subLeft: `转入 ${fmtMoneyInt(ctx.totalDeposit)}`,
        subRight: `转出 ${fmtMoneyInt(ctx.totalWithdraw)}`,
      },
      {
        accent: "accent-pnl",
        label: ctx.isLatest ? "最新交易日盈亏" : "当日盈亏",
        value: fmtMoney(r.dayPnl, true),
        valClass: pnlClass(r.dayPnl),
        subLeft: `日涨跌 <span class="num ${pnlClass(r.dayReturn)}">${fmtPct(r.dayReturn, 2, true)}</span>`,
        subRight: `交易日胜率 ${fmtPct(ctx.winRate, 1)}`,
      },
      {
        accent: "accent-pnl",
        label: "累计净收益",
        value: fmtMoney(r.cumPnl, true),
        valClass: pnlClass(r.cumPnl),
        subLeft: `份额法收益率 <span class="num ${pnlClass(r.cumReturn)}">${fmtPct(r.cumReturn, 2, true)}</span>`,
        subRight: `持仓盈亏率 <span class="num ${pnlClass(ctx.holdingPnlPct)}">${fmtPct(ctx.holdingPnlPct, 2, true)}</span>`,
      },
      {
        accent: "accent-blue",
        label: "账户单位净值 (期初=1.0000)",
        value: fmtNav(r.nav),
        valClass: "",
        subLeft: `最高 ${fmtNav(ctx.maxNav)}`,
        subRight: `最低 ${fmtNav(ctx.minNav)}`,
      },
      {
        accent: "accent-dd",
        label: "区间最大回撤",
        value: fmtPct(ctx.maxDD, 2),
        valClass: ctx.maxDD < 0 ? "txt-down" : "txt-flat",
        subLeft: `当前回撤 <span class="num">${fmtPct(r.drawdown, 2)}</span>`,
        subRight: maxDDRow ? `极值日 ${maxDDRow.date.slice(5)}` : "-",
      },
    ];

    $("kpi-grid").innerHTML = cards
      .map(
        (c) => `
      <article class="kpi-card ${c.accent}">
        <div class="kpi-label">${c.label}</div>
        <div class="kpi-value num ${c.valClass}">${c.value}</div>
        <div class="kpi-sub">
          <span>${c.subLeft}</span>
          <span>${c.subRight}</span>
        </div>
      </article>`
      )
      .join("");
  }

  // ==========================================================================
  // 5. ECharts 交互式图表渲染
  // ==========================================================================
  function getChartInstance(domId) {
    if (typeof window.echarts === "undefined") return null;
    if (!state.charts[domId]) {
      const el = $(domId);
      if (!el) return null;
      state.charts[domId] = window.echarts.init(el);
    }
    return state.charts[domId];
  }

  function renderMainCharts(ctx) {
    if (typeof window.echarts === "undefined") return;
    const ledger = (ctx && ctx.isLive && ctx.slicedLedger && ctx.slicedLedger.length)
      ? ctx.slicedLedger
      : (state.data.dailyLedger || []);
    const dates = ledger.map((r, idx) =>
      ctx && ctx.isLive && idx === ledger.length - 1 ? `${r.date.slice(5)}(实)` : r.date.slice(5)
    );
    const fullDates = ledger.map((r) => r.date);
    const sem = getSemanticColors();

    // 图表 1：单位净值与动态回撤双联走势
    const cNav = getChartInstance("chart-nav-dd");
    if (cNav) {
      const navVals = ledger.map((r) => Number(r.nav.toFixed(4)));
      const ddVals = ledger.map((r) => Number((r.drawdown * 100).toFixed(2)));
      const minNav = navVals.length ? Math.min(...navVals) : 0.9;
      const maxNav = navVals.length ? Math.max(...navVals, 1.0) : 1.1;
      const navPad = Math.max(0.03, (maxNav - minNav) * 0.15);

      cNav.setOption({
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(15, 23, 42, 0.94)",
          borderWidth: 0,
          textStyle: { color: "#f8fafc", fontSize: 12 },
          formatter: (params) => {
            const i = params[0].dataIndex;
            const r = ledger[i];
            return `
              <div style="font-weight:700;margin-bottom:4px;">${r.date}（周${r.weekday}）</div>
              <div>单位净值：<b>${fmtNav(r.nav)}</b></div>
              <div>当日涨跌：<b>${fmtPct(r.dayReturn, 2, true)}</b></div>
              <div>动态回撤：<b>${fmtPct(r.drawdown, 2)}</b></div>`;
          },
        },
        legend: { bottom: 0, textStyle: { color: "#64748b", fontSize: 11.5 } },
        grid: { left: 52, right: 54, top: 36, bottom: 42 },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: "#cbd5e1" } },
          axisLabel: { color: "#64748b", fontSize: 11, showMaxLabel: true },
        },
        yAxis: [
          {
            type: "value",
            name: "净值",
            nameTextStyle: { color: "#64748b", fontSize: 11 },
            min: Number(Math.max(0, minNav - navPad).toFixed(2)),
            max: Number((maxNav + navPad).toFixed(2)),
            splitLine: { lineStyle: { color: "#f1f5f9" } },
            axisLabel: { color: "#64748b", fontSize: 11, formatter: (v) => v.toFixed(2) },
          },
          {
            type: "value",
            name: "回撤%",
            nameTextStyle: { color: "#64748b", fontSize: 11 },
            max: 0,
            splitLine: { show: false },
            axisLabel: { color: "#64748b", fontSize: 11, formatter: (v) => `${v}%` },
          },
        ],
        series: [
          {
            name: "单位净值",
            type: "line",
            yAxisIndex: 0,
            data: navVals,
            smooth: 0.25,
            symbol: "circle",
            symbolSize: 6,
            lineStyle: { width: 2.6, color: "#2563eb" },
            itemStyle: { color: "#2563eb" },
            markLine: {
              silent: true,
              symbol: "none",
              lineStyle: { type: "dashed", color: "#94a3b8", width: 1 },
              label: { formatter: "基准 1.00", color: "#94a3b8", fontSize: 10.5 },
              data: [{ yAxis: 1.0 }],
            },
          },
          {
            name: "动态回撤(%)",
            type: "line",
            yAxisIndex: 1,
            data: ddVals,
            smooth: 0.2,
            symbol: "none",
            lineStyle: { width: 1.2, color: sem.down },
            areaStyle: { color: sem.downArea },
          },
        ],
      }, true);
    }

    // 图表 2：账户总资产 vs 累计净投入
    const cAssets = getChartInstance("chart-assets-input");
    if (cAssets) {
      const totVals = ledger.map((r) => r.totalAssets);
      const inVals = ledger.map((r) => r.cumNetInput);
      cAssets.setOption({
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(15, 23, 42, 0.94)",
          borderWidth: 0,
          textStyle: { color: "#f8fafc", fontSize: 12 },
          formatter: (params) => {
            const i = params[0].dataIndex;
            const r = ledger[i];
            return `
              <div style="font-weight:700;margin-bottom:4px;">${r.date}（周${r.weekday}）</div>
              <div>账户总资产：<b>${fmtMoney(r.totalAssets)}</b></div>
              <div>累计净投入：<b>${fmtMoney(r.cumNetInput)}</b></div>
              <div>累计净收益：<b>${fmtMoney(r.cumPnl, true)}</b></div>`;
          },
        },
        legend: { bottom: 0, textStyle: { color: "#64748b", fontSize: 11.5 } },
        grid: { left: 68, right: 20, top: 20, bottom: 42 },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: "#cbd5e1" } },
          axisLabel: { color: "#64748b", fontSize: 11, showMaxLabel: true },
        },
        yAxis: {
          type: "value",
          scale: true,
          splitLine: { lineStyle: { color: "#f1f5f9" } },
          axisLabel: {
            color: "#64748b",
            fontSize: 11,
            formatter: (v) => v.toLocaleString("zh-CN"),
          },
        },
        series: [
          {
            name: "账户总资产",
            type: "line",
            data: totVals,
            smooth: 0.2,
            symbol: "circle",
            symbolSize: 6,
            lineStyle: { width: 2.6, color: "#1b2a4a" },
            itemStyle: { color: "#1b2a4a" },
            areaStyle: {
              color: new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: "rgba(27, 42, 74, 0.16)" },
                { offset: 1, color: "rgba(27, 42, 74, 0.01)" },
              ]),
            },
          },
          {
            name: "累计净投入",
            type: "line",
            step: "end",
            data: inVals,
            symbol: "none",
            lineStyle: { width: 2, type: "dashed", color: "#d97706" },
            itemStyle: { color: "#d97706" },
          },
        ],
      }, true);
    }

    // 图表 3：每日持股市值、现金余额与仓位比例
    const cStruct = getChartInstance("chart-structure");
    if (cStruct) {
      const mvVals = ledger.map((r) => r.marketValue);
      const cashVals = ledger.map((r) => r.cashTotal);
      const posVals = ledger.map((r) => Number((r.positionRatio * 100).toFixed(1)));

      cStruct.setOption({
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          backgroundColor: "rgba(15, 23, 42, 0.94)",
          borderWidth: 0,
          textStyle: { color: "#f8fafc", fontSize: 12 },
          formatter: (params) => {
            const i = params[0].dataIndex;
            const r = ledger[i];
            return `
              <div style="font-weight:700;margin-bottom:4px;">${r.date}（周${r.weekday}）</div>
              <div>持仓市值：<b>${fmtMoney(r.marketValue)}</b></div>
              <div>现金余额：<b>${fmtMoney(r.cashTotal)}</b></div>
              <div>股票仓位：<b>${fmtPct(r.positionRatio, 1)}</b></div>`;
          },
        },
        legend: { bottom: 0, textStyle: { color: "#64748b", fontSize: 11.5 } },
        grid: { left: 68, right: 48, top: 20, bottom: 42 },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: "#cbd5e1" } },
          axisLabel: { color: "#64748b", fontSize: 11, showMaxLabel: true },
        },
        yAxis: [
          {
            type: "value",
            splitLine: { lineStyle: { color: "#f1f5f9" } },
            axisLabel: { color: "#64748b", fontSize: 11, formatter: (v) => v.toLocaleString("zh-CN") },
          },
          {
            type: "value",
            min: 0,
            max: 100,
            splitLine: { show: false },
            axisLabel: { color: "#64748b", fontSize: 11, formatter: (v) => `${v}%` },
          },
        ],
        series: [
          {
            name: "持仓市值",
            type: "bar",
            stack: "assets",
            barMaxWidth: 26,
            data: mvVals,
            itemStyle: { color: "#2c5282", borderRadius: [0, 0, 2, 2] },
          },
          {
            name: "现金余额",
            type: "bar",
            stack: "assets",
            barMaxWidth: 26,
            data: cashVals,
            itemStyle: { color: "#14b8a6", borderRadius: [3, 3, 0, 0] },
          },
          {
            name: "股票仓位(%)",
            type: "line",
            yAxisIndex: 1,
            data: posVals,
            symbol: "circle",
            symbolSize: 5,
            lineStyle: { width: 2, color: "#d97706" },
            itemStyle: { color: "#d97706" },
          },
        ],
      }, true);
    }

    // 图表 4：资产与持仓权重圆环图（支持按标的 / 按板块切换）
    renderAllocationChart(ctx);
  }

  function renderAllocationChart(ctx) {
    const cPie = getChartInstance("chart-allocation");
    if (!cPie) return;

    $("pie-card-title").textContent = `${ctx.snapDate} 资产与持仓权重分布`;

    const pieData = [];
    const cashVal = ctx.row ? ctx.row.cashTotal : 0;
    if (cashVal > 0) {
      pieData.push({ name: "账户现金余额", value: cashVal });
    }

    if (state.pieMode === "symbol") {
      for (const h of ctx.holdings) {
        if (h.marketValue > 0) {
          pieData.push({ name: `${h.name}`, value: h.marketValue });
        }
      }
    } else {
      const sectorMap = new Map();
      for (const h of ctx.holdings) {
        const sec = h.sector || "其他板块";
        sectorMap.set(sec, (sectorMap.get(sec) || 0) + h.marketValue);
      }
      for (const [sec, val] of sectorMap.entries()) {
        if (val > 0) pieData.push({ name: sec, value: Number(val.toFixed(2)) });
      }
    }

    const palette = ["#14b8a6", "#1b2a4a", "#2563eb", "#d97706", "#4f46e5", "#dc2626", "#0891b2", "#65a30d", "#64748b"];

    cPie.setOption({
      color: palette,
      tooltip: {
        trigger: "item",
        backgroundColor: "rgba(15, 23, 42, 0.94)",
        borderWidth: 0,
        textStyle: { color: "#f8fafc", fontSize: 12 },
        formatter: (p) => `<b>${escapeHtml(p.name)}</b><br/>金额：${fmtMoney(p.value)}<br/>占总资产：${p.percent}%`,
      },
      legend: {
        type: "scroll",
        orient: "vertical",
        right: 6,
        top: "middle",
        textStyle: { color: "#334155", fontSize: 11.5 },
        itemWidth: 10,
        itemHeight: 10,
      },
      series: [
        {
          name: "资产配置",
          type: "pie",
          radius: ["48%", "75%"],
          center: ["36%", "50%"],
          avoidLabelOverlap: true,
          itemStyle: { borderColor: "#ffffff", borderWidth: 2, borderRadius: 4 },
          label: {
            show: true,
            position: "inside",
            formatter: (p) => (p.percent >= 5 ? `${Math.round(p.percent)}%` : ""),
            color: "#ffffff",
            fontWeight: 700,
            fontSize: 11,
          },
          labelLine: { show: false },
          data: pieData.length ? pieData : [{ name: "暂无数据", value: 1, itemStyle: { color: "#e2e8f0" } }],
        },
      ],
    }, true);
  }

  // ==========================================================================
  // 6. 底部 4 大明细表与单标的追踪视图
  // ==========================================================================
  function renderTabTools(ctx) {
    const tools = $("tab-tools");
    if (state.activeTab === "ledger") {
      tools.innerHTML = `
        <button type="button" class="btn-mini" id="btn-toggle-order">${state.ledgerDesc ? "当前：最新在前 ↕" : "当前：按时间正序 ↕"}</button>
        <button type="button" class="btn-mini" id="btn-export-ledger">导出台账 CSV</button>`;
      $("btn-toggle-order").onclick = () => {
        state.ledgerDesc = !state.ledgerDesc;
        renderLedgerTable();
        renderTabTools(ctx);
      };
      $("btn-export-ledger").onclick = exportLedgerCsv;
    } else if (state.activeTab === "holdings") {
      tools.innerHTML = `<button type="button" class="btn-mini" id="btn-export-holdings">导出当日持仓 CSV</button>`;
      $("btn-export-holdings").onclick = () => exportHoldingsCsv(ctx);
    } else {
      tools.innerHTML = "";
    }
  }

  function renderHoldingsTable(ctx) {
    const wrap = $("holdings-table-wrap");
    const list = ctx.holdings;
    const limit = state.data.meta.singlePositionLimit || 0.35;

    if (!list.length) {
      wrap.innerHTML = `<div class="empty-state">${ctx.snapDate} 当日无股票持仓（100% 现金状态）</div>`;
      return;
    }

    const sumShares = list.reduce((s, h) => s + Number(h.shares || 0), 0);
    const sumCost = list.reduce((s, h) => s + Number(h.costAmount || 0), 0);
    const sumMv = list.reduce((s, h) => s + Number(h.marketValue || 0), 0);
    const sumTodayPnl = list.reduce((s, h) => s + Number(h.todayPnl || 0), 0);
    const sumPnl = list.reduce((s, h) => s + Number(h.pnl || 0), 0);
    const sumPnlPct = sumCost > 0 ? sumPnl / sumCost : 0;
    const sumWeight = list.reduce((s, h) => s + Number(h.weight || 0), 0);

    const rowsHtml = list
      .map((h) => {
        const barW = Math.min(100, Math.round(h.weight * 100));
        const liveTag = ctx.isLive && h.liveChangePct !== undefined
          ? `<span class="live-chg-tag num ${pnlClass(h.liveChangePct)}">${fmtPct(h.liveChangePct, 2, true)}</span>`
          : "";
        return `
        <tr class="clickable" data-symbol="${escapeHtml(h.name)}" title="点击查看该标的逐日持仓与价格走势">
          <td class="center"><span class="code-chip">${escapeHtml(h.code)}</span></td>
          <td class="left"><strong>${escapeHtml(h.name)}</strong></td>
          <td class="center"><span class="sector-chip">${escapeHtml(h.sector)}</span></td>
          <td class="num">${fmtInt(h.shares)}</td>
          <td class="num">${fmtPrice(h.costPrice)}</td>
          <td class="num"><strong>${fmtPrice(h.closePrice)}</strong>${liveTag}</td>
          <td class="num"><span class="pnl-badge ${pillClass(h.todayPnl)}">${fmtMoney(h.todayPnl, true)}</span></td>
          <td class="num">${fmtMoney(h.costAmount)}</td>
          <td class="num"><strong>${fmtMoney(h.marketValue)}</strong></td>
          <td class="num"><span class="pnl-badge ${pillClass(h.pnl)}">${fmtMoney(h.pnl, true)}</span></td>
          <td class="num ${pnlClass(h.pnlPct)}"><strong>${fmtPct(h.pnlPct, 2, true)}</strong></td>
          <td class="num">
            <div class="weight-cell">
              <div class="weight-bar"><div class="weight-bar-fill" style="width:${barW}%"></div></div>
              <span>${fmtPct(h.weight, 1)}</span>
            </div>
          </td>
          <td class="center"><span class="link-action">走势 →</span></td>
        </tr>`;
      })
      .join("");

    wrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th class="center">代码</th>
            <th class="left">标的名称</th>
            <th class="center">所属板块</th>
            <th>持股数</th>
            <th>成本价</th>
            <th>${ctx.isLive ? "实时现价 / 涨跌" : "收盘价"}</th>
            <th>${ctx.isLive ? "今日盈亏" : "当日盈亏"}</th>
            <th>持仓成本</th>
            <th>${ctx.isLive ? "实时市值" : "当日市值"}</th>
            <th>累计浮盈</th>
            <th>盈亏比例</th>
            <th>占总资产</th>
            <th class="center">追踪</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
        <tfoot>
          <tr>
            <td class="center" colspan="3">持仓合计（${list.length} 只）</td>
            <td class="num">${fmtInt(sumShares)}</td>
            <td class="center">-</td>
            <td class="center">-</td>
            <td class="num ${pnlClass(sumTodayPnl)}">${fmtMoney(sumTodayPnl, true)}</td>
            <td class="num">${fmtMoney(sumCost)}</td>
            <td class="num">${fmtMoney(sumMv)}</td>
            <td class="num ${pnlClass(sumPnl)}">${fmtMoney(sumPnl, true)}</td>
            <td class="num ${pnlClass(sumPnlPct)}">${fmtPct(sumPnlPct, 2, true)}</td>
            <td class="num">${fmtPct(sumWeight, 1)}</td>
            <td class="center">-</td>
          </tr>
        </tfoot>
      </table>`;

    // 点击持仓行直达单标的逐日追踪
    wrap.querySelectorAll("tbody tr.clickable").forEach((tr) => {
      tr.addEventListener("click", () => {
        state.selectedSymbol = tr.dataset.symbol;
        switchTab("symbol");
      });
    });
  }

  function renderLedgerTable() {
    const wrap = $("ledger-table-wrap");
    const raw = state.data.dailyLedger || [];
    const rows = state.ledgerDesc ? [...raw].reverse() : raw;
    const ddLimit = state.data.meta.drawdownThreshold || -0.08;

    if (!rows.length) {
      wrap.innerHTML = `<div class="empty-state">暂无每日资产台账记录</div>`;
      return;
    }

    const html = rows
      .map((r) => {
        return `
        <tr class="clickable" data-date="${r.date}" title="点击切换至当日快照">
          <td class="center num"><strong>${r.date}</strong></td>
          <td class="center">${r.weekday}</td>
          <td class="num">${fmtMoney(r.marketValue)}</td>
          <td class="num">${fmtMoney(r.cashTotal)}</td>
          <td class="num"><strong>${fmtMoney(r.totalAssets)}</strong></td>
          <td class="num">${fmtPct(r.positionRatio, 1)}</td>
          <td class="num ${pnlClass(r.transferNet)}">${r.transferNet ? fmtMoney(r.transferNet, true) : "-"}</td>
          <td class="num">${fmtMoney(r.cumNetInput)}</td>
          <td class="num"><span class="pnl-badge ${pillClass(r.dayPnl)}">${fmtMoney(r.dayPnl, true)}</span></td>
          <td class="num ${pnlClass(r.dayReturn)}">${fmtPct(r.dayReturn, 2, true)}</td>
          <td class="num ${pnlClass(r.cumPnl)}"><strong>${fmtMoney(r.cumPnl, true)}</strong></td>
          <td class="num ${pnlClass(r.cumReturn)}">${fmtPct(r.cumReturn, 2, true)}</td>
          <td class="num" style="color:#1d4ed8;font-weight:700;">${fmtNav(r.nav)}</td>
          <td class="num" style="${r.drawdown < 0 ? "color:var(--color-down);" : ""}">${fmtPct(r.drawdown, 2)}</td>
          <td class="left" style="color:#64748b;max-width:220px;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(r.note || "-")}</td>
        </tr>`;
      })
      .join("");

    wrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th class="center">交易日期</th>
            <th class="center">星期</th>
            <th>持仓市值</th>
            <th>现金余额</th>
            <th>账户总资产</th>
            <th>股票仓位</th>
            <th>银证转账</th>
            <th>累计净投入</th>
            <th>当日盈亏</th>
            <th>当日涨跌</th>
            <th>累计净收益</th>
            <th>累计收益率</th>
            <th>单位净值</th>
            <th>动态回撤</th>
            <th class="left">复盘备注</th>
          </tr>
        </thead>
        <tbody>${html}</tbody>
      </table>`;

    wrap.querySelectorAll("tbody tr.clickable").forEach((tr) => {
      tr.addEventListener("click", () => {
        state.selectedDate = tr.dataset.date;
        $("snapshot-date-select").value = state.selectedDate;
        refreshSnapshotViews();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
  }

  function renderTransfersTable() {
    const s = state.data.summary;
    const list = state.data.transfers || [];

    $("transfer-stats").innerHTML = `
      <div class="transfer-stat-item"><span>累计银证转入：</span><strong>${fmtMoney(s.totalDeposit)}</strong></div>
      <div class="transfer-stat-item"><span>累计银证转出：</span><strong>${fmtMoney(s.totalWithdraw)}</strong></div>
      <div class="transfer-stat-item"><span>累计净投入本金：</span><strong style="color:#2563eb;">${fmtMoney(s.cumNetInput)}</strong></div>
      <div class="transfer-stat-item"><span>累计现金分红(备忘)：</span><strong style="color:#0d9488;">${fmtMoney(s.totalDividend)}</strong></div>`;

    const wrap = $("transfers-table-wrap");
    if (!list.length) {
      wrap.innerHTML = `<div class="empty-state">暂无银证转账或分红记录</div>`;
      return;
    }

    const canEdit = state.backendMode === "supabase";
    const rowsHtml = [...list]
      .reverse()
      .map(
        (t, i) => `
      <tr>
        <td class="center num">${list.length - i}</td>
        <td class="center num">${t.date}</td>
        <td class="center"><strong>${escapeHtml(t.type)}</strong></td>
        <td class="num">${fmtMoney(t.amount)}</td>
        <td class="num"><span class="pnl-badge ${pillClass(t.netCapital)}">${fmtMoney(t.netCapital, true)}</span></td>
        <td class="center">${escapeHtml(t.bank || "-")}</td>
        <td class="left" style="color:#64748b;">${escapeHtml(t.note || "-")}</td>
        ${canEdit ? `<td class="center"><button type="button" class="btn-del-transfer" data-id="${t.id}">删除</button></td>` : ""}
      </tr>`
      )
      .join("");

    wrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th class="center">序号</th>
            <th class="center">发生日期</th>
            <th class="center">资金类型</th>
            <th>发生金额</th>
            <th>计入净投入</th>
            <th class="center">关联银行/渠道</th>
            <th class="left">备注说明</th>
            ${canEdit ? `<th class="center">操作</th>` : ""}
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;

    if (canEdit) {
      wrap.querySelectorAll(".btn-del-transfer").forEach((btn) => {
        btn.addEventListener("click", () => deleteTransferRecord(Number(btn.dataset.id)));
      });
    }
  }

  function renderSymbolTracker() {
    const symbols = state.data.symbols || [];
    const pillsEl = $("symbol-pills");
    const tableWrap = $("symbol-table-wrap");

    if (!symbols.length) {
      pillsEl.innerHTML = "";
      tableWrap.innerHTML = `<div class="empty-state">暂无历史持仓标的数据</div>`;
      return;
    }

    if (!state.selectedSymbol || !symbols.some((s) => s.name === state.selectedSymbol)) {
      state.selectedSymbol = symbols[0].name;
    }

    pillsEl.innerHTML = symbols
      .map(
        (s) => `
      <button type="button" class="symbol-pill ${s.name === state.selectedSymbol ? "active" : ""}" data-name="${escapeHtml(s.name)}">
        <span class="num">${escapeHtml(s.code)}</span>
        <span>${escapeHtml(s.name)}</span>
        ${s.active ? `<span class="tag-active">持有中</span>` : `<span style="opacity:.65;font-size:11px;">已清仓</span>`}
      </button>`
      )
      .join("");

    pillsEl.querySelectorAll(".symbol-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedSymbol = btn.dataset.name;
        renderSymbolTracker();
      });
    });

    const target = symbols.find((s) => s.name === state.selectedSymbol) || symbols[0];
    const hist = target.history || [];

    // 渲染单标的收盘价 vs 成本价 + 浮盈柱图
    const cSym = getChartInstance("chart-symbol-track");
    if (cSym) {
      const sem = getSemanticColors();
      cSym.resize();
      cSym.setOption({
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(15, 23, 42, 0.94)",
          borderWidth: 0,
          textStyle: { color: "#f8fafc", fontSize: 12 },
          formatter: (params) => {
            const idx = params[0].dataIndex;
            const h = hist[idx];
            return `
              <div style="font-weight:700;margin-bottom:4px;">${h.date} · ${escapeHtml(h.name)} (${escapeHtml(h.code)})</div>
              <div>收盘价：<b>${fmtPrice(h.closePrice)}</b> | 成本价：<b>${fmtPrice(h.costPrice)}</b></div>
              <div>持股数：<b>${fmtInt(h.shares)}</b> | 市值：<b>${fmtMoney(h.marketValue)}</b></div>
              <div>浮动盈亏：<b>${fmtMoney(h.pnl, true)} (${fmtPct(h.pnlPct, 2, true)})</b></div>`;
          },
        },
        legend: { bottom: 0, textStyle: { color: "#64748b", fontSize: 11.5 } },
        grid: { left: 60, right: 68, top: 36, bottom: 42 },
        xAxis: {
          type: "category",
          data: hist.map((h) => h.date.slice(5)),
          axisLine: { lineStyle: { color: "#cbd5e1" } },
          axisLabel: { color: "#64748b", fontSize: 11, showMaxLabel: true },
        },
        yAxis: [
          {
            type: "value",
            name: "价格",
            scale: true,
            nameTextStyle: { color: "#64748b", fontSize: 11 },
            splitLine: { lineStyle: { color: "#f1f5f9" } },
            axisLabel: { color: "#64748b", fontSize: 11, formatter: (v) => fmtPrice(v) },
          },
          {
            type: "value",
            name: "浮动盈亏",
            nameTextStyle: { color: "#64748b", fontSize: 11 },
            splitLine: { show: false },
            axisLabel: { color: "#64748b", fontSize: 11, formatter: (v) => v.toLocaleString("zh-CN") },
          },
        ],
        series: [
          {
            name: "收盘价",
            type: "line",
            yAxisIndex: 0,
            data: hist.map((h) => h.closePrice),
            symbol: "circle",
            symbolSize: 6,
            lineStyle: { width: 2.5, color: "#2563eb" },
            itemStyle: { color: "#2563eb" },
          },
          {
            name: "持仓成本价",
            type: "line",
            yAxisIndex: 0,
            data: hist.map((h) => h.costPrice),
            symbol: "none",
            lineStyle: { width: 1.8, type: "dashed", color: "#d97706" },
            itemStyle: { color: "#d97706" },
          },
          {
            name: "浮动盈亏",
            type: "bar",
            yAxisIndex: 1,
            barMaxWidth: 22,
            data: hist.map((h) => ({
              value: h.pnl,
              itemStyle: {
                color: h.pnl >= 0 ? sem.up : sem.down,
                opacity: 0.45,
                borderRadius: h.pnl >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3],
              },
            })),
          },
        ],
      }, true);
    }

    const rowsHtml = [...hist]
      .reverse()
      .map(
        (h) => `
      <tr>
        <td class="center num"><strong>${h.date}</strong></td>
        <td class="center"><span class="code-chip">${escapeHtml(h.code)}</span></td>
        <td class="num">${fmtInt(h.shares)}</td>
        <td class="num">${fmtPrice(h.costPrice)}</td>
        <td class="num"><strong>${fmtPrice(h.closePrice)}</strong></td>
        <td class="num">${fmtMoney(h.costAmount)}</td>
        <td class="num"><strong>${fmtMoney(h.marketValue)}</strong></td>
        <td class="num"><span class="pnl-badge ${pillClass(h.pnl)}">${fmtMoney(h.pnl, true)}</span></td>
        <td class="num ${pnlClass(h.pnlPct)}"><strong>${fmtPct(h.pnlPct, 2, true)}</strong></td>
        <td class="num">${fmtPct(h.weight, 1)}</td>
        <td class="left" style="color:#64748b;">${escapeHtml(h.note || "-")}</td>
      </tr>`
      )
      .join("");

    tableWrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th class="center">日期</th>
            <th class="center">记录代码</th>
            <th>持股数量</th>
            <th>成本价</th>
            <th>收盘价</th>
            <th>持仓成本</th>
            <th>当日市值</th>
            <th>浮动盈亏</th>
            <th>盈亏比例</th>
            <th>占总资产</th>
            <th class="left">备注</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  }

  // ==========================================================================
  // 7. CSV 本地导出（解密后供内部便捷归档）
  // ==========================================================================
  function downloadCsv(filename, rows) {
    const csv = "\uFEFF" + rows.map((r) => r.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function exportHoldingsCsv(ctx) {
    const header = ["日期", "代码", "标的名称", "所属板块", "持股数量", "成本价", "收盘/现价", "今日/当日盈亏", "持仓成本", "市值", "累计浮盈", "盈亏比例", "占总资产"];
    const body = ctx.holdings.map((h) => [
      h.date, h.code, h.name, h.sector, h.shares, h.costPrice, h.closePrice,
      h.todayPnl ?? 0, h.costAmount, h.marketValue, h.pnl, (h.pnlPct * 100).toFixed(2) + "%", (h.weight * 100).toFixed(2) + "%",
    ]);
    downloadCsv(`持仓明细_${ctx.snapDate}.csv`, [header, ...body]);
  }

  function exportLedgerCsv() {
    const header = ["交易日期", "星期", "持仓市值", "现金余额", "账户总资产", "股票仓位", "当日银证转账", "累计净投入", "当日盈亏", "当日涨跌幅", "累计净收益", "累计收益率", "单位净值", "动态回撤", "备注"];
    const body = (state.data.dailyLedger || []).map((r) => [
      r.date, r.weekday, r.marketValue, r.cashTotal, r.totalAssets,
      (r.positionRatio * 100).toFixed(2) + "%", r.transferNet, r.cumNetInput,
      r.dayPnl, (r.dayReturn * 100).toFixed(2) + "%", r.cumPnl,
      (r.cumReturn * 100).toFixed(2) + "%", r.nav.toFixed(4), (r.drawdown * 100).toFixed(2) + "%", r.note,
    ]);
    downloadCsv(`每日资产台账_${state.data.meta.latestDate}.csv`, [header, ...body]);
  }

  // ==========================================================================
  // 8. 视图切换与状态联动
  // ==========================================================================
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll("#tabs-nav .tab-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tabName);
    });
    ["holdings", "ledger", "transfers", "symbol"].forEach((t) => {
      $(`pane-${t}`).classList.toggle("hidden", t !== tabName);
    });
    const ctx = getSnapshotContext();
    renderTabTools(ctx);
    if (tabName === "symbol") {
      setTimeout(() => renderSymbolTracker(), 20);
    }
  }

  function refreshSnapshotViews() {
    const ctx = getSnapshotContext();
    renderAlerts(ctx);
    renderKpis(ctx);
    renderMainCharts(ctx);
    renderHoldingsTable(ctx);
    renderTabTools(ctx);
  }

  function stopLivePolling() {
    if (state.liveTimer) {
      clearInterval(state.liveTimer);
      state.liveTimer = null;
    }
  }

  async function syncFromCloudAndRefreshQuotes(options = {}) {
    const { silent = false } = options;
    if (!state.data) return;

    const refreshBtn = $("live-refresh-btn");
    const liveBtn = $("live-quote-btn");
    const lbl = $("live-quote-label");
    const prevRefreshText = refreshBtn ? refreshBtn.textContent : "刷新数据与行情";

    if (!silent) {
      if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.textContent = "同步中...";
      }
      if (liveBtn) liveBtn.disabled = true;
      if (lbl) lbl.textContent = "同步中...";
    }

    try {
      // 1. 先同步云端最新台账与持仓（确保 16:20 自动收盘或他人刚录入的交易立即生效；后台静默轮询不写访问日志）
      if (state.backendMode === "supabase" && state.authToken) {
        const wasOnLatest = state.selectedDate === state.data.meta.latestDate;
        const resp = await callPortfolioApi("get_portfolio", {
          silent: Boolean(silent),
          manualRefresh: !silent,
        });
        if (resp && resp.portfolio) {
          state.data = resp.portfolio;
          if (wasOnLatest || !state.selectedDate) {
            state.selectedDate = resp.portfolio.meta.latestDate;
          }
          renderHeader();
          renderLedgerTable();
          renderTransfersTable();
          if (state.activeTab === "symbol") renderSymbolTracker();
        }
      }
      // 2. 再拉取最新实时行情并重绘 KPI、持仓表与 4 张图表
      await refreshLiveQuotes({ silent });
      if (!silent && refreshBtn) {
        const t = new Date().toLocaleTimeString("zh-CN", { hour12: false });
        refreshBtn.textContent = `已刷新 ${t}`;
        setTimeout(() => {
          if (refreshBtn) refreshBtn.textContent = "刷新数据与行情";
        }, 2500);
      }
    } catch (err) {
      if (err && err.status === 401) {
        if (!silent) {
          alert("登录会话已过期，请重新输入密码登录。");
          lockDashboard();
        }
        return;
      }
      if (!silent) {
        alert(err.message || "同步数据失败，请检查网络后重试");
        if (refreshBtn) refreshBtn.textContent = prevRefreshText;
      }
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
      if (liveBtn) liveBtn.disabled = false;
      if (lbl) lbl.textContent = state.liveMode ? "实时估值中" : "实时行情";
    }
  }

  function startLivePolling() {
    stopLivePolling();
    let tickCount = 0;
    state.liveTimer = setInterval(() => {
      if (state.data && state.liveMode && !document.hidden) {
        tickCount += 1;
        // 每 30 秒静默刷新行情；每 2 分钟（第 4 次）顺带静默拉一次云数据库台账，实现 16:20 归档后免刷屏自动出现
        if (tickCount % 4 === 0 && state.backendMode === "supabase" && state.authToken) {
          syncFromCloudAndRefreshQuotes({ silent: true });
        } else {
          refreshLiveQuotes({ silent: true });
        }
      }
    }, 30000);
  }

  function mountDashboard(decryptedData) {
    state.data = decryptedData;
    state.selectedDate = decryptedData.meta.latestDate;

    $("login-gate").classList.add("hidden");
    $("dashboard-app").classList.remove("hidden");

    renderHeader();
    const ctx = getSnapshotContext();
    renderAlerts(ctx);
    renderKpis(ctx);
    renderMainCharts(ctx);
    renderHoldingsTable(ctx);
    renderLedgerTable();
    renderTransfersTable();
    renderTabTools(ctx);

    // 确保所有 ECharts 实例在可见后正确测量尺寸
    setTimeout(() => {
      Object.values(state.charts).forEach((ch) => ch && ch.resize());
    }, 60);

    // 进入看板后自动拉取最新实时行情（无需手动点击），并开启 30 秒静默自动刷新
    refreshLiveQuotes({ silent: true });
    startLivePolling();
  }

  async function refreshLiveQuotes(options = {}) {
    const { silent = false } = options;
    if (!state.data) return;
    const latestDate = state.data.meta.latestDate;
    const latestHoldings = (state.data.holdingsByDate && state.data.holdingsByDate[latestDate]) || [];
    if (!latestHoldings.length) return;

    const btn = $("live-quote-btn");
    const lbl = $("live-quote-label");
    if (!silent) {
      btn.disabled = true;
      lbl.textContent = "拉取行情中...";
    }

    try {
      const codes = latestHoldings.map((h) => h.code);
      const quotes = await fetchLiveQuotesBrowser(codes);
      // 仅当用户仍停留在最新日期视图（未切去回看历史）时应用实时数据
      if (state.selectedDate === latestDate) {
        $("snapshot-date-select").value = latestDate;
        state.liveQuotes = quotes;
        state.liveMode = true;
        state.liveUpdatedAt = new Date().toLocaleTimeString("zh-CN", { hour12: false });
        refreshSnapshotViews();
      }
    } catch (err) {
      if (!silent) {
        alert(err.message || "获取实时行情失败，请稍后重试");
      }
      lbl.textContent = state.liveMode ? "实时估值中" : "实时行情";
    } finally {
      btn.disabled = false;
    }
  }

  function exitLiveMode() {
    stopLivePolling();
    state.liveMode = false;
    refreshSnapshotViews();
  }

  function applyUpdatedPortfolio(newPortfolio, focusDate = null) {
    state.data = newPortfolio;
    state.selectedDate = focusDate || newPortfolio.meta.latestDate;
    if (state.selectedDate !== newPortfolio.meta.latestDate) {
      state.liveMode = false;
    }

    renderHeader();
    const ctx = getSnapshotContext();
    renderAlerts(ctx);
    renderKpis(ctx);
    renderMainCharts(ctx);
    renderHoldingsTable(ctx);
    renderLedgerTable();
    renderTransfersTable();
    renderTabTools(ctx);
    if (state.activeTab === "symbol") {
      renderSymbolTracker();
    }

    if (state.selectedDate === newPortfolio.meta.latestDate) {
      refreshLiveQuotes({ silent: true });
      startLivePolling();
    }
  }

  // ==========================================================================
  // 8.5 在线交易录入与银证转账维护弹窗（直写 Supabase PostgreSQL）
  // ==========================================================================
  function showModalFeedback(msg, type = "error") {
    const el = $("modal-feedback");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.className = `modal-feedback ${type}`;
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function switchModalTab(tabName) {
    state.modalTab = tabName;
    showModalFeedback("");
    document.querySelectorAll("#modal-tabs .modal-tab-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mtab === tabName);
    });
    ["day", "transfer", "sync"].forEach((t) => {
      $(`mpane-${t}`).classList.toggle("hidden", t !== tabName);
    });
  }

  function createHoldingEditRow(item = {}) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><input type="text" class="cell-input f-code" value="${escapeHtml(item.code || "")}" placeholder="如 07709" /></td>
      <td><input type="text" class="cell-input f-name" value="${escapeHtml(item.name || "")}" placeholder="标的名称" /></td>
      <td><input type="text" class="cell-input f-sector" value="${escapeHtml(item.sector || "科技半导体")}" placeholder="板块" /></td>
      <td><input type="number" step="any" min="0" class="cell-input num f-shares" value="${item.shares !== undefined ? item.shares : ""}" placeholder="股数" /></td>
      <td><input type="number" step="any" min="0" class="cell-input num f-cost" value="${item.costPrice !== undefined ? item.costPrice : ""}" placeholder="成本价" /></td>
      <td><input type="number" step="any" min="0" class="cell-input num f-close" value="${item.closePrice !== undefined ? item.closePrice : ""}" placeholder="收盘/现价" /></td>
      <td class="num f-mv" style="text-align:right;font-weight:600;color:#0f172a;">¥0.00</td>
      <td style="text-align:center;"><button type="button" class="btn-del-row" title="删除此标的">&times;</button></td>
    `;
    tr.querySelectorAll("input").forEach((inp) => {
      inp.addEventListener("input", updateEditDayPreview);
    });
    tr.querySelector(".btn-del-row").addEventListener("click", () => {
      tr.remove();
      updateEditDayPreview();
    });
    return tr;
  }

  function renderEditorRows(rows) {
    const tbody = $("edit-holdings-tbody");
    tbody.innerHTML = "";
    (rows || []).forEach((h) => tbody.appendChild(createHoldingEditRow(h)));
    updateEditDayPreview();
  }

  function collectEditorHoldings() {
    const out = [];
    document.querySelectorAll("#edit-holdings-tbody tr").forEach((tr) => {
      const code = tr.querySelector(".f-code").value.trim();
      const name = tr.querySelector(".f-name").value.trim() || code;
      const sector = tr.querySelector(".f-sector").value.trim() || "其他板块";
      const shares = Number(tr.querySelector(".f-shares").value || 0);
      const costPrice = Number(tr.querySelector(".f-cost").value || 0);
      const closePrice = Number(tr.querySelector(".f-close").value || 0);
      if (code && shares > 0) {
        out.push({ code, name, sector, shares, costPrice, closePrice });
      }
    });
    return out;
  }

  function updateEditDayPreview() {
    let totalMv = 0;
    document.querySelectorAll("#edit-holdings-tbody tr").forEach((tr) => {
      const sh = Number(tr.querySelector(".f-shares").value || 0);
      const px = Number(tr.querySelector(".f-close").value || 0);
      const mv = Number.isFinite(sh * px) ? sh * px : 0;
      totalMv += mv;
      tr.querySelector(".f-mv").textContent = fmtMoney(mv);
    });
    const avail = Number($("edit-avail-cash").value || 0);
    const repo = Number($("edit-repo-cash").value || 0);
    const cash = avail + repo;
    const total = totalMv + cash;
    const pos = total > 0 ? totalMv / total : 0;
    $("prev-mv").textContent = fmtMoney(totalMv);
    $("prev-cash").textContent = fmtMoney(cash);
    $("prev-total").textContent = fmtMoney(total);
    $("prev-pos").textContent = fmtPct(pos, 1);
  }

  function loadDateIntoEditor(dateStr, forceCopyPrev = false) {
    if (!state.data) return;
    const ledger = state.data.dailyLedger || [];
    const existingRow = !forceCopyPrev ? ledger.find((r) => r.date === dateStr) : null;
    const badge = $("edit-date-status");

    if (existingRow) {
      badge.textContent = "编辑已有交易日";
      badge.className = "date-status-badge existing";
      const hList = (state.data.holdingsByDate && state.data.holdingsByDate[dateStr]) || [];
      renderEditorRows(hList);
      $("edit-avail-cash").value = Number(existingRow.availCash || 0).toFixed(2);
      $("edit-repo-cash").value = Number(existingRow.repoCash || 0).toFixed(2);
      $("edit-day-note").value = existingRow.note || "";
      updateEditDayPreview();
      return;
    }

    // 新增日期：自动寻找该日期之前的最近一个交易日作为预填基线
    const prevRows = ledger.filter((r) => r.date < dateStr);
    const baseRow = prevRows.length ? prevRows[prevRows.length - 1] : (ledger.length ? ledger[ledger.length - 1] : null);
    badge.textContent = baseRow ? `新增日期（已预填 ${baseRow.date} 持仓）` : "新增交易日";
    badge.className = "date-status-badge";
    if (baseRow) {
      const baseHoldings = (state.data.holdingsByDate && state.data.holdingsByDate[baseRow.date]) || [];
      // 若当前已有盘中实时报价，自动用实时现价填好，省去手动输入
      const prefilled = baseHoldings.map((h) => ({
        ...h,
        closePrice: state.liveQuotes && state.liveQuotes[h.code] ? state.liveQuotes[h.code].price : h.closePrice,
      }));
      renderEditorRows(prefilled);
      $("edit-avail-cash").value = Number(baseRow.availCash || 0).toFixed(2);
      $("edit-repo-cash").value = Number(baseRow.repoCash || 0).toFixed(2);
      $("edit-day-note").value = "";
    } else {
      renderEditorRows([]);
      $("edit-avail-cash").value = "0.00";
      $("edit-repo-cash").value = "0.00";
      $("edit-day-note").value = "";
    }
    updateEditDayPreview();
  }

  function openTradeModal(defaultTab = "day") {
    if (!state.data) return;
    if (state.backendMode !== "supabase") {
      alert("当前处于离线只读备份模式，请恢复网络连接重新登录后再在线录入交易。");
      return;
    }
    const today = getCnTodayStr();
    $("edit-trade-date").value = today;
    $("tr-date").value = today;
    $("tr-amount").value = "";
    $("tr-note").value = "";
    if (!$("tr-bank").value) {
      const lastTr = (state.data.transfers || []).slice(-1)[0];
      if (lastTr && lastTr.bank) $("tr-bank").value = lastTr.bank;
    }
    loadDateIntoEditor(today, false);
    switchModalTab(defaultTab);
    $("trade-modal").classList.remove("hidden");
  }

  function closeTradeModal() {
    $("trade-modal").classList.add("hidden");
    showModalFeedback("");
  }

  async function fillLivePricesInEditor() {
    const rows = Array.from(document.querySelectorAll("#edit-holdings-tbody tr"));
    const codes = rows.map((tr) => tr.querySelector(".f-code").value.trim()).filter(Boolean);
    if (!codes.length) {
      showModalFeedback("请先填写至少一只标的的代码。");
      return;
    }
    const btn = $("btn-fill-live-prices");
    btn.disabled = true;
    btn.textContent = "拉取最新价中...";
    showModalFeedback("");
    try {
      const quotes = await fetchLiveQuotesBrowser(codes);
      let updated = 0;
      rows.forEach((tr) => {
        const c = tr.querySelector(".f-code").value.trim();
        if (c && quotes[c]) {
          tr.querySelector(".f-close").value = quotes[c].price;
          updated += 1;
        }
      });
      updateEditDayPreview();
      showModalFeedback(`已自动填入 ${updated} 只标的的最新实时报价。`, "success");
    } catch (err) {
      showModalFeedback(err.message || "拉取最新行情失败，请手动填写收盘价。");
    } finally {
      btn.disabled = false;
      btn.textContent = "自动填入最新价";
    }
  }

  async function handleSaveDay() {
    const tradeDate = $("edit-trade-date").value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
      showModalFeedback("请选择有效的交易日期。");
      return;
    }
    const availCash = Number($("edit-avail-cash").value || 0);
    const repoCash = Number($("edit-repo-cash").value || 0);
    const note = $("edit-day-note").value.trim();
    const holdings = collectEditorHoldings();

    const btn = $("btn-save-day");
    btn.disabled = true;
    btn.textContent = "正在写入云库...";
    showModalFeedback("");
    try {
      const resp = await callPortfolioApi("save_day", {
        tradeDate,
        availCash,
        repoCash,
        note,
        holdings,
      });
      if (resp && resp.portfolio) {
        applyUpdatedPortfolio(resp.portfolio, tradeDate);
      }
      showModalFeedback(`${tradeDate} 持仓与现金已保存至云端数据库，全周期净值已重算！`, "success");
      setTimeout(() => closeTradeModal(), 700);
    } catch (err) {
      if (err.status === 401) {
        alert("登录会话已过期，请重新输入密码登录。");
        lockDashboard();
        return;
      }
      showModalFeedback(err.message || "保存失败，请检查网络后重试。");
    } finally {
      btn.disabled = false;
      btn.textContent = "保存到云端数据库";
    }
  }

  async function handleSaveTransfer() {
    const transferDate = $("tr-date").value.trim();
    const transferType = $("tr-type").value;
    const amount = Number($("tr-amount").value || 0);
    const bank = $("tr-bank").value.trim();
    const note = $("tr-note").value.trim();

    if (!/^\d{4}-\d{2}-\d{2}$/.test(transferDate) || !Number.isFinite(amount) || amount <= 0) {
      showModalFeedback("请填写有效的发生日期以及大于 0 的发生金额。");
      return;
    }

    const btn = $("btn-save-tr");
    btn.disabled = true;
    btn.textContent = "正在写入云库...";
    showModalFeedback("");
    try {
      const resp = await callPortfolioApi("add_transfer", {
        transferDate,
        transferType,
        amount,
        bank,
        note,
      });
      if (resp && resp.portfolio) {
        applyUpdatedPortfolio(resp.portfolio, resp.portfolio.meta.latestDate);
      }
      showModalFeedback(`${transferDate} ${transferType} ${fmtMoney(amount)} 已入库并重算净值！`, "success");
      setTimeout(() => closeTradeModal(), 700);
    } catch (err) {
      if (err.status === 401) {
        alert("登录会话已过期，请重新输入密码登录。");
        lockDashboard();
        return;
      }
      showModalFeedback(err.message || "保存资金流水失败，请稍后重试。");
    } finally {
      btn.disabled = false;
      btn.textContent = "保存资金流水";
    }
  }

  async function deleteTransferRecord(id) {
    if (!id) return;
    if (!confirm("确认删除这条资金流水记录吗？删除后系统将自动按份额净值法重算全周期净值。")) {
      return;
    }
    try {
      const resp = await callPortfolioApi("delete_transfer", { id });
      if (resp && resp.portfolio) {
        applyUpdatedPortfolio(resp.portfolio, state.selectedDate);
      }
    } catch (err) {
      if (err.status === 401) {
        alert("登录会话已过期，请重新输入密码登录。");
        lockDashboard();
        return;
      }
      alert(err.message || "删除失败，请稍后重试。");
    }
  }

  // ==========================================================================
  // 8.8 隐藏管理员入口与访客访问审计面板（仅管理员独立会话可访问）
  // ==========================================================================
  function saveAdminToken(token) {
    state.adminToken = token;
    try {
      sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
    } catch (_) {}
  }

  function loadAdminToken() {
    if (state.adminToken) return state.adminToken;
    try {
      const t = sessionStorage.getItem(ADMIN_TOKEN_KEY);
      if (t) state.adminToken = t;
      return t || null;
    } catch (_) {
      return null;
    }
  }

  function clearAdminToken() {
    state.adminToken = null;
    state.adminLogs = [];
    state.adminStats = null;
    try {
      sessionStorage.removeItem(ADMIN_TOKEN_KEY);
    } catch (_) {}
  }

  async function callAdminApi(action, payload = {}, tokenOverride = null) {
    const headers = {
      "Content-Type": "application/json",
      apikey: SUPABASE_PUBLISHABLE_KEY,
    };
    const tok = tokenOverride !== null ? tokenOverride : loadAdminToken();
    if (tok) {
      headers["x-admin-token"] = tok;
    }
    const resp = await fetch(SUPABASE_API_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ action, ...payload }),
    });
    let data = {};
    try {
      data = await resp.json();
    } catch (_) {
      data = {};
    }
    if (!resp.ok) {
      const err = new Error(data.error || `管理员接口异常 (${resp.status})`);
      err.status = resp.status;
      throw err;
    }
    return data;
  }

  function showAdminFeedback(msg, type = "error") {
    const el = $("admin-feedback");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.className = `modal-feedback ${type}`;
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function formatAuditEventMeta(eventType) {
    const map = {
      login_success: { label: "密码登录", cls: "ev-login" },
      page_view: { label: "访问看板", cls: "ev-view" },
      login_failed: { label: "访客密错", cls: "ev-failed" },
      trade_edit: { label: "在线改账", cls: "ev-edit" },
      admin_login: { label: "管理员登录", cls: "ev-admin" },
      admin_login_failed: { label: "管密错误", cls: "ev-failed" },
    };
    return map[eventType] || { label: eventType || "访问", cls: "ev-view" };
  }

  function getFilteredAdminLogs() {
    const filter = $("admin-event-filter") ? $("admin-event-filter").value : "all";
    const kw = ($("admin-search-input") ? $("admin-search-input").value : "").trim().toLowerCase();

    return (state.adminLogs || []).filter((r) => {
      if (filter === "visitor" && !["login_success", "page_view"].includes(r.eventType)) return false;
      if (filter === "failed" && !["login_failed", "admin_login_failed"].includes(r.eventType)) return false;
      if (filter === "trade_edit" && r.eventType !== "trade_edit") return false;
      if (filter === "admin" && !["admin_login", "admin_login_failed"].includes(r.eventType)) return false;
      if (kw) {
        const hay = `${r.visitedAtCn} ${r.ipAddress} ${r.ipLocation} ${r.ipIsp} ${r.deviceSummary} ${r.detail}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }

  function renderAdminAuditView() {
    const st = state.adminStats || { todayVisits: 0, last7dVisits: 0, uniqueIps7d: 0, failedAttempts7d: 0 };
    $("admin-stats-grid").innerHTML = `
      <div class="admin-stat-card">
        <div class="admin-stat-label">今日访客访问</div>
        <div class="admin-stat-val">${fmtInt(st.todayVisits)}</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">近 7 天总访问</div>
        <div class="admin-stat-val">${fmtInt(st.last7dVisits)}</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">近 7 天独立 IP</div>
        <div class="admin-stat-val">${fmtInt(st.uniqueIps7d)}</div>
      </div>
      <div class="admin-stat-card">
        <div class="admin-stat-label">近 7 天密码错误</div>
        <div class="admin-stat-val ${st.failedAttempts7d > 0 ? "alert" : ""}">${fmtInt(st.failedAttempts7d)}</div>
      </div>`;

    const list = getFilteredAdminLogs();
    const wrap = $("admin-logs-wrap");
    if (!list.length) {
      wrap.innerHTML = `<div class="empty-state">当前筛选条件下暂无访问记录</div>`;
      return;
    }

    const rowsHtml = list
      .map((r) => {
        const ev = formatAuditEventMeta(r.eventType);
        const ispHtml = r.ipIsp ? `<div class="loc-isp">${escapeHtml(r.ipIsp)}</div>` : "";
        return `
        <tr>
          <td class="center num">${escapeHtml(r.visitedAtCn)}</td>
          <td class="center"><span class="ev-badge ${ev.cls}">${escapeHtml(ev.label)}</span></td>
          <td class="center"><span class="code-chip">${escapeHtml(r.ipAddress || "-")}</span></td>
          <td class="left">
            <div class="loc-main">${escapeHtml(r.ipLocation || "未知地区")}</div>
            ${ispHtml}
          </td>
          <td class="center">${escapeHtml(r.deviceSummary || "-")}</td>
          <td class="left" style="color:#64748b;">${escapeHtml(r.detail || "-")}</td>
        </tr>`;
      })
      .join("");

    wrap.innerHTML = `
      <table class="data-table admin-logs-table">
        <thead>
          <tr>
            <th class="center">访问时间（北京时间）</th>
            <th class="center">事件类型</th>
            <th class="center">IP 地址</th>
            <th class="left">IP 所在地 / 运营商</th>
            <th class="center">访问设备</th>
            <th class="left">操作说明</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  }

  async function loadAdminLogs() {
    const refreshBtn = $("btn-admin-refresh");
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "加载中...";
    }
    try {
      const resp = await callAdminApi("admin_get_logs", { limit: 300 });
      state.adminStats = resp.stats || null;
      state.adminLogs = resp.logs || [];
      $("admin-login-view").classList.add("hidden");
      $("admin-panel-view").classList.remove("hidden");
      renderAdminAuditView();
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        clearAdminToken();
        $("admin-panel-view").classList.add("hidden");
        $("admin-login-view").classList.remove("hidden");
        showAdminFeedback("管理员会话已过期，请重新输入管理员密码。");
        setTimeout(() => $("admin-pwd-input") && $("admin-pwd-input").focus(), 40);
      } else {
        showAdminFeedback(err.message || "加载访问日志失败，请稍后重试。");
      }
    } finally {
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "刷新日志";
      }
    }
  }

  function openAdminModal() {
    showAdminFeedback("");
    $("admin-chpwd-box").classList.add("hidden");
    $("admin-modal").classList.remove("hidden");

    const tok = loadAdminToken();
    if (tok) {
      $("admin-login-view").classList.add("hidden");
      $("admin-panel-view").classList.remove("hidden");
      loadAdminLogs();
    } else {
      $("admin-panel-view").classList.add("hidden");
      $("admin-login-view").classList.remove("hidden");
      $("admin-pwd-input").value = "";
      setTimeout(() => $("admin-pwd-input").focus(), 40);
    }
  }

  function closeAdminModal() {
    $("admin-modal").classList.add("hidden");
    showAdminFeedback("");
    $("admin-pwd-input").value = "";
  }

  async function handleAdminLoginSubmit(e) {
    e.preventDefault();
    const pwd = $("admin-pwd-input").value;
    if (!pwd) return;
    const btn = $("btn-admin-login-submit");
    btn.disabled = true;
    btn.textContent = "正在验证...";
    showAdminFeedback("");
    try {
      const resp = await callAdminApi("admin_login", { password: pwd }, "");
      saveAdminToken(resp.adminToken);
      $("admin-pwd-input").value = "";
      await loadAdminLogs();
    } catch (err) {
      showAdminFeedback(err.message || "管理员验证失败。");
      $("admin-pwd-input").select();
    } finally {
      btn.disabled = false;
      btn.textContent = "进入审计中心";
    }
  }

  async function handleAdminChangePwdSubmit(e) {
    e.preventDefault();
    const curPwd = $("admin-old-pwd").value;
    const newPwd = $("admin-new-pwd").value;
    const confirmPwd = $("admin-confirm-pwd").value;
    if (newPwd.length < 6) {
      showAdminFeedback("新管理员密码长度不能少于 6 位。");
      return;
    }
    if (newPwd !== confirmPwd) {
      showAdminFeedback("两次输入的新密码不一致。");
      return;
    }
    const btn = $("btn-admin-save-pwd");
    btn.disabled = true;
    btn.textContent = "更新中...";
    showAdminFeedback("");
    try {
      const resp = await callAdminApi("admin_change_password", {
        currentPassword: curPwd,
        newPassword: newPwd,
      });
      if (resp.adminToken) saveAdminToken(resp.adminToken);
      $("admin-old-pwd").value = "";
      $("admin-new-pwd").value = "";
      $("admin-confirm-pwd").value = "";
      $("admin-chpwd-box").classList.add("hidden");
      showAdminFeedback("管理员密码已安全更新并生效。", "success");
    } catch (err) {
      showAdminFeedback(err.message || "修改管理员密码失败。");
    } finally {
      btn.disabled = false;
      btn.textContent = "更新密码";
    }
  }

  function exportAdminLogsCsv() {
    const list = getFilteredAdminLogs();
    if (!list.length) {
      showAdminFeedback("当前没有可导出的访问记录。");
      return;
    }
    const header = ["访问时间(北京时间)", "事件类型", "IP地址", "IP所在地", "运营商", "访问设备", "操作说明"];
    const rows = list.map((r) => [
      r.visitedAtCn,
      formatAuditEventMeta(r.eventType).label,
      r.ipAddress,
      r.ipLocation,
      r.ipIsp,
      r.deviceSummary,
      r.detail,
    ]);
    downloadCsv(`访问审计日志_${getCnTodayStr()}.csv`, [header, ...rows]);
  }

  function bindHiddenAdminTriggers() {
    // 1. 连续点击登录页盾牌或看板左上角品牌图标 5 次（3 秒内），手机与电脑均可用，界面零痕迹
    let tapCount = 0;
    let tapTimer = null;
    const onSecretTap = () => {
      tapCount += 1;
      clearTimeout(tapTimer);
      if (tapCount >= 5) {
        tapCount = 0;
        openAdminModal();
        return;
      }
      tapTimer = setTimeout(() => {
        tapCount = 0;
      }, 2800);
    };
    const t1 = $("login-logo-trigger");
    const t2 = $("brand-icon-trigger");
    if (t1) t1.addEventListener("click", onSecretTap);
    if (t2) t2.addEventListener("click", onSecretTap);

    // 2. 桌面快捷键 Ctrl + Shift + A（Mac 兼容 Cmd + Shift + A）
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && String(e.key || "").toLowerCase() === "a") {
        e.preventDefault();
        openAdminModal();
      }
    });

    // 3. 绑定管理员弹窗内部交互（仅当按下与松开都在遮罩层本身时才关闭，防止拖选文字误关）
    $("close-admin-modal-btn").addEventListener("click", closeAdminModal);
    $("btn-admin-cancel").addEventListener("click", closeAdminModal);
    let adminBackdropMouseDown = false;
    $("admin-modal").addEventListener("mousedown", (e) => {
      adminBackdropMouseDown = e.target === $("admin-modal");
    });
    $("admin-modal").addEventListener("click", (e) => {
      if (adminBackdropMouseDown && e.target === $("admin-modal")) {
        closeAdminModal();
      }
      adminBackdropMouseDown = false;
    });
    $("toggle-admin-pwd-btn").addEventListener("click", () => {
      const inp = $("admin-pwd-input");
      inp.type = inp.type === "password" ? "text" : "password";
      inp.focus();
    });
    $("admin-login-form").addEventListener("submit", handleAdminLoginSubmit);
    $("admin-event-filter").addEventListener("change", renderAdminAuditView);
    $("admin-search-input").addEventListener("input", renderAdminAuditView);
    $("btn-admin-refresh").addEventListener("click", loadAdminLogs);
    $("btn-admin-export").addEventListener("click", exportAdminLogsCsv);
    $("btn-admin-toggle-pwd").addEventListener("click", () => {
      $("admin-chpwd-box").classList.toggle("hidden");
      showAdminFeedback("");
    });
    $("admin-chpwd-box").addEventListener("submit", handleAdminChangePwdSubmit);
    $("btn-admin-logout").addEventListener("click", () => {
      clearAdminToken();
      $("admin-panel-view").classList.add("hidden");
      $("admin-login-view").classList.remove("hidden");
      $("admin-pwd-input").value = "";
      showAdminFeedback("已安全退出管理员会话。", "success");
    });

    // 4. 暗号 URL 触发（#admin 或 ?mode=admin），打开后立即悄悄抹去地址栏暗号参数
    const checkHashOrQuery = () => {
      const hasHash = window.location.hash === "#admin";
      const params = new URLSearchParams(window.location.search);
      const hasQuery = params.get("mode") === "admin";
      if (hasHash || hasQuery) {
        if (hasQuery) params.delete("mode");
        const cleanSearch = params.toString() ? `?${params.toString()}` : "";
        try {
          window.history.replaceState(null, "", `${window.location.pathname}${cleanSearch}`);
        } catch (_) {}
        openAdminModal();
      }
    };
    window.addEventListener("hashchange", checkHashOrQuery);
    checkHashOrQuery();
  }

  function lockDashboard() {
    stopLivePolling();
    clearSessionToken();
    closeTradeModal();
    closeAdminModal();
    clearAdminToken();
    state.authToken = null;
    state.data = null;
    state.liveMode = false;
    state.liveQuotes = null;
    $("dashboard-app").classList.add("hidden");
    $("login-gate").classList.remove("hidden");
    $("password-input").value = "";
    $("login-error").classList.add("hidden");
    $("password-input").focus();
  }

  function applyColorScheme(greenUp) {
    state.greenUp = Boolean(greenUp);
    document.body.classList.toggle("scheme-green-up", state.greenUp);
    $("color-scheme-label").textContent = state.greenUp ? "绿涨红跌" : "红涨绿跌";
    try {
      localStorage.setItem(SCHEME_KEY, state.greenUp ? "green-up" : "red-up");
    } catch (_) {}
    if (state.data) {
      const ctx = getSnapshotContext();
      renderMainCharts(ctx);
      if (state.activeTab === "symbol") renderSymbolTracker();
    }
  }

  // ==========================================================================
  // 9. 初始化与事件绑定
  // ==========================================================================
  async function handleUnlock(password, remember) {
    const errEl = $("login-error");
    const btn = $("login-submit-btn");
    const spinner = $("login-spinner");
    const btnText = $("login-btn-text");
    const card = $("login-card");

    errEl.classList.add("hidden");
    btn.disabled = true;
    spinner.classList.remove("hidden");
    btnText.textContent = "正在验证并连接云库...";

    try {
      // 优先通过 Supabase 云端接口核验密码并拉取 PostgreSQL 最新实时数据
      const resp = await callPortfolioApi("login", { password }, "");
      state.authToken = resp.token;
      state.backendMode = "supabase";
      if (remember) {
        saveSessionToken(resp.token);
      } else {
        clearSessionToken();
      }
      mountDashboard(resp.portfolio);
      return;
    } catch (err) {
      // 401 密码错误直接拦截，绝不降级
      if (err && err.status === 401) {
        errEl.textContent = err.message || "密码错误，请重新输入内部访问密码。";
        errEl.classList.remove("hidden");
        card.classList.remove("shake");
        void card.offsetWidth;
        card.classList.add("shake");
        $("password-input").select();
        return;
      }

      // 仅在网络断开/云端不可达时降级使用本地静态 AES-256-GCM 密文只读兜底
      try {
        if (!state.encPayload) {
          state.encPayload = await loadEncryptedBundle();
        }
        const decrypted = await decryptPortfolio(state.encPayload, password);
        state.authToken = null;
        state.backendMode = "offline";
        mountDashboard(decrypted);
        return;
      } catch (fallbackErr) {
        errEl.textContent = fallbackErr.message || err.message || "连接云库失败，请稍后重试。";
        errEl.classList.remove("hidden");
        card.classList.remove("shake");
        void card.offsetWidth;
        card.classList.add("shake");
        $("password-input").select();
      }
    } finally {
      btn.disabled = false;
      spinner.classList.add("hidden");
      btnText.textContent = "验证并登录查看";
    }
  }

  async function tryAutoLoginWithToken() {
    const savedToken = loadSessionToken();
    if (!savedToken) return false;

    const btn = $("login-submit-btn");
    const spinner = $("login-spinner");
    const btnText = $("login-btn-text");
    btn.disabled = true;
    spinner.classList.remove("hidden");
    btnText.textContent = "正在同步云端数据...";

    try {
      const resp = await callPortfolioApi("get_portfolio", {}, savedToken);
      state.authToken = savedToken;
      state.backendMode = "supabase";
      mountDashboard(resp.portfolio);
      return true;
    } catch (err) {
      if (err && err.status === 401) {
        clearSessionToken();
      }
      return false;
    } finally {
      btn.disabled = false;
      spinner.classList.add("hidden");
      btnText.textContent = "验证并登录查看";
    }
  }

  async function init() {
    // 清理旧版本地密码缓存，全面升级为服务端签名令牌
    try {
      localStorage.removeItem(LEGACY_SESSION_KEY);
    } catch (_) {}

    // 恢复配色偏好（默认红涨绿跌）
    try {
      const savedScheme = localStorage.getItem(SCHEME_KEY);
      if (savedScheme === "green-up") applyColorScheme(true);
    } catch (_) {}

    // 绑定登录表单交互
    $("toggle-pwd-btn").addEventListener("click", () => {
      const input = $("password-input");
      input.type = input.type === "password" ? "text" : "password";
      input.focus();
    });

    $("login-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const pwd = $("password-input").value;
      const remember = $("remember-checkbox").checked;
      handleUnlock(pwd, remember);
    });

    // 绑定看板头部与交互控件
    $("live-quote-btn").addEventListener("click", () => {
      syncFromCloudAndRefreshQuotes({ silent: false });
      startLivePolling();
    });
    $("live-refresh-btn").addEventListener("click", () => syncFromCloudAndRefreshQuotes({ silent: false }));
    $("live-exit-btn").addEventListener("click", exitLiveMode);

    // 绑定在线交易录入与资金维护弹窗控件
    // 说明：交易录入表单不绑定点击遮罩自动关闭，避免拖选金额/数字滑出弹窗边缘或误点外部导致已填内容丢失
    $("open-trade-modal-btn").addEventListener("click", () => openTradeModal("day"));
    $("close-trade-modal-btn").addEventListener("click", closeTradeModal);
    $("btn-cancel-day").addEventListener("click", closeTradeModal);
    $("btn-cancel-tr").addEventListener("click", closeTradeModal);
    $("btn-close-sync").addEventListener("click", closeTradeModal);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.isComposing) {
        const tag = document.activeElement ? document.activeElement.tagName : "";
        if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
        if (!$("admin-modal").classList.contains("hidden")) closeAdminModal();
        else if (!$("trade-modal").classList.contains("hidden")) closeTradeModal();
      }
    });
    document.querySelectorAll("#modal-tabs .modal-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchModalTab(btn.dataset.mtab));
    });
    $("edit-trade-date").addEventListener("change", (e) => {
      if (e.target.value) loadDateIntoEditor(e.target.value, false);
    });
    $("btn-copy-prev-day").addEventListener("click", () => {
      const dt = $("edit-trade-date").value || getCnTodayStr();
      loadDateIntoEditor(dt, true);
      showModalFeedback("已复制最近交易日持仓与现金，可直接修改变动项。", "success");
    });
    $("btn-fill-live-prices").addEventListener("click", fillLivePricesInEditor);
    $("btn-add-holding-row").addEventListener("click", () => {
      const row = createHoldingEditRow({});
      $("edit-holdings-tbody").appendChild(row);
      row.querySelector(".f-code").focus();
      updateEditDayPreview();
    });
    $("edit-avail-cash").addEventListener("input", updateEditDayPreview);
    $("edit-repo-cash").addEventListener("input", updateEditDayPreview);
    $("btn-save-day").addEventListener("click", handleSaveDay);
    $("btn-save-tr").addEventListener("click", handleSaveTransfer);

    $("snapshot-date-select").addEventListener("change", (e) => {
      state.selectedDate = e.target.value;
      if (state.selectedDate !== state.data.meta.latestDate) {
        state.liveMode = false;
      } else if (state.liveQuotes) {
        state.liveMode = true;
        startLivePolling();
      }
      refreshSnapshotViews();
    });

    $("back-latest-btn").addEventListener("click", () => {
      state.selectedDate = state.data.meta.latestDate;
      $("snapshot-date-select").value = state.selectedDate;
      if (state.liveQuotes) {
        state.liveMode = true;
        startLivePolling();
      }
      refreshSnapshotViews();
    });

    $("color-scheme-btn").addEventListener("click", () => applyColorScheme(!state.greenUp));
    $("logout-btn").addEventListener("click", lockDashboard);

    // 饼图维度切换（按标的 / 按板块）
    document.querySelectorAll("#pie-mode-switch .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.pieMode = btn.dataset.mode;
        document.querySelectorAll("#pie-mode-switch .seg-btn").forEach((b) =>
          b.classList.toggle("active", b === btn)
        );
        if (state.data) renderAllocationChart(getSnapshotContext());
      });
    });

    // 底部 4 个明细标签页切换
    document.querySelectorAll("#tabs-nav .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    // 窗口缩放时重绘全部图表
    window.addEventListener("resize", () => {
      Object.values(state.charts).forEach((ch) => ch && ch.resize());
    });

    // 绑定隐藏管理员访问审计入口与交互
    bindHiddenAdminTriggers();

    $("enc-updated-hint").textContent = "Supabase 云端数据库就绪";

    // 若本机持有未过期的 7 天签名令牌，直接免密同步云库进入看板
    await tryAutoLoginWithToken();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
