let myFunds = [];
let chartInstance = null;
let currentChartData = []; // 暂存当前基金的完整历史数据
let currentFundConfig = null; // 当前正在查看的基金配置
let draggedItemIndex = null; // 拖拽索引
let refreshController = null;
let refreshGeneration = 0;

const QUOTE_CACHE_KEY = 'fund_quote_cache_v1';
const SINA_ESTIMATE_API = 'https://stock.finance.sina.com.cn/fundInfo/api/openapi.php/FdFundService.getEstimateNetworthPic';
const TENCENT_QUOTE_API = 'https://qt.gtimg.cn/q=';
const EASTMONEY_QUOTE_API = 'https://push2.eastmoney.com/api/qt/ulist.np/get';
const BATCH_FIELDS = 'FCODE,SHORTNAME,GSZZL,GZTIME,GSZ,NAV,PDATE,NAVCHGRT';

// 注册插件
if (window.Chart && window.ChartZoom) Chart.register(ChartZoom);

document.addEventListener('DOMContentLoaded', () => {
    initApp();
});

// ================== 初始化与数据 ==================

async function initApp() {
    setupEvents(); // 绑定静态按钮事件
    const store = await chrome.storage.local.get(['funds', QUOTE_CACHE_KEY]);
    myFunds = hydrateQuoteCache(store.funds || [], store[QUOTE_CACHE_KEY] || {});
    document.getElementById('loading').style.display = 'none';

    if (myFunds.length === 0) {
        document.getElementById('active_section').innerHTML = '<div style="text-align:center;color:#999;margin-top:50px">点击右上角 ➕ 添加第一支基金</div>';
        return;
    }

    renderList();
    calcTotal();
    refreshFunds();
}

function hydrateQuoteCache(funds, cache) {
    return funds.map(fund => {
        const quote = cache[fund.code];
        if (!quote) return fund;
        return {
            ...fund,
            ...quote,
            name: fund.name || quote.name || '',
            _cachedSource: quote._source,
            _source: 'cache'
        };
    });
}

function setUpdateStatus(text, tone = '') {
    const el = document.getElementById('update_status');
    el.textContent = text;
    el.dataset.tone = tone;
}

function renderCurrentFunds() {
    renderList();
    calcTotal();
    document.getElementById('loading').style.display = 'none';
}

async function requestBatch(codes, signal) {
    const minuteKey = Math.floor(Date.now() / 60000);
    const hosts = ['fundcomapi.tiantianfunds.com', 'fundcomapi.eastmoney.com'];
    const attempts = hosts.map(async host => {
        const url = `https://${host}/mm/newCore/FundValuationLast?FCODES=${codes}&FIELDS=${BATCH_FIELDS}&t=${minuteKey}`;
        const response = await FundCore.fetchWithTimeout(url, {
            timeoutMs: 3500,
            signal,
            as: 'json'
        });
        if (!response?.success || !Array.isArray(response.data)) {
            throw new Error('Invalid batch response');
        }
        return response;
    });

    return Promise.any(attempts);
}

async function requestDirectSinaEstimates(codes, signal, generation, initialFunds) {
    let failures = 0;
    let pendingFunds = initialFunds;
    await Promise.all(codes.map(async code => {
        try {
            const payload = await FundCore.fetchWithTimeout(`${SINA_ESTIMATE_API}?symbol=${code}`, {
                timeoutMs: 5000,
                signal,
                as: 'json'
            });
            const estimate = FundCore.normalizeSinaEstimate(code, payload);
            if (generation !== refreshGeneration) return;
            const result = FundCore.mergeEstimateIntoFunds(pendingFunds, estimate);
            pendingFunds = result.funds;
            if (!result.merged) failures += 1;
        } catch (error) {
            if (signal.aborted) throw error;
            failures += 1;
        }
    }));
    return { funds: pendingFunds, failures };
}

