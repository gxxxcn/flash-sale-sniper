// ==UserScript==
// @name         Flash-Sale Sniper (generic skeleton)
// @namespace    local.flash-sale.sniper
// @version      1.0
// @description  Generic flash-sale sniper: hooks page traffic, preflights order ids, retries add-to-cart, auto-checkouts to the invoice page. Fill in every SITE block before use.
// @match        https://SHOP.EXAMPLE.COM/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';
  if (window.__sniperInstalled) return;
  window.__sniperInstalled = true;

  /* ------------------------------------------------------------------ *
   *  SITE: fill in everything in this block for the target site.
   *  Find each value by walking the checkout flow once with DevTools
   *  Network open. See the flash-sale-sniper skill for the workflow.
   * ------------------------------------------------------------------ */
  const SITE = {
    apiBase: 'https://api.shop.example.com', // SITE: order API origin
    mePath: '/me',                          // SITE: identity endpoint, returns customer/user id
    productPath: (pid) => '/products/' + pid, // SITE: template/detail endpoint
    pricePath: '/price',                    // SITE: price/stock/activity endpoint
    cartPath: '/cart/add',                  // SITE: add-to-cart / create-order endpoint
    checkoutPath: '/cart/checkout',         // SITE: checkout endpoint
    loginUrl: 'https://shop.example.com/login', // SITE: login page or login API
    // SITE: how to read the ids out of each response
    readCustomerId: (d) => (d && d.customer && d.customer.id) || (d && d.user && d.user.id) || null,
    readProductId: (d) => (d && d.product && d.product.id) || null,
    readCartId: (d) => (d && d.cart && d.cart.id) || (d && d.order && d.order.id) || null,
    // SITE: exact request body of a real manual order, copied from DevTools
    orderBody: (s, c) => ({
      product_id: s.productId,
      quantity: 1,
      // SITE: add configoptions / customfields / activity_id / coupon ids here
    }),
    // SITE: exact request body of a real manual checkout
    checkoutBody: (s, cartId) => ({
      cart_id: cartId,
      customer_id: s.customerId,
    }),
    // SITE: invoice URL to jump to after a successful checkout
    invoiceUrl: (inv) => '/invoice/' + inv,
    readInvoice: (d) => (d && d.order && d.order.invoice_id) || null,
  };

  const LS_CFG = 'sniper_cfg_v1';
  const LS_CTX = 'sniper_ctx_v1';
  const LS_PENDING = 'sniper_pending_cart';

  const DEF = {
    concurrency: 1,
    interval: 2500,     // ms between rounds; raise it if the site rate-limits
    autoPay: false,     // SITE SAFETY: never auto-pay. Jump to the invoice page only.
    autoRelogin: true,
    email: '',
    password: '',
  };

  const loadCfg = () => {
    try { return Object.assign({}, DEF, JSON.parse(localStorage.getItem(LS_CFG) || '{}')); }
    catch { return { ...DEF }; }
  };
  let cfg = loadCfg();
  const saveCfg = () => { try { localStorage.setItem(LS_CFG, JSON.stringify(cfg)); } catch {} };

  // Context: product ids come from the URL. SITE: adapt the param names.
  function readCtx() {
    const q = new URLSearchParams(location.search);
    const ctx = { pid: q.get('pid') || null, activity_id: q.get('activity_id') || null };
    if (ctx.pid) {
      try { sessionStorage.setItem(LS_CTX, JSON.stringify(ctx)); } catch {}
    } else {
      try {
        const old = JSON.parse(sessionStorage.getItem(LS_CTX) || 'null');
        if (old) return old;
      } catch {}
    }
    return ctx;
  }
  const ctx = readCtx();

  const state = {
    running: false, ready: false, stop: false,
    customerId: null, productId: null, configMap: {},
    attempts: 0, fails: 0, wins: 0, http429: 0,
    slowUntil: 0, paceMul: 1, lastBlockTs: 0,
    cartId: null, inFlight: 0, startedAt: 0,
    log: [], lastMsg: '',
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function log(msg, kind) {
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    state.log.unshift({ t, msg: String(msg), kind: kind || 'info' });
    if (state.log.length > 60) state.log.length = 60;
    state.lastMsg = String(msg);
    renderLog();
    console.log('[sniper]', msg);
  }

  /* ------------------------------------------------------------------ *
   *  Page hooks: reuse the page's own API traffic (0 extra requests),
   *  and inherit its session cookies and Cloudflare clearance.
   * ------------------------------------------------------------------ */
  const pageCache = { res: {}, req: {} };
  function keyOf(url) {
    try { return new URL(url, location.href).pathname; } catch { return String(url); }
  }
  function noteRes(url, text) {
    if (!text) return;
    const s = String(text).trim();
    if (s[0] !== '{') return;
    try { pageCache.res[keyOf(url)] = JSON.parse(s); } catch {}
  }
  function installPageHooks() {
    if (window.__sniperHooked) return;
    window.__sniperHooked = true;
    try {
      const origFetch = window.fetch;
      window.fetch = function (input, init) {
        let url = '';
        try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch {}
        const p = origFetch.apply(this, arguments);
        try {
          p.then((r) => {
            try { r.clone().text().then((t) => noteRes(url, t)).catch(() => {}); } catch {}
          }, () => {});
        } catch {}
        return p;
      };
    } catch (e) { console.warn('[sniper] fetch hook failed', e); }
    try {
      const XO = XMLHttpRequest.prototype.open;
      const XS = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (m, u) { this.__sniperUrl = u; return XO.apply(this, arguments); };
      XMLHttpRequest.prototype.send = function (body) {
        this.addEventListener('load', () => {
          try { noteRes(this.__sniperUrl || '', String(this.responseText || '')); } catch {}
        });
        return XS.apply(this, arguments);
      };
    } catch (e) { console.warn('[sniper] xhr hook failed', e); }
  }
  try { installPageHooks(); } catch (e) { console.warn('[sniper] hook install failed', e); }

  /* ------------------------------------------------------------------ *
   *  API
   * ------------------------------------------------------------------ */
  async function api(path, opt) {
    opt = opt || {};
    const timeout = opt.timeout || 45000;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort('timeout'), timeout);
    const t0 = performance.now();
    try {
      const r = await fetch(SITE.apiBase + path, {
        method: opt.method || 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: opt.body === undefined ? undefined : JSON.stringify(opt.body),
        signal: ctl.signal,
      });
      const text = await r.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 400) }; }
      return { status: r.status, data, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      return { status: 0, data: { code: 'net_error', message: String((e && e.message) || e) }, ms: Math.round(performance.now() - t0) };
    } finally {
      clearTimeout(timer);
    }
  }

  /* ------------------------------------------------------------------ *
   *  Preflight: resolve every id the order needs before the sale starts.
   *  SITE: wire each step to the real endpoints found in the workflow.
   * ------------------------------------------------------------------ */
  async function preflight() {
    if (state.ready) return true;
    if (!ctx.pid) { log('URL 缺少 pid，请从商品链接进入', 'err'); return false; }

    // 1) customer id: page cache first, then the identity endpoint
    if (!state.customerId) {
      for (const k of Object.keys(pageCache.res)) {
        const id = SITE.readCustomerId(pageCache.res[k]);
        if (id) { state.customerId = id; break; }
      }
    }
    if (!state.customerId) {
      const me = await api(SITE.mePath, { timeout: 15000 });
      if (me.status === 401) { state.authFail = true; log('登录态失效（401），请先登录', 'err'); return false; }
      state.customerId = SITE.readCustomerId(me.data);
    }

    // 2) product id: page cache first, then the template endpoint
    if (!state.productId) {
      for (const k of Object.keys(pageCache.res)) {
        const id = SITE.readProductId(pageCache.res[k]);
        if (id) { state.productId = id; break; }
      }
    }
    if (!state.productId) {
      const tm = await api(SITE.productPath(ctx.pid), { method: 'POST', body: {}, timeout: 20000 });
      state.productId = SITE.readProductId(tm.data);
      // SITE: extract config options and custom fields from tm.data here
      // into state.cfOptions / state.configMap (see raksmart-v2.6.md)
    }

    if (!state.productId || !state.customerId) {
      log('预检未通过：product_id 或 customer_id 缺失', 'err');
      return false;
    }
    state.ready = true;
    log('就绪：customer_id + product_id 齐了，可以直接抢', 'ok');
    return true;
  }

  /* ------------------------------------------------------------------ *
   *  Error classification. SITE: extend the patterns with the target
   *  site's real error strings (sold out, not started, bad config...).
   * ------------------------------------------------------------------ */
  function classify(r) {
    const d = r.data || {};
    const msg = d.message || d.code || ('HTTP ' + r.status);
    const raw = String((d && (d.raw || d.message)) || '');
    if (r.status === 200 && SITE.readCartId(d)) return { kind: 'win' };
    if (r.status === 401) return { kind: 'auth', msg };
    if (r.status === 429 || /1015/.test(raw)) return { kind: 'ratelimit', msg: '限速 429/1015' };
    if (/1020/.test(raw) || /Access denied/i.test(raw)) return { kind: 'waf', msg: 'WAF 拉黑 1020' };
    if (/<html|Just a moment|cf-browser-verification|__cf_chl/i.test(raw)) return { kind: 'challenge', msg: 'Cloudflare 验证页' };
    if (/库存不足|out of stock|sold out/i.test(msg)) return { kind: 'soldout', msg };
    if (/missing required/i.test(msg)) return { kind: 'missing', msg };
    if (r.status === 0) return { kind: 'network', msg };
    return { kind: 'other', msg };
  }

  function onRateLimited() {
    state.http429 = (state.http429 || 0) + 1;
    state.slowUntil = Date.now() + Math.min(600000, 60000 * Math.pow(2, Math.min(state.http429 - 1, 3)));
    state.paceMul = Math.min(8, (state.paceMul || 1) * 2);
    log('被限速，暂停 ' + Math.round((state.slowUntil - Date.now()) / 1000) + 's，之后间隔 x' + state.paceMul, 'warn');
  }

  function currentInterval() {
    let iv = Math.max(0, Number(cfg.interval) || 0) * (state.paceMul || 1);
    const left = (state.slowUntil || 0) - Date.now();
    if (left > 0) iv = Math.max(iv, left);
    return iv;
  }

  /* ------------------------------------------------------------------ *
   *  Single attempt + checkout
   * ------------------------------------------------------------------ */
  async function attempt(signal) {
    if (!state.productId || !state.customerId) {
      log('product_id/customer_id 尚未取到，后台重新预检', 'warn');
      preflight().catch(() => {});
      return { kind: 'notready', msg: 'not ready' };
    }
    state.attempts++;
    state.inFlight++;
    const r = await api(SITE.cartPath, { method: 'POST', body: SITE.orderBody(state, cfg), signal, timeout: 40000 });
    state.inFlight--;
    const c = classify(r);
    if (c.kind === 'win') {
      state.wins++;
      state.cartId = SITE.readCartId(r.data);
      try { localStorage.setItem(LS_PENDING, JSON.stringify({ cartId: state.cartId, ts: Date.now() })); } catch {}
      log('命中！购物车 ' + state.cartId + ' (' + r.ms + 'ms)，已存盘', 'ok');
      return c;
    }
    if (c.kind !== 'win') state.fails++;
    if (c.kind === 'soldout') { log('库存不足，继续 (' + r.ms + 'ms)', 'warn'); }
    else if (c.kind === 'auth') {
      state.authFail = true;
      log('登录失效，停止（面板填账号密码可自动重登）', 'err');
      state.stop = true;
    } else if (c.kind === 'ratelimit') {
      state.lastBlockTs = Date.now();
      onRateLimited();
    } else if (c.kind === 'challenge') {
      state.lastBlockTs = Date.now();
      log('被 Cloudflare 挑战页拦住：暂停 90s，刷新页面重过验证', 'err');
      state.slowUntil = Date.now() + 90000;
      if (!state.challengeReloadAt || Date.now() - state.challengeReloadAt > 600000) {
        state.challengeReloadAt = Date.now();
        setTimeout(() => { try { location.reload(); } catch {} }, 1500);
      }
    } else if (c.kind === 'waf') {
      log('被 Cloudflare WAF 拉黑（1020）：停下，等一段时间或换网络出口', 'err');
      state.stop = true;
    } else if (c.kind === 'missing') {
      log('服务端报缺字段，重新预检', 'warn');
      preflight().catch(() => {});
    } else if (c.kind === 'network') {
      log('网络错误：' + c.msg, 'err');
    } else {
      log('失败：' + c.msg + ' (HTTP ' + r.status + ' / ' + r.ms + 'ms)', 'err');
    }
    return c;
  }

  function savePendingCart(cartId) {
    try { localStorage.setItem(LS_PENDING, JSON.stringify({ cartId, ts: Date.now() })); } catch {}
  }
  function loadPendingCart() {
    try {
      const p = JSON.parse(localStorage.getItem(LS_PENDING) || 'null');
      if (p && p.cartId && Date.now() - p.ts < 6 * 3600e3) return p;
    } catch {}
    return null;
  }
  function clearPendingCart() { try { localStorage.removeItem(LS_PENDING); } catch {} }

  async function checkout(cartId) {
    if (!cartId) { log('没有购物车 ID，无法结算', 'err'); return false; }
    state.cartId = cartId;
    savePendingCart(cartId);
    log('开始结算 ' + cartId + '（已存盘，失败会自动重试）', 'ok');
    for (let i = 1; i <= 40; i++) {
      const r = await api(SITE.checkoutPath, { method: 'POST', body: SITE.checkoutBody(state, cartId), timeout: 60000 });
      if (r.status === 200 || r.status === 202) {
        const inv = SITE.readInvoice(r.data);
        clearPendingCart();
        log('结算成功！' + (inv ? ('账单 ' + inv) : ''), 'ok');
        // SAFETY: jump to the invoice page only. Paying is the user's action.
        if (inv) setTimeout(() => { location.href = SITE.invoiceUrl(inv); }, 1200);
        return true;
      }
      const msg = (r.data && (r.data.message || r.data.code)) || r.status;
      if (/购物车为空|not.*found|does not exist/i.test(String(msg))) {
        log('购物车已失效，库存已被释放', 'err');
        clearPendingCart();
        state.cartId = null;
        return false;
      }
      const wait = Math.min(30000, Math.round(3000 * Math.pow(1.3, i)));
      log('结算失败：' + msg + '，' + Math.round(wait / 1000) + 's 后重试 ' + i + '/40', 'err');
      await sleep(wait);
    }
    log('40 次还没成功；购物车仍存着，刷新页面会自动续上', 'err');
    return false;
  }

  /* ------------------------------------------------------------------ *
   *  Main loop
   * ------------------------------------------------------------------ */
  let ctrls = [];
  async function start() {
    if (state.running) return;
    if (!state.ready) preflight().catch(() => {});
    state.running = true;
    state.stop = false;
    state.startedAt = Date.now();
    state.http429 = 0;
    state.paceMul = 1;
    state.slowUntil = 0;
    log('开始抢购：并发 ' + cfg.concurrency + '，间隔 ' + cfg.interval + 'ms', 'ok');

    ctrls = [];
    let won = false;
    let wonCart = null;
    const worker = async () => {
      while (!state.stop) {
        const cold = (state.slowUntil || 0) - Date.now();
        if (cold > 0) {
          await sleep(Math.min(cold, 5000));
          if (state.stop) break;
          continue;
        }
        const c = new AbortController();
        ctrls.push(c);
        const r = await attempt(c.signal);
        if (r && r.kind === 'win' && !won) {
          won = true;
          wonCart = state.cartId;
          state.stop = true;
          ctrls.forEach((x) => { try { x.abort(); } catch {} });
          break;
        }
        if (state.stop) break;
        if ((state.paceMul || 1) > 1 && Date.now() - (state.lastBlockTs || 0) > 600000) {
          state.paceMul = Math.max(1, (state.paceMul || 1) / 2);
        }
        const wait = currentInterval();
        await sleep(wait + Math.random() * Math.max(200, wait * 0.3));
      }
    };
    const n = Math.max(1, Math.min(16, Number(cfg.concurrency) || 1));
    await Promise.all(Array.from({ length: n }, worker));
    state.running = false;
    if (won && wonCart) {
      log('命中购物车 ' + wonCart + '，立即结算', 'ok');
      try { await checkout(wonCart); } catch (e) { log('结算外层异常：' + e, 'err'); }
    }
  }
  function stop() {
    state.stop = true;
    ctrls.forEach((c) => { try { c.abort(); } catch {} });
    state.running = false;
    log('已停止', 'warn');
  }

  /* ------------------------------------------------------------------ *
   *  Minimal HUD (Shadow DOM) + console API
   * ------------------------------------------------------------------ */
  const el = {};
  function h(tag, cls, txt) {
    const d = document.createElement(tag);
    if (cls) d.className = cls;
    if (txt != null) d.textContent = txt;
    return d;
  }
  function renderLog() {
    if (!el.lg) return;
    el.lg.innerHTML = '';
    state.log.slice(0, 40).forEach((l) => {
      el.lg.appendChild(h('div', l.kind, '[' + l.t + '] ' + l.msg));
    });
  }
  function buildHud() {
    const css = document.createElement('style');
    css.textContent = '#sniper{position:fixed;right:14px;top:14px;z-index:2147483600;width:300px;background:#0f1115f2;color:#e6e6e6;font:12px/1.55 sans-serif;border:1px solid #2a2f3a;border-radius:10px;overflow:hidden}'
      + '#sniper .hd{padding:8px 10px;background:#171b22;cursor:move;display:flex;justify-content:space-between}'
      + '#sniper .bd{padding:9px 10px}'
      + '#sniper button{background:#2a6cf0;border:0;color:#fff;border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;margin-right:6px}'
      + '#sniper button.gray{background:#333a47}'
      + '#sniper .log{height:104px;overflow:auto;background:#0b0e13;border:1px solid #222833;border-radius:6px;padding:5px 6px;font-family:monospace;font-size:11px;margin-top:8px}'
      + '#sniper .ok{color:#4ade80}#sniper .err{color:#f87171}#sniper .warn{color:#fbbf24}#sniper .info{color:#93a4bd}';
    let host = document.getElementById('sniperHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'sniperHost';
      host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
      document.documentElement.appendChild(host);
    }
    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    shadow.textContent = '';
    shadow.appendChild(css);
    const root = h('div'); root.id = 'sniper';
    const hd = h('div', 'hd');
    hd.append(h('b', null, '抢购 Sniper'), h('span', null, 'v1.0'));
    const bd = h('div', 'bd');
    const bStart = h('button', null, '开始抢购');
    const bStop = h('button', 'gray', '停止');
    const bPay = h('button', 'gray', '结算');
    bStart.addEventListener('click', () => start());
    bStop.addEventListener('click', stop);
    bPay.addEventListener('click', () => { if (state.cartId) checkout(state.cartId); else log('还没有命中购物车', 'warn'); });
    const lg = h('div', 'log');
    bd.append(bStart, bStop, bPay, lg);
    root.append(hd, bd);
    shadow.appendChild(root);
    Object.assign(el, { lg });
    setInterval(() => {
      if (!host.isConnected) document.documentElement.appendChild(host);
    }, 1500);
  }

  window.__sniper = {
    get state() { return state; },
    get cfg() { return cfg; },
    set cfg(v) { cfg = Object.assign(cfg, v); saveCfg(); },
    ctx, preflight, start, stop, checkout, attempt, api, classify,
  };

  function boot() {
    try {
      buildHud();
      console.log('[sniper] injected', location.href);
      if (!ctx.pid) log('当前 URL 没有 pid，请在商品页使用', 'warn');
      const pend = loadPendingCart();
      if (pend && pend.cartId) {
        state.cartId = pend.cartId;
        log('发现上次未结算的购物车：' + pend.cartId + '，3 秒后自动续结算', 'warn');
        setTimeout(() => { checkout(pend.cartId).catch(() => {}); }, 3000);
      }
      setInterval(() => {
        if (state.running) return;
        const p2 = loadPendingCart();
        if (p2 && p2.cartId) checkout(p2.cartId).catch(() => {});
      }, 120000);
      preflight().catch((e) => log('预检异常：' + e, 'err'));
    } catch (e) {
      console.error('[sniper] init failed', e);
    }
  }

  function scheduleBoot() {
    const run = () => setTimeout(boot, 600);
    if (document.readyState === 'complete') run();
    else window.addEventListener('load', run, { once: true });
    setTimeout(() => { if (!el.lg) run(); }, 6000);
  }
  scheduleBoot();
})();
