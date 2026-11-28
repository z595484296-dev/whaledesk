import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const sharedModules = new Set(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server']);
const stock = { code: '600011', name: '华能国际' };
const proposal = {
  id: 'smoke-proposal', kind: 'create_watchlist_group', title: '新建冒烟自选组',
  description: '加入样本股票', diffLines: [stock.name],
  payload: { name: '冒烟自选组', stockCodes: [stock.code] }, status: 'pending',
};

// 各回执携带可在 HTML 中核对的业务字段，避免通用占位卡片也通过校验。
const cards = {
  whaledesk_daily_briefing: {
    args: { action: 'save' }, result: { ok: true, briefing: { items: [
      { priority: 1, title: '已同步每日精选样本', category: '持仓预警', urgent: true },
    ] } }, text: '已同步每日精选样本',
  },
  whaledesk_get_screen_context: {
    args: {}, result: { connected: true, stock: { ...stock, period: 'day' } }, text: stock.name,
  },
  whaledesk_query_stock: {
    args: { query: stock.code }, result: { found: true, source: 'tencent', ...stock, quote: { latestPrice: 8.25 } }, text: '8.25',
  },
  whaledesk_control_view: {
    args: { action: 'open_stock', stockQuery: stock.code }, result: { ok: true, executed: '已切换到样本股票' },
    text: '已切换到样本股票',
  },
  whaledesk_screen_and_backtest: {
    args: { strategyId: 'strat-laodeng', codes: [stock.code] },
    result: {
      ok: true, strategy: { id: 'strat-laodeng', name: '低位箱体样本', version: 1 },
      coverage: [{ code: stock.code, availableDays: 120, missing: [] }],
      backtest: { totalTrades: 2, winRatePct: 50, cumulativeReturnPct: 1, maxDrawdownPct: 2 },
    },
    text: '低位箱体样本',
  },
  whaledesk_propose_mutation: {
    args: { kind: proposal.kind, title: proposal.title, diffLines: proposal.diffLines, payload: proposal.payload },
    result: { ok: true, proposal }, text: proposal.title,
  },
  whaledesk_chart_research: {
    args: { action: 'read', id: 'smoke-study' },
    result: { id: 'smoke-study', code: '601138', name: '工业富联', adj: 'none', start: '2026-08-01', end: '2026-09-02', formula: { upper: 77.7, volumeRatio: 0.5491 }, checks: [{ key: 'low', name: '低位回撤', pass: true }] },
    text: '77.70',
  },
  whaledesk_valuation: {
    args: { code: '601138' },
    result: { code: '601138', source: 'eastmoney', record: { date: '2026-09-02', sector: '电子', peTtm: 24.5, pbMrq: 3.2, psTtm: 1.8, close: 61.8 }, verification: { status: 'match' } },
    text: '与腾讯收盘一致',
  },
  whaledesk_hithink: {
    args: { kind: 'breadth' },
    result: { source: 'hithink', kind: 'breadth', date: '2026-11-20', limitUp: 28, opened: 7, sealRatio: 0.8 },
    text: '80.0%',
  },
};
const hostTools = [...Object.keys(cards)];

/** 记录宿主收到的注册项，返回由插件在卸载时调用的注销函数。 */
function register(registry, key, value) {
  assert.ok(!registry.has(key), `重复注册 ${key}`);
  registry.set(key, value);
  return () => registry.delete(key);
}

/** 模拟宿主 effect，卸载时逆序尝试每一项清理，并报告出错的回调。 */
function createLifecycle() {
  const disposers = [];
  return {
    effect(setup, label) {
      const dispose = setup();
      if (typeof dispose === 'function') disposers.push({ label, dispose });
    },
    async dispose() {
      const errors = [];
      for (const { label, dispose } of disposers.reverse()) {
        try {
          await dispose();
        } catch (error) {
          errors.push(`${label} — ${error.message ?? error}`);
        }
      }
      assert.ok(!errors.length, `卸载清理失败：${errors.join('，')}`);
    },
  };
}

/** 通过宿主提供的依赖与属性渲染槽位，失败信息保留槽位名及工具名。 */
function renderSlot({ desc, Component }, props = {}, expectedText) {
  const name = `${desc.name}/${desc.key ?? desc.id}`;
  try {
    const { createElement } = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    const html = renderToStaticMarkup(createElement(Component, { ...desc.inject?.(props.sessionId), ...props }));
    assert.ok(html.trim(), '输出的 HTML 为空');
    if (expectedText) assert.ok(html.includes(expectedText), `结果卡片缺少回执内容「${expectedText}」`);
    return html;
  } catch (error) {
    throw new Error(`${name} 服务端渲染失败：${error.message}`);
  }
}

/** 通过浏览器模块加载协议执行构建产物，并验证注册、服务端渲染和卸载。 */
async function verifyClient() {
  const code = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(code, /hyparquet|parquetReadObjects|asyncBufferFromFile|["']node:[a-z]+|__vite-browser-external/, '客户端含 Node 或 Parquet 依赖');
  assert.ok(!/document\s*\.\s*head\s*\.\s*appendChild/.test(code), '客户端样式写入了宿主 document.head');
  assert.match(code, /\b__WHALEDESK_SHADOW_CSS__\s*=\s*"\s*[^"\s]/, '缺少非空的 Shadow DOM 样式注入块');

  const lifecycle = createLifecycle();
  const slots = new Map();
  const listeners = new Map();
  const timers = new Set();
  let nextTimer = 0;
  let poll;
  let commands = [];
  const stored = new Map([['whaledesk:scheduled-briefing-session-id', 'active-chat']]);
  let mod;
  const browser = {
    navigator: { userAgent: 'WhaleDesk CI' },
    // 只分配计时器句柄，让轮询走真实的注册和释放流程。
    setInterval(callback) {
      poll = callback;
      const id = ++nextTimer;
      timers.add(id);
      return id;
    },
    clearInterval: (id) => timers.delete(id),
    localStorage: { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) },
    fetch: async () => ({ ok: true, json: async () => ({ commands: commands.splice(0) }) }),
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, '@local/dsh-whaledesk', '客户端模块 ID 错误');
        mod = factory((name) => {
          assert.ok(sharedModules.has(name), `客户端请求了未提供的宿主模块 ${name}`);
          return require(name);
        });
      },
    },
  };
  runInNewContext(code, { ...browser, window: browser, AbortController, URL, URLSearchParams }, { filename: 'lib/client.js' });
  assert.equal(typeof mod?.apply, 'function', '客户端未导出 apply');

  const theme = { getTheme: () => ({ active: { colorScheme: 'light' } }) };
  const sent = [];
  let created = 0;
  let expiredId;
  const sessions = {
    list: { getSnapshot: () => ({ current: 'active-chat' }) },
    create: async () => 'scheduled-' + ++created,
    using: async (id, options, callback) => {
      if (id === expiredId) throw Error('专用会话已删除');
      return callback({ binding: { session: {
        prompt(parts, mode) { sent.push([id, options.source, parts[0].text, mode]); return { ok: true }; },
      } } });
    },
  };
  const ctx = {
    theme,
    get: (service) => ({ theme, sessions })[service],
    effect: lifecycle.effect,
    on: (event, listener) => register(listeners, event, listener),
    slots: {
      inject(name, setup) {
        assert.ok(['conversation.view', 'tool.call.toolview', 'sidebar.footer.action', 'shell.overlay'].includes(name),
          `无法注入槽位 ${name}`);
        lifecycle.effect(setup, name);
      },
      register(desc, Component) {
        assert.ok(Component, `槽位 ${desc.name} 缺少组件`);
        return register(slots, `${desc.name}/${desc.key ?? desc.id}`, { desc, Component });
      },
    },
  };

  try {
    await mod.apply(ctx);
    for (const id of ['snapshot-a', 'snapshot-a', 'snapshot-b']) {
      commands.push({ id, kind: 'run_scheduled_briefing', directAction: { snapshotId: id, prompt: id } });
    }
    await poll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(created, 1);
    assert.equal(stored.get('whaledesk:scheduled-briefing-session-id'), 'scheduled-1');
    assert.deepEqual(sent, ['snapshot-a', 'snapshot-b'].map(id => ['scheduled-1', 'whaledesk-briefing-schedule', id, 'queue']));
    expiredId = 'scheduled-1';
    commands.push({ id: 'c', kind: 'run_scheduled_briefing', directAction: { snapshotId: 'snapshot-c', prompt: 'snapshot-c' } });
    await poll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(created, 2);
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[2], ['scheduled-2', 'whaledesk-briefing-schedule', 'snapshot-c', 'queue']);
    const getSlot = (name, id) => {
      const slot = slots.get(`${name}/${id}`);
      assert.equal(slot?.desc.id, id, `缺少槽位 ${name}/${id}`);
      return slot;
    };
    const view = getSlot('conversation.view', 'whaledesk');
    assert.equal(view.desc.label?.(), '鲸盘', '会话视图标签应为「鲸盘」');
    const sidebar = getSlot('sidebar.footer.action', 'whaledesk-trigger');
    getSlot('shell.overlay', 'whaledesk-hero-surface');
    const toolSlots = [...slots.values()].filter(({ desc }) => desc.name === 'tool.call.toolview');
    const keys = toolSlots.map(({ desc }) => desc.key).sort();
    assert.deepEqual(keys, Object.keys(cards).sort(), `工具卡片注册不完整，实际为 ${keys.join('，')}`);

    const viewHtml = renderSlot(view, { sessionId: 'smoke-session' });
    assert.doesNotMatch(viewHtml, /DeepSeek 协作|切换本地快捷助手|切换快捷助手/, 'conversation.view 嵌入态不应渲染本地助手侧栏或开关');
    assert.match(renderSlot(sidebar, { wide: true }), /aria-pressed="false"/, '后台精选不应打开鲸盘视图');
    for (const slot of toolSlots) {
      const toolName = slot.desc.key;
      const { args, result, text } = cards[toolName];
      const callId = `smoke-${toolName}`;
      const block = {
        kind: 'tool-result', callId, call: { name: toolName, argsRaw: JSON.stringify(args) },
        content: [{ type: 'text', text: JSON.stringify(result) }], isError: false,
      };
      renderSlot(slot, { toolName, callId, block }, text);
    }
    return { 槽位注册: slots.size, 工具卡片: toolSlots.length, SSR渲染: 2 + toolSlots.length };
  } finally {
    await lifecycle.dispose();
    assert.equal(slots.size + listeners.size + timers.size, 0, '客户端卸载后仍有槽位、监听器或轮询未释放');
  }
}