async function requestExchangeQuotes(codes, signal) {
    if (codes.length === 0) return [];

    const tencentSymbols = codes.map(code => `${FundCore.exchangeMarket(code)}${code}`).join(',');
    const eastmoneySymbols = codes.map(code => {
        const market = FundCore.exchangeMarket(code) === 'sh' ? '1' : '0';
        return `${market}.${code}`;
    }).join(',');

    const attempts = [
        FundCore.fetchWithTimeout(`${TENCENT_QUOTE_API}${tencentSymbols}`, {
            timeoutMs: 2500,
            signal,
            as: 'text'
        }).then(payload => FundCore.parseTencentQuotes(payload)),
        FundCore.fetchWithTimeout(
            `${EASTMONEY_QUOTE_API}?fltt=2&invt=2&secids=${eastmoneySymbols}&fields=f2,f3,f12,f14,f18,f124`,
            { timeoutMs: 2500, signal, as: 'json' }
        ).then(payload => FundCore.normalizeEastmoneyExchangeQuotes(payload))
    ].map(attempt => attempt.then(quotes => {
        if (!Array.isArray(quotes) || quotes.length === 0) throw new Error('No exchange quotes');
        return quotes;
    }));

    return Promise.any(attempts);
}

async function refreshFunds() {
    if (myFunds.length === 0) {
        return;
    }

    refreshController?.abort();
    refreshController = new AbortController();
    const { signal } = refreshController;
    const generation = ++refreshGeneration;
    setUpdateStatus('正在更新…');

    const quoteFunds = myFunds.filter(fund => /^\d{6}$/.test(fund.code));
    const quoteCodes = new Set(quoteFunds.map(fund => fund.code));
    const codes = quoteFunds.map(f => f.code).join(',');
    const exchangeCodes = quoteFunds
        .map(fund => fund.code)
        .filter(code => FundCore.exchangeMarket(code));
    const exchangePromise = requestExchangeQuotes(exchangeCodes, signal).catch(() => []);
    let partialFailure = false;

    try {
        const batch = await requestBatch(codes, signal);
        if (generation !== refreshGeneration) return;
        const refreshedFunds = FundCore.mergeBatchResult(quoteFunds, batch);
        const refreshedByCode = new Map(refreshedFunds.map(fund => [fund.code, fund]));
        let pendingFunds = myFunds.map(fund => refreshedByCode.get(fund.code) || fund);

        const exchangeQuotes = await exchangePromise;
        if (generation !== refreshGeneration) return;
        pendingFunds = FundCore.mergeExchangeQuotes(pendingFunds, exchangeQuotes);

        const sinaCodes = pendingFunds
            .filter(f => quoteCodes.has(f.code) && f.ok && f._needsSina)
            .map(f => f.code);
        if (sinaCodes.length > 0) {
            const direct = await requestDirectSinaEstimates(
                sinaCodes, signal, generation, pendingFunds
            );
            pendingFunds = direct.funds;
            partialFailure = direct.failures > 0;
        }
        if (generation === refreshGeneration) {
            myFunds = pendingFunds;
            await saveQuoteCache();
            renderCurrentFunds();
            const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
            setUpdateStatus(
                partialFailure ? '部分估值不可用，已保留最近可用数据' : `已更新 ${now}`,
                partialFailure ? 'warn' : 'ok'
            );
        }
    } catch (error) {
        if (generation !== refreshGeneration || signal.aborted) return;
        setUpdateStatus('更新失败，已显示缓存数据', 'warn');
    }
}

// ================== 列表渲染与拖拽 ==================

