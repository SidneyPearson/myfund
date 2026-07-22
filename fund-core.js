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

      return {
        ...fund,
        ok: true,
        name: fund.name || item.SHORTNAME || '',
        fundcode: fund.code,
        gsz: hasEstimate ? String(item.GSZ) : nav,
        gszzl: hasEstimate ? String(item.GSZZL ?? '') : String(item.NAVCHGRT ?? ''),
        gztime: item.GZTIME || '',
        dwjz: nav,
        jzrq: item.PDATE || '',
        _needsSina: !hasEstimate,
        _source: hasEstimate ? 'intraday' : 'nav',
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

  function trendCacheKey(code, date = new Date()) {
    return `fund_trend:${code}:${dayKey(date)}`;
  }

  global.FundCore = Object.freeze({
    mergeBatchResult,
    fetchWithTimeout,
    consumeNdjson,
    dayKey,
    trendCacheKey
  });
})(globalThis);
