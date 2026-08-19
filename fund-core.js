(function attachFundCore(global) {
  'use strict';

  function mergeBatchResult(funds, response, updatedAt = new Date().toISOString()) {
    if (!response?.success || !Array.isArray(response.data)) return funds;
    const byCode = Object.fromEntries(response.data.map(item => [item.FCODE, item]));

    return funds.map(fund => {
      const item = byCode[fund.code];
      if (!item) return { ...fund, ok: false };

      const hasEstimate = item.GSZ !== null && item.GSZ !== undefined;
      const nav = item.NAV !== null && item.NAV !== undefined
        ? String(item.NAV)
        : fund.dwjz || '';
      const officialDate = estimateDateKey(item.PDATE);
      const hasOfficialToday = Boolean(nav) && officialDate === dayKey(new Date(updatedAt));
      const keepTodayEstimate = !hasEstimate && !hasOfficialToday &&
        isTodayEstimate(fund, new Date(updatedAt));
      const source = hasOfficialToday
        ? 'official'
        : hasEstimate ? 'intraday' : keepTodayEstimate ? fund._source : 'nav';

      return {
        ...fund,
        ok: true,
        name: fund.name || item.SHORTNAME || '',
        fundcode: fund.code,
        gsz: hasOfficialToday ? nav : hasEstimate ? String(item.GSZ) : keepTodayEstimate ? fund.gsz : nav,
        gszzl: hasOfficialToday
          ? String(item.NAVCHGRT ?? '')
          : hasEstimate ? String(item.GSZZL ?? '') : keepTodayEstimate ? fund.gszzl : '',
        gztime: hasOfficialToday
          ? item.PDATE || ''
          : hasEstimate ? item.GZTIME || '' : keepTodayEstimate ? fund.gztime || '' : '',
        dwjz: nav,
        jzrq: item.PDATE || '',
        _needsSina: !hasEstimate && !hasOfficialToday,
        _officialChange: hasEstimate ? '' : String(item.NAVCHGRT ?? ''),
        _cachedSource: keepTodayEstimate ? fund._cachedSource : undefined,
        _source: source,
        _estimateDate: hasOfficialToday
          ? officialDate
          : hasEstimate ? estimateDateKey(item.GZTIME) || dayKey(new Date(updatedAt))
          : keepTodayEstimate ? fund._estimateDate || '' : '',
        _updatedAt: keepTodayEstimate ? fund._updatedAt : updatedAt
      };
    });
  }

  function mergeEstimateIntoFunds(funds, estimate, updatedAt = new Date().toISOString()) {
    if (!estimate?.code || !estimate?.gsz) return { funds, merged: false };
    if (!funds.some(fund => fund.code === estimate.code)) return { funds, merged: false };

    return {
      merged: true,
      funds: funds.map(fund => fund.code === estimate.code ? {
        ...fund,
        ok: true,
        gsz: String(estimate.gsz),
        gszzl: String(estimate.gszzl ?? ''),
        gztime: estimate.gztime || '',
        dwjz: estimate.dwjz == null ? fund.dwjz : String(estimate.dwjz),
        jzrq: estimate.jzrq || fund.jzrq || '',
        _needsSina: false,
        _cachedSource: undefined,
        _source: 'sina',
        _estimateDate: estimateDateKey(estimate.estimateDate || estimate.gztime),
        _updatedAt: updatedAt
      } : fund)
    };
  }

  function normalizeSinaEstimate(code, payload) {
    if (payload?.gsz) {
      return {
        code,
        gsz: String(payload.gsz),
        gszzl: String(payload.gszzl ?? ''),
        gztime: payload.gztime || '',
        dwjz: payload.dwjz == null ? '' : String(payload.dwjz),
        jzrq: payload.jzrq || '',
        estimateDate: payload.estimateDate || ''
      };
    }

    if (payload?.result?.status?.code !== 0) return null;
    const data = payload.result.data;
    const latest = Array.isArray(data?.networth) ? data.networth.at(-1) : null;
    if (!latest?.pre_nav) return null;
    const growthRate = Number.parseFloat(latest.growthrate);
    return {
      code,
      gsz: String(latest.pre_nav),
      gszzl: Number.isFinite(growthRate) ? (growthRate * 100).toFixed(2) : '',
      gztime: latest.min_time || '',
      dwjz: data.worth == null ? '' : String(data.worth),
      jzrq: data.worth_date || '',
      estimateDate: latest.pre_date || ''
    };
  }

  function exchangeMarket(code) {
    const normalized = String(code || '').trim();
    if (/^(51|52|56|58)\d{4}$/.test(normalized)) return 'sh';
    if (/^159\d{3}$/.test(normalized)) return 'sz';
    return '';
  }

  function parseTencentQuotes(payload) {
    if (typeof payload !== 'string') return [];
    const quotes = [];
    const pattern = /v_(?:sh|sz)(\d{6})="([^"]*)"/g;
    let match;

    while ((match = pattern.exec(payload)) !== null) {
      const fields = match[2].split('~');
      const code = fields[2] || match[1];
      const price = Number.parseFloat(fields[3]);
      const previousClose = Number.parseFloat(fields[4]);
      const changeRate = Number.parseFloat(fields[32]);
      const stamp = fields[30] || '';
      if (!Number.isFinite(price) || price <= 0 || !/^\d{14}$/.test(stamp)) continue;

      quotes.push({
        code,
        price: String(fields[3]),
        previousClose: Number.isFinite(previousClose) ? String(fields[4]) : '',
        changeRate: Number.isFinite(changeRate) ? String(fields[32]) : '',
        quoteTime: `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)} ` +
          `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}`,
        estimateDate: `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`,
        source: 'tencent'
      });
    }

    return quotes;
  }

  function normalizeEastmoneyExchangeQuotes(payload, updatedAt = new Date().toISOString()) {
    const items = Array.isArray(payload?.data?.diff) ? payload.data.diff : [];
    const estimateDate = dayKey(new Date(updatedAt));
    return items.flatMap(item => {
      const price = Number.parseFloat(item?.f2);
      if (!/^\d{6}$/.test(String(item?.f12 || '')) || !Number.isFinite(price) || price <= 0) return [];
      return [{
        code: String(item.f12),
        price: String(item.f2),
        previousClose: Number.isFinite(Number.parseFloat(item.f18)) ? String(item.f18) : '',
        changeRate: Number.isFinite(Number.parseFloat(item.f3)) ? String(item.f3) : '',
        quoteTime: updatedAt,
        estimateDate,
        source: 'eastmoney-quote'
      }];
    });
  }

  function mergeExchangeQuotes(funds, quotes, updatedAt = new Date().toISOString()) {
    const byCode = Object.fromEntries((quotes || []).map(quote => [quote.code, quote]));
    return funds.map(fund => {
      const quote = byCode[fund.code];
      if (!quote?.price) return fund;
      return {
        ...fund,
        ok: true,
        gsz: String(quote.price),
        gszzl: String(quote.changeRate ?? ''),
        gztime: quote.quoteTime || '',
        dwjz: quote.previousClose ? String(quote.previousClose) : fund.dwjz || '',
        _needsSina: false,
        _cachedSource: undefined,
        _source: 'exchange',
        _estimateDate: estimateDateKey(quote.estimateDate || quote.quoteTime),
        _updatedAt: updatedAt
      };
    });
  }

  async function fetchWithTimeout(url, options = {}) {
    const {
      timeoutMs = 4000,
      signal: callerSignal,
      as = 'response',
      ...fetchOptions
    } = options;
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(callerSignal?.reason);
    const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);

    if (callerSignal) {
      if (callerSignal.aborted) abortFromCaller();
      else callerSignal.addEventListener('abort', abortFromCaller, { once: true });
    }

    try {
      const response = await fetch(url, { ...fetchOptions, signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      if (as === 'text') return await response.text();
      if (as === 'json') return await response.json();
      return response;
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }
  }

  async function consumeNdjson(response, onItem) {
    if (!response.body) throw new Error('Streaming response body is unavailable');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const emit = line => {
      const trimmed = line.trim();
      if (trimmed) onItem(JSON.parse(trimmed));
    };

    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      lines.forEach(emit);
      if (done) break;
    }

    emit(buffer);
  }

  function dayKey(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function isSameLocalDay(value, now = new Date()) {
    const explicitKey = estimateDateKey(value);
    if (explicitKey) return explicitKey === dayKey(now);
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return false;
    return dayKey(date) === dayKey(now);
  }

  function estimateSource(fund) {
    return fund?._source === 'cache' ? fund._cachedSource : fund?._source;
  }

  function isTodayEstimate(fund, now = new Date()) {
    const source = estimateSource(fund);
    if (!['intraday', 'sina', 'exchange', 'official'].includes(source)) return false;
    return fund?._estimateDate
      ? isSameLocalDay(fund._estimateDate, now)
      : isSameLocalDay(fund?._updatedAt, now);
  }

  function estimateDateKey(value) {
    if (typeof value !== 'string') return '';
    const match = value.trim().match(/^(\d{4})-?(\d{2})-?(\d{2})/);
    return match ? `${match[1]}-${match[2]}-${match[3]}` : '';
  }

  function estimateDayProfit(fund, share, now = new Date()) {
    const units = Number.parseFloat(share);
    if (!Number.isFinite(units) || units <= 0 || !isTodayEstimate(fund, now)) return 0;

    const current = Number.parseFloat(fund?.gsz);
    const rate = Number.parseFloat(fund?.gszzl);
    if (Number.isFinite(current) && Number.isFinite(rate) && rate > -100) {
      const previousNav = current / (1 + rate / 100);
      return (current - previousNav) * units;
    }

    const previousNav = Number.parseFloat(fund?.dwjz);
    return Number.isFinite(current) && Number.isFinite(previousNav)
      ? (current - previousNav) * units
      : 0;
  }

  function trendCacheKey(code, date = new Date()) {
    return `fund_trend:${code}:${dayKey(date)}`;
  }

  global.FundCore = Object.freeze({
    mergeBatchResult,
    mergeEstimateIntoFunds,
    mergeExchangeQuotes,
    normalizeSinaEstimate,
    exchangeMarket,
    parseTencentQuotes,
    normalizeEastmoneyExchangeQuotes,
    fetchWithTimeout,
    consumeNdjson,
    dayKey,
    isTodayEstimate,
    estimateDayProfit,
    trendCacheKey
  });
})(globalThis);