function renderList() {
    const activeDiv = document.getElementById('active_section');
    const clearedDiv = document.getElementById('cleared_section');
    activeDiv.innerHTML = '';
    clearedDiv.innerHTML = '';

    let hasCleared = false;

    myFunds.forEach((item, index) => {
        const share = parseFloat(item.share) || 0;
        const isCleared = share === 0;
        
        const card = document.createElement('div');
        card.className = `fund-card ${isCleared ? 'cleared' : ''}`;
        card.draggable = !isCleared;
        card.dataset.index = index;
        
        if (!isCleared) {
            card.addEventListener('dragstart', handleDragStart);
            card.addEventListener('dragover', handleDragOver);
            card.addEventListener('drop', handleDrop);
            card.addEventListener('dragend', handleDragEnd);
        }
        
        card.addEventListener('click', (e) => {
            if(e.target.closest('.edit-trigger')) return;
            showChart(item);
        });

        // 核心数据
        const hasTodayEstimate = FundCore.isTodayEstimate(item);
        const gszzl = parseFloat(item.gszzl || 0);
        const gsz = parseFloat(item.gsz || 0);
        const cost = parseFloat(item.cost) || 0;
        const profitToday = FundCore.estimateDayProfit(item, share);
        const profitTotal = (gsz - cost) * share;
        
        const clr = !hasTodayEstimate ? 'flat' : (gszzl >= 0 ? 'up' : 'down');
        const sign = gszzl >= 0 ? '+' : '';

        // === 提醒逻辑 ===
        const targetSell = parseFloat(item.target_price) || 0;
        const targetBuy = parseFloat(item.buy_target_price) || 0;
        let alertHtml = '';

        if (item.ok && gsz > 0) {
            if (targetSell > 0 && gsz >= targetSell) {
                alertHtml = `<span class="alert-badge alert-sell">🎯止盈</span>`;
            } 
            else if (targetBuy > 0 && gsz <= targetBuy) {
                alertHtml = `<span class="alert-badge alert-buy">💰机会</span>`;
            }
        }

        const effectiveSource = item._source === 'cache' ? item._cachedSource : item._source;
        const sourceLabel = (() => {
            switch (effectiveSource) {
                case 'exchange': return '场内行情';
                case 'official': return '正式净值';
                case 'intraday':
                case 'sina': return '盘中估值';
                case 'nav': return '昨日净值';
                default: return item._source === 'cache' ? '缓存' : '';
            }
        })();

        card.innerHTML = `
            <div class="card-row">
                <div style="display:flex; align-items:center">
                    ${!isCleared ? '<span class="drag-handle">::</span>' : ''}
                    <div>
                        <div class="fund-name">${item.name || item.code}</div>
                        <span class="fund-code">${item.code}${sourceLabel ? ` · ${sourceLabel}` : ''}</span>
                    </div>
                </div>
                <div class="fund-rate ${clr}">${item.ok && hasTodayEstimate && item.gszzl !== '' ? sign + item.gszzl + '%' : '--'}</div>
            </div>
            <div class="card-detail">
                <div style="display:flex; align-items:center">
                    ${alertHtml}
                    <span>持有: ${isCleared ? '0' : share}</span>
                </div>
                <div>今日: <span class="${clr}">${hasTodayEstimate && !isCleared ? profitToday.toFixed(2) : '--'}</span></div>
                <div class="edit-trigger" style="text-decoration:underline; cursor:pointer">⚙ 配置</div>
            </div>
        `;

        const editBtn = card.querySelector('.edit-trigger');
        if (editBtn) {
            editBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                showEdit(index);
            });
        }

        if (isCleared) {
            hasCleared = true;
            clearedDiv.appendChild(card);
        } else {
            activeDiv.appendChild(card);
        }
    });

    clearedDiv.style.display = hasCleared ? 'block' : 'none';
}

// === 拖拽逻辑 ===
function handleDragStart(e) {
    draggedItemIndex = +this.dataset.index;
    this.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
}
function handleDragOver(e) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
}
function handleDrop(e) {
    e.preventDefault();
    const targetCard = this;
    const targetIndex = +targetCard.dataset.index;
    if (draggedItemIndex !== null && draggedItemIndex !== targetIndex) {
        const movedItem = myFunds[draggedItemIndex];
        myFunds.splice(draggedItemIndex, 1);
        myFunds.splice(targetIndex, 0, movedItem);
        saveToStorage();
        renderList();
    }
}
function handleDragEnd() {
    this.classList.remove('dragging');
    draggedItemIndex = null;
}

// ================== 图表核心功能 ==================

