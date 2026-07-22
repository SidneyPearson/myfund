// Cloudflare Worker — cached, slim Sina fund estimate proxy.

const MAX_CODES = 30;
const CACHE_TTL_SECONDS = 60;
const UPSTREAM_TIMEOUT_MS = 6000;
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

export function normalizeCodes(url) {
  const raw = url.searchParams.get('codes') || url.searchParams.get('code') || '';
  return [...new Set(raw.split(',').map(code => code.trim()).filter(code => /^\d{6}$/.test(code)))]
    .slice(0, MAX_CODES);
}

export function extractEstimate(code, payload) {
  if (payload?.result?.status?.code !== 0) throw new Error('Sina returned an invalid status');
  const data = payload.result.data;
  const latest = Array.isArray(data?.networth) ? data.networth.at(-1) : null;
  if (!latest?.pre_nav) throw new Error('Sina returned no intraday estimate');

  const growthRate = Number.parseFloat(latest.growthrate);
  return {
    code,
    gsz: String(latest.pre_nav),
    gszzl: Number.isFinite(growthRate) ? (growthRate * 100).toFixed(2) : '',
    gztime: latest.min_time || '',
    dwjz: data.worth == null ? '' : String(data.worth),
    jzrq: data.worth_date || ''
  };
}

async function fetchUpstream(code) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  const sinaUrl = `https://stock.finance.sina.com.cn/fundInfo/api/openapi.php/FdFundService.getEstimateNetworthPic?symbol=${code}`;

  try {
    const response = await fetch(sinaUrl, {
      signal: controller.signal,
      headers: { Referer: 'https://finance.sina.com.cn/' }
    });
    if (!response.ok) throw new Error(`Sina HTTP ${response.status}`);
    return extractEstimate(code, await response.json());
  } finally {
    clearTimeout(timer);
  }
}

async function getEstimate(code) {
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.internal/fund/${code}`);
  const cached = await cache.match(cacheKey);
  if (cached) return cached.json();

  const estimate = await fetchUpstream(code);
  const cachedResponse = Response.json(estimate, {
    headers: { 'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}` }
  });
  await cache.put(cacheKey, cachedResponse);
  return estimate;
}

function jsonResponse(body, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`
    }
  });
}

function streamBatch(codes) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let pending = codes.length;
      for (const code of codes) {
        getEstimate(code)
          .catch(error => ({ code, error: error?.name === 'AbortError' ? 'timeout' : 'unavailable' }))
          .then(result => {
            controller.enqueue(encoder.encode(`${JSON.stringify(result)}\n`));
            pending -= 1;
            if (pending === 0) controller.close();
          });
      }
    }
  });

  return new Response(stream, {
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (request.method !== 'GET') return jsonResponse({ error: 'Method not allowed' }, 405);

    const url = new URL(request.url);
    const codes = normalizeCodes(url);
    if (codes.length === 0) return jsonResponse({ error: 'Missing or invalid ?code= / ?codes=' }, 400);

    if (url.searchParams.has('codes')) return streamBatch(codes);

    try {
      return jsonResponse(await getEstimate(codes[0]));
    } catch (error) {
      return jsonResponse({ code: codes[0], error: error?.name === 'AbortError' ? 'timeout' : 'unavailable' }, 502);
    }
  }
};
