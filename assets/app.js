/* ==========================================================================
   内部股票投资组合监控看板 · 核心加密解密引擎与交互逻辑
   ========================================================================== */
(() => {
  "use strict";

  const SESSION_KEY = "portfolio_internal_auth_v1";
  const SCHEME_KEY = "portfolio_color_scheme_v1";
  const REMEMBER_DAYS = 7;

  // 全局运行时状态
  const state = {
    encPayload: null,
    data: null,
    selectedDate: null,
    pieMode: "symbol",       // "symbol" | "sector"
    activeTab: "holdings",   // "holdings" | "ledger" | "transfers" | "symbol"
    ledgerDesc: true,
    selectedSymbol: null,
    greenUp: false,          // 默认红涨绿跌（false）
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

  function saveRememberedPassword(pwd) {
    try {
      const expiresAt = Date.now() + REMEMBER_DAYS * 24 * 3600 * 1000;
      localStorage.setItem(SESSION_KEY, JSON.stringify({ p: pwd, exp: expiresAt }));
    } catch (_) {}
  }

  function loadRememberedPassword() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !obj.p || Date.now() > Number(obj.exp || 0)) {
        localStorage.removeItem(SESSION_KEY);
        return null;
      }
      return obj.p;
    } catch (_) {
      return null;
    }
  }

  function clearRememberedPassword() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch (_) {}
  }

  // ==========================================================================
  // 3. 按当前选择的「快照日期」实时截取切片指标（支持历史任意交易日回放）
  // ==========================================================================
  function getSnapshotContext() {
    const d = state.data;
    const ledger = d.dailyLedger || [];
    const targetDate = state.selectedDate || d.meta.latestDate;
    let idx = ledger.findIndex((r) => r.date === targetDate);
    if (idx < 0) idx = ledger.length - 1;

    const slicedLedger = idx >= 0 ? ledger.slice(0, idx + 1) : [];
    const row = idx >= 0 ? ledger[idx] : null;
    const snapDate = row ? row.date : d.meta.latestDate;
    const holdings = (d.holdingsByDate && d.holdingsByDate[snapDate]) || [];

    const winDays = slicedLedger.filter((r) => r.dayPnl > 0).length;
    const winRate = slicedLedger.length ? winDays / slicedLedger.length : 0;
    const maxNav = slicedLedger.length ? Math.max(...slicedLedger.map((r) => r.nav)) : 1;
    const minNav = slicedLedger.length ? Math.min(...slicedLedger.map((r) => r.nav)) : 1;
    const maxDD = slicedLedger.length ? Math.min(...slicedLedger.map((r) => r.drawdown)) : 0;

    const holdingCost = holdings.reduce((acc, h) => acc + (h.costAmount || 0), 0);
    const holdingPnl = holdings.reduce((acc, h) => acc + (h.pnl || 0), 0);
    const holdingPnlPct = holdingCost > 0 ? holdingPnl / holdingCost : 0;

    // 截至快照日期的累计转入/转出
    const trUpTo = (d.transfers || []).filter((t) => t.date <= snapDate);
    const dep = trUpTo.filter((t) => t.type === "银证转入").reduce((s, t) => s + t.amount, 0);
    const wdr = trUpTo.filter((t) => t.type === "银证转出").reduce((s, t) => s + t.amount, 0);

    const isLatest = snapDate === d.meta.latestDate;

    return {
      isLatest,
      snapDate,
      row,
      slicedLedger,
      holdings,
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
    $("footer-sync-info").textContent = `数据来源：${meta.sourceFile} · 最近加密发布时间：${meta.generatedAt}`;

    // 填充快照日期下拉菜单（最新日期置顶）
    const sel = $("snapshot-date-select");
    const datesDesc = [...(state.data.dailyLedger || [])].reverse();
    sel.innerHTML = datesDesc
      .map((r, i) => `<option value="${r.date}">${r.date}${i === 0 ? " (最新)" : ""}</option>`)
      .join("");
    sel.value = state.selectedDate || meta.latestDate;
  }

  function renderAlerts(ctx) {
    const meta = state.data.meta;
    const container = $("alerts-stack");
    const items = [];

    // 历史回放横幅
    const replayBanner = $("replay-banner");
    if (!ctx.isLatest) {
      replayBanner.classList.remove("hidden");
      $("replay-banner-text").textContent = `当前正在回看历史快照：${ctx.snapDate}（周${ctx.row ? ctx.row.weekday : ""}），核心 KPI、持仓明细与权重图已同步切换至当日状态。`;
    } else {
      replayBanner.classList.add("hidden");
    }

    // 动态风控预警（基于当前所选快照日期实时计算）
    if (ctx.row && ctx.row.drawdown <= meta.drawdownThreshold) {
      items.push({
        level: "danger",
        title: "净值回撤触发风控预警",
        detail: `${ctx.snapDate} 动态回撤 ${fmtPct(ctx.row.drawdown)}，已突破 ${fmtPct(meta.drawdownThreshold, 1)} 警戒线`,
      });
    }
    for (const h of ctx.holdings) {
      if (h.weight > meta.singlePositionLimit) {
        items.push({
          level: "warning",
          title: `单股集中度预警：${h.name} (${h.code})`,
          detail: `占总资产 ${fmtPct(h.weight, 1)}，超过 ${fmtPct(meta.singlePositionLimit, 1)} 上限`,
        });
      }
    }

    // 数据巡检提示（如同名异码提示）
    if (ctx.isLatest && state.data.dataWarnings && state.data.dataWarnings.length) {
      for (const w of state.data.dataWarnings) {
        items.push({ level: "info", title: "数据巡检提醒", detail: w });
      }
    }

    if (!items.length) {
      container.classList.add("hidden");
      container.innerHTML = "";
      return;
    }

    container.classList.remove("hidden");
    container.innerHTML = items
      .map(
        (a) => `
      <div class="alert-bar ${a.level}">
        <div class="alert-text"><strong>${escapeHtml(a.title)}</strong>${escapeHtml(a.detail)}</div>
      </div>`
      )
      .join("");
  }

  function renderKpis(ctx) {
    const meta = state.data.meta;
    const r = ctx.row || {
      totalAssets: 0, marketValue: 0, cashTotal: 0, availCash: 0, repoCash: 0,
      cashSource: "manual", positionRatio: 0, cumNetInput: 0, dayPnl: 0,
      dayReturn: 0, cumPnl: 0, cumReturn: 0, nav: 1, drawdown: 0,
    };

    $("kpi-section-title").textContent = ctx.isLatest
      ? `核心资产与绩效指标概览（截至 ${ctx.snapDate}）`
      : `历史快照指标回放（${ctx.snapDate}）`;

    const ddTriggered = r.drawdown <= meta.drawdownThreshold;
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
        subRight: ddTriggered
          ? `<span class="status-tag warn">⚠ 触发预警</span>`
          : `<span class="status-tag ok">✓ 风险可控</span>`,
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
    const ledger = state.data.dailyLedger || [];
    const dates = ledger.map((r) => r.date.slice(5)); // MM-DD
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
          axisLabel: { color: "#64748b", fontSize: 11 },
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
          axisLabel: { color: "#64748b", fontSize: 11 },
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
          axisLabel: { color: "#64748b", fontSize: 11 },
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
    const sumPnl = list.reduce((s, h) => s + Number(h.pnl || 0), 0);
    const sumPnlPct = sumCost > 0 ? sumPnl / sumCost : 0;
    const sumWeight = list.reduce((s, h) => s + Number(h.weight || 0), 0);

    const rowsHtml = list
      .map((h) => {
        const over = h.weight > limit;
        const barW = Math.min(100, Math.round(h.weight * 100));
        return `
        <tr class="clickable" data-symbol="${escapeHtml(h.name)}" title="点击查看该标的逐日持仓与价格走势">
          <td class="center"><span class="code-chip">${escapeHtml(h.code)}</span></td>
          <td class="left"><strong>${escapeHtml(h.name)}</strong></td>
          <td class="center"><span class="sector-chip">${escapeHtml(h.sector)}</span></td>
          <td class="num">${fmtInt(h.shares)}</td>
          <td class="num">${fmtPrice(h.costPrice)}</td>
          <td class="num"><strong>${fmtPrice(h.closePrice)}</strong></td>
          <td class="num">${fmtMoney(h.costAmount)}</td>
          <td class="num"><strong>${fmtMoney(h.marketValue)}</strong></td>
          <td class="num"><span class="pnl-badge ${pillClass(h.pnl)}">${fmtMoney(h.pnl, true)}</span></td>
          <td class="num ${pnlClass(h.pnlPct)}"><strong>${fmtPct(h.pnlPct, 2, true)}</strong></td>
          <td class="num">
            <div class="weight-cell">
              <div class="weight-bar"><div class="weight-bar-fill ${over ? "over" : ""}" style="width:${barW}%"></div></div>
              <span style="${over ? "color:#b45309;font-weight:700;" : ""}">${fmtPct(h.weight, 1)}${over ? " ⚠" : ""}</span>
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
            <th>持股数量</th>
            <th>持仓成本价</th>
            <th>收盘价</th>
            <th>持仓成本</th>
            <th>当日市值</th>
            <th>浮动盈亏</th>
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
        const ddWarn = r.drawdown <= ddLimit;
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
          <td class="num" style="${ddWarn ? "color:#b45309;background:#fffbeb;font-weight:700;" : r.drawdown < 0 ? "color:var(--color-down);" : ""}">${fmtPct(r.drawdown, 2)}</td>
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
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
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
          axisLabel: { color: "#64748b", fontSize: 11 },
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
    const header = ["日期", "代码", "标的名称", "所属板块", "持股数量", "成本价", "收盘价", "持仓成本", "当日市值", "浮动盈亏", "盈亏比例", "占总资产"];
    const body = ctx.holdings.map((h) => [
      h.date, h.code, h.name, h.sector, h.shares, h.costPrice, h.closePrice,
      h.costAmount, h.marketValue, h.pnl, (h.pnlPct * 100).toFixed(2) + "%", (h.weight * 100).toFixed(2) + "%",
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
    renderAllocationChart(ctx);
    renderHoldingsTable(ctx);
    renderTabTools(ctx);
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
  }

  function lockDashboard() {
    clearRememberedPassword();
    state.data = null;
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
  async function handleUnlock(password, remember, silentFail = false) {
    const errEl = $("login-error");
    const btn = $("login-submit-btn");
    const spinner = $("login-spinner");
    const btnText = $("login-btn-text");
    const card = $("login-card");

    errEl.classList.add("hidden");
    btn.disabled = true;
    spinner.classList.remove("hidden");
    btnText.textContent = "正在安全解密...";

    try {
      if (!state.encPayload) {
        state.encPayload = await loadEncryptedBundle();
      }
      const decrypted = await decryptPortfolio(state.encPayload, password);
      if (remember) {
        saveRememberedPassword(password);
      } else {
        clearRememberedPassword();
      }
      mountDashboard(decrypted);
    } catch (err) {
      if (!silentFail) {
        errEl.textContent = err.message || "验证失败，请重试。";
        errEl.classList.remove("hidden");
        card.classList.remove("shake");
        void card.offsetWidth;
        card.classList.add("shake");
        $("password-input").select();
      } else {
        clearRememberedPassword();
      }
    } finally {
      btn.disabled = false;
      spinner.classList.add("hidden");
      btnText.textContent = "验证并解密查看";
    }
  }

  async function init() {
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
      handleUnlock(pwd, remember, false);
    });

    // 绑定看板头部与交互控件
    $("snapshot-date-select").addEventListener("change", (e) => {
      state.selectedDate = e.target.value;
      refreshSnapshotViews();
    });

    $("back-latest-btn").addEventListener("click", () => {
      state.selectedDate = state.data.meta.latestDate;
      $("snapshot-date-select").value = state.selectedDate;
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

    // 预加载密文元信息（仅更新时间，无任何敏感明文）
    try {
      state.encPayload = await loadEncryptedBundle();
      $("enc-updated-hint").textContent = state.encPayload.updatedAt
        ? `更新于 ${state.encPayload.updatedAt.slice(0, 16)}`
        : "加密数据就绪";

      // 若 7 天免密有效则自动尝试本地解密进入
      const savedPwd = loadRememberedPassword();
      if (savedPwd) {
        await handleUnlock(savedPwd, true, true);
      }
    } catch (err) {
      $("enc-updated-hint").textContent = "数据加载异常";
      $("login-error").textContent = err.message;
      $("login-error").classList.remove("hidden");
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