async function loadTrendData(code) {
    const cacheKey = FundCore.trendCacheKey(code);
    const cached = await chrome.storage.local.get([cacheKey]);
    if (Array.isArray(cached[cacheKey]) && cached[cacheKey].length > 0) return cached[cacheKey];

    const url = `https://fund.eastmoney.com/pingzhongdata/${code}.js`;
    const text = await FundCore.fetchWithTimeout(url, { timeoutMs: 5000, as: 'text' });
    const match = text.match(/var Data_netWorthTrend = (\[.*?\]);/);
    if (!match) throw new Error('Trend data not found');

    const data = JSON.parse(match[1]);
    const allStored = await chrome.storage.local.get(null);
    const oldKeys = Object.keys(allStored).filter(key => key.startsWith(`fund_trend:${code}:`) && key !== cacheKey);
    if (oldKeys.length > 0) await chrome.storage.local.remove(oldKeys);
    await chrome.storage.local.set({ [cacheKey]: data });
    return data;
}

async function showChart(fund) {
    currentFundConfig = fund; // 这里包含了最新的 gsz
    const panel = document.getElementById('chart_panel');
    panel.classList.add('active');
    panel.style.display = 'flex';
    document.getElementById('chart_title').innerText = fund.name || fund.code;
    // 标题栏增加实时估值显示
    const gszDisplay = fund.gsz ? `¥${fund.gsz}` : '--';
    const gszzlDisplay = fund.gszzl ? `${fund.gszzl >=0 ? '+' : ''}${fund.gszzl}%` : '--';
    document.getElementById('chart_subtitle').innerText = `估值: ${gszDisplay} (${gszzlDisplay}) | 净值: ${fund.dwjz || '--'}`;

    setActiveTimeBtn('1y');

    try {
        currentChartData = await loadTrendData(fund.code);
        updateChartRange('1y');
    } catch (e) {
        alert("图表数据获取失败，可能是网络原因");
    }
}

function updateChartRange(rangeType) {
    if (!currentChartData || currentChartData.length === 0) return;
    setActiveTimeBtn(rangeType);

    const total = currentChartData.length;
    let count = total;
    switch(rangeType) {
        case '1m': count = 22; break; 
        case '3m': count = 66; break;
        case '6m': count = 130; break;
        case '1y': count = 250; break;
        case 'all': count = total; break;
    }
    
    if (count < 20) count = 20;
    if (count > total) count = total;

    const slicedData = currentChartData.slice(-count);
    drawRichChart(slicedData);
}

function setActiveTimeBtn(type) {
    document.querySelectorAll('.time-btn').forEach(b => {
        if(b.dataset.range === type) b.classList.add('active');
        else b.classList.remove('active');
    });
}