/** 加载发布版 Host，核对路由与工具名称，并验证注销函数已生效。 */
async function verifyHost() {
  const hostCode=await readFile(new URL('../lib/host.js',import.meta.url),'utf8');
  for(const symbol of ['asyncBufferFromFile','parquetReadObjects']) assert.ok(hostCode.includes('function '+symbol),'宿主未打入 '+symbol);
  const mod = await import('../lib/host.js');
  assert.equal(typeof mod.apply, 'function', 'Host 未导出 apply');
  const lifecycle = createLifecycle();
  const routes = new Map();
  const tools = new Map();
  const prompts = new Map();
  const ctx = {
    effect: lifecycle.effect,
    inject(services, setup) {
      assert.ok(services.every((name) => Object.hasOwn(ctx, name)), `Host 缺少服务 ${services.join('，')}`);
      setup(ctx);
    },
    webServer: { register: (route) => register(routes, route.path, route) },
    tools: { register: (tool) => register(tools, tool.name, tool) },
    systemPrompt: {
      section: (section) => register(prompts, section.name, section),
      context: (context) => register(prompts, context.name, context),
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'whaledesk-verify-schedule-'));
  const originalDir = process.env.WHALEDESK_BRIEFING_DIR;
  const cacheDir=process.env.WHALEDESK_DAILY_CACHE_DIR;
  const handles = new Set();
  const makeHandle = (callback, delay) => {
    const handle = { callback, delay, referenced: true, unref() { this.referenced = false; } };
    handles.add(handle);
    return handle;
  };
  const hooks = [];
  try {
    process.env.WHALEDESK_BRIEFING_DIR = dir;
    process.env.WHALEDESK_DAILY_CACHE_DIR=join(dir,'cache');
    await writeFile(join(dir, 'schedule.json'), JSON.stringify({ config: { enabled: false } }));
    for (const name of ['setTimeout', 'setInterval']) hooks.push(mock.method(globalThis, name, makeHandle));
    for (const name of ['clearTimeout', 'clearInterval']) hooks.push(mock.method(globalThis, name, h => handles.delete(h)));
    await mod.apply(ctx);
    const [startup] = handles;
    assert.equal(startup?.delay, 8000);
    assert.equal(startup.referenced, false);
    await startup.callback();
    const interval = [...handles].find(h => h.delay === 60000);
    assert.equal(interval?.referenced, false, '周期检查必须 unref');
    assert.equal(typeof routes.get('/whaledesk-api')?.handler, 'function', '未注册 /whaledesk-api 路由处理器');
    const api=routes.get('/whaledesk-api').handler;
    let status, body;
    const res={writeHead(n){status=n;},end(data){body=JSON.parse(data);}};
    await api({method:'GET',url:'/whaledesk-api/cache/status',headers:{}},res);
    assert.equal(status,200);assert.equal(body.phase,'idle');assert.equal(body.cachedCount,0);
    await api({method:'POST',url:'/whaledesk-api/cache/warm',headers:{'sec-fetch-site':'cross-site'}},res);
    assert.equal(status,403);
    const names = [...tools.keys()].sort();
    assert.deepEqual(names, [...hostTools].sort(), `Host 工具集合不符，实际为 ${names.join('，')}`);
    for (const tool of tools.values()) {
      assert.equal(typeof tool.execute, 'function', `Host 工具 ${tool.name} 缺少执行函数`);
    }
    return { 路由: '/whaledesk-api', 工具: tools.size };
  } finally {
    try {
      await lifecycle.dispose();
      assert.equal(routes.size + tools.size + prompts.size + handles.size, 0, 'Host 卸载后仍有注册项或调度句柄');
    } finally {
      hooks.reverse().forEach(hook => hook.mock.restore());
      if(cacheDir===undefined) delete process.env.WHALEDESK_DAILY_CACHE_DIR;else process.env.WHALEDESK_DAILY_CACHE_DIR=cacheDir;
      if (originalDir === undefined) delete process.env.WHALEDESK_BRIEFING_DIR;
      else process.env.WHALEDESK_BRIEFING_DIR = originalDir;
      await rm(dir, { recursive: true, force: true });
    }
  }
}

let stage = '客户端';
try {
  const client = await verifyClient();
  stage = 'Host 端';
  const host = await verifyHost();
  console.log(JSON.stringify({ 插件校验: '通过', 样式隔离: '通过', 客户端: client, 宿主端: host, 卸载清理: '通过' }));
} catch (error) {
  console.error(`鲸盘插件校验失败（${stage}）：${error.message ?? error}`);
  process.exitCode = 1;
}