// 【重点修改】绘制强化版图表
function drawRichChart(data) {
    const ctx = document.getElementById('myChart').getContext('2d');
    if (chartInstance) chartInstance.destroy();

    const labels = data.map(d => formatDate(d.x));
    const values = data.map(d => d.y);
    
    const maxVal = Math.max(...values);
    const minVal = Math.min(...values);
    const maxIndex = values.indexOf(maxVal);
    const minIndex = values.indexOf(minVal);
    const highLowPoints = values.map((v, i) => (i === maxIndex || i === minIndex) ? v : null);

    const costPrice = parseFloat(currentFundConfig.cost);
    const targetPrice = parseFloat(currentFundConfig.target_price);
    const buyTargetPrice = parseFloat(currentFundConfig.buy_target_price);
    // 获取当天的实时估值
    const currentEstPrice = parseFloat(currentFundConfig.gsz);
    
    const datasets = [
        {
            label: '净值走势',
            data: values,
            borderColor: '#007bff',
            backgroundColor: 'rgba(0,123,255,0.05)',
            borderWidth: 2,
            pointRadius: 0,
            fill: true,
            tension: 0.1
        },
        {
            label: '高低点',
            data: highLowPoints,
            type: 'line',
            pointRadius: 5,
            pointBackgroundColor: (ctx) => {
                const val = ctx.raw;
                if (val === maxVal) return '#d93025'; // 红
                if (val === minVal) return '#188038'; // 绿
                return 'transparent';
            },
            pointBorderColor: '#fff',
            pointBorderWidth: 2,
            showLine: false
        }
    ];

    // 1. 成本线 (蓝色虚线)
    if (costPrice > 0) {
        datasets.push({
            label: '持仓成本',
            data: Array(values.length).fill(costPrice),
            borderColor: 'rgba(0, 123, 255, 0.6)',
            borderWidth: 1,
            borderDash: [5, 5],
            pointRadius: 0,
            fill: false
        });
    }

    // 2. 止盈/卖出目标线 (红色虚线)
    if (targetPrice > 0) {
        datasets.push({
            label: '止盈目标',
            data: Array(values.length).fill(targetPrice),
            borderColor: 'rgba(217, 48, 37, 0.8)',
            borderWidth: 1,
            borderDash: [5, 2],
            pointRadius: 0,
            fill: false
        });
    }

    // 3. 买入/抄底目标线 (绿色虚线)
    if (buyTargetPrice > 0) {
        datasets.push({
            label: '买入目标',
            data: Array(values.length).fill(buyTargetPrice),
            borderColor: 'rgba(24, 128, 56, 0.8)',
            borderWidth: 1,
            borderDash: [5, 2],
            pointRadius: 0,
            fill: false
        });
    }

    // 4. 【新增】当前实时估值线 (紫色醒目虚线)
    // 只有当有估值数据时才绘制
    if (currentEstPrice > 0) {
        datasets.push({
            label: '当前估值',
            data: Array(values.length).fill(currentEstPrice),
            borderColor: '#6f42c1', // 紫色
            borderWidth: 1.5,
            borderDash: [8, 4], // 疏一点的虚线以示区别
            pointRadius: 0,
            fill: false,
            order: -1 // 确保这层在最上面
        });
    }

    chartInstance = new Chart(ctx, {
        type: 'line',
        data: { labels, datasets },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: function(context) {
                            let label = context.dataset.label || '';
                            if (label) label += ': ';
                            if (context.parsed.y !== null) label += context.parsed.y;
                            return label;
                        }
                    }
                },
                zoom: {
                    limits: { x: { minRange: 20 } },
                    pan: { enabled: true, mode: 'x' },
                    zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: 'x' }
                }
            },
            scales: {
                x: { ticks: { maxTicksLimit: 5, font:{size:10} }, grid: {display:false} },
                y: { position: 'right', grid:{color:'#f5f5f5'} }
            }
        }
    });
}

// ================== 编辑与保存 ==================

function showEdit(index) {
    const f = myFunds[index];
    const panel = document.getElementById('edit_panel');
    panel.classList.add('active');
    panel.style.display = 'flex';
    
    document.getElementById('f_code').value = f.code;
    document.getElementById('f_name').value = f.name || '';
    document.getElementById('f_share').value = f.share || '';
    document.getElementById('f_cost').value = f.cost || '';
    document.getElementById('f_target').value = f.target_price || '';
    document.getElementById('f_buy_target').value = f.buy_target_price || '';
    
    document.getElementById('f_index_key').value = index;
    
    const saveBtn = document.getElementById('save_btn');
    const newSaveBtn = saveBtn.cloneNode(true);
    saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);

    newSaveBtn.addEventListener('click', () => {
        const newF = {
            code: document.getElementById('f_code').value,
            name: document.getElementById('f_name').value,
            share: parseFloat(document.getElementById('f_share').value) || 0,
            cost: parseFloat(document.getElementById('f_cost').value) || 0,
            target_price: parseFloat(document.getElementById('f_target').value) || 0,
            buy_target_price: parseFloat(document.getElementById('f_buy_target').value) || 0,
        };
        myFunds[index] = myFunds[index].code === newF.code ? { ...myFunds[index], ...newF } : newF;
        saveToStorage();
        closePanel('edit_panel');
        refreshFunds();
    });

    const delBtn = document.getElementById('del_btn');
    const newDelBtn = delBtn.cloneNode(true);
    delBtn.parentNode.replaceChild(newDelBtn, delBtn);
    newDelBtn.style.display = 'block';

    newDelBtn.addEventListener('click', () => {
        if (confirm('确认删除?')) {
            myFunds.splice(index, 1);
            saveToStorage();
            saveQuoteCache();
            closePanel('edit_panel');
            renderList();
            calcTotal();
        }
    });
}

// ================== 通用事件绑定 ==================

function setupEvents() {
    document.getElementById('refresh_btn').addEventListener('click', refreshFunds);
    
    document.getElementById('add_btn').addEventListener('click', () => {
        const panel = document.getElementById('edit_panel');
        panel.classList.add('active');
        panel.style.display = 'flex';
        document.querySelectorAll('#edit_panel input').forEach(i => i.value = '');
        
        const saveBtn = document.getElementById('save_btn');
        const newSaveBtn = saveBtn.cloneNode(true);
        saveBtn.parentNode.replaceChild(newSaveBtn, saveBtn);

        newSaveBtn.addEventListener('click', () => {
            const code = document.getElementById('f_code').value;
            if(code.length !== 6) return alert('代码错误');
            myFunds.push({
                code: code,
                name: document.getElementById('f_name').value,
                share: parseFloat(document.getElementById('f_share').value) || 0,
                cost: parseFloat(document.getElementById('f_cost').value) || 0,
                target_price: parseFloat(document.getElementById('f_target').value) || 0,
                buy_target_price: parseFloat(document.getElementById('f_buy_target').value) || 0,
            });
            saveToStorage();
            closePanel('edit_panel');
            refreshFunds();
        });

        document.getElementById('del_btn').style.display = 'none'; 
    });
    
    document.querySelectorAll('.close-panel-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            closePanel(btn.dataset.target);
        });
    });

    document.getElementById('chart_range_group').addEventListener('click', (e) => {
        if (e.target.classList.contains('time-btn')) {
            updateChartRange(e.target.dataset.range);
        }
    });
}

function closePanel(id) {
    const el = document.getElementById(id);
    el.classList.remove('active');
    setTimeout(() => el.style.display = 'none', 200);
}

function calcTotal() {
    let tAmount = 0, tProfitDay = 0, tProfitHold = 0;
    myFunds.forEach(f => {
        const share = parseFloat(f.share)||0;
        if(share > 0) {
            const cur = parseFloat(f.gsz)||0;
            const cost = parseFloat(f.cost)||0;
            tAmount += cur * share;
            const hasTodayEstimate = FundCore.isTodayEstimate(f);
            if (hasTodayEstimate) tProfitDay += FundCore.estimateDayProfit(f, share);
            if(cost > 0) tProfitHold += (cur - cost) * share;
        }
    });
    document.getElementById('total_amount').innerText = tAmount.toFixed(2);
    const setColor = (id, val) => {
        const el = document.getElementById(id);
        el.innerText = (val>0?'+':'') + val.toFixed(2);
        el.className = val>0?'up':(val<0?'down':'flat');
    };
    setColor('total_profit_today', tProfitDay);
    setColor('total_profit_holding', tProfitHold);
}

function saveToStorage() {
    const cleanFunds = myFunds.map(f => ({
        code: f.code,
        name: f.name,
        share: f.share,
        cost: f.cost,
        target_price: f.target_price,
        buy_target_price: f.buy_target_price
    }));
    chrome.storage.local.set({ funds: cleanFunds });
}

function saveQuoteCache() {
    const cache = {};
    myFunds.forEach(fund => {
        if (!fund.gsz && !fund.dwjz) return;
        cache[fund.code] = {
            name: fund.name || '',
            ok: fund.ok,
            gsz: fund.gsz || '',
            gszzl: fund.gszzl || '',
            gztime: fund.gztime || '',
            dwjz: fund.dwjz || '',
            jzrq: fund.jzrq || '',
            _source: fund._source === 'cache' ? fund._cachedSource || 'cache' : fund._source,
            _estimateDate: fund._estimateDate || '',
            _updatedAt: fund._updatedAt || ''
        };
    });
    return chrome.storage.local.set({ [QUOTE_CACHE_KEY]: cache });
}

function formatDate(timestamp) {
    const d = new Date(timestamp);
    return `${d.getFullYear().toString().slice(2)}/${d.getMonth()+1}/${d.getDate()}`;
}
