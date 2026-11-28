import { act, Children, isValidElement, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { init, dispose, type Chart, type DataLoader, type KLineData } from 'klinecharts';
import { HostSessionDock } from './HostSessionDock';
import { CopilotDock } from './CopilotDock';
import type { HostConversationSnapshotLike } from '../plugin/hostFeed';
import { WorkbenchShell } from '../App';
import { A_SHARES_STOCKS, MARKET_INDICES } from '../data/aSharesData';
import { buildInitialLedgers, DEFAULT_SETTINGS, INITIAL_STRATEGIES, LEGACY_EARNINGS_TEMPLATE } from '../data/initialState';
import type { useWorkbench } from '../store/useWorkbenchStore';
import type { Strategy, StrategyPoolPreset } from '../types';
import { InlineEditor, MarketView } from './MarketView';
import { SettingsView } from './SettingsView';
import { SimulationView } from './SimulationView';
import { evaluateRealBoxStock } from '../engine/realBoxScreener';
import { RealBoxTable, StrategyView } from './StrategyView';
import { DailyResearchChart } from './DailyResearchChart';
import { DeepSeekSidebar } from './DeepSeekSidebar';
import { KlineChart } from './KlineChart';

let overrides: Partial<ReturnType<typeof useWorkbench>>;
const frameReply = vi.hoisted(() => vi.fn());
const currentFrame = vi.hoisted(() => vi.fn());
const host = vi.hoisted(() => vi.fn());
vi.mock('../store/useWorkbenchStore', () => ({
  useWorkbench: () => ({
    settings: DEFAULT_SETTINGS, pendingHostProposals: [], contextSnapshot: { removedContextKeys: [] },
    chatMessages: [], chatDraftText: '', sendToHostChat: host, toastMessage: null, ...overrides,
  }),
}));
vi.mock('../data/useQuoteFeed', () => ({ useIndices: () => MARKET_INDICES, useSymbolSearch: (_: string, local: unknown[]) => local, useQuoteList: () => ({}), useFrame: currentFrame, clientFrame: frameReply }));
vi.mock('klinecharts', () => ({
  registerIndicator: vi.fn(), registerOverlay: vi.fn(), init: vi.fn(), dispose: vi.fn(),
}));

// Run real React effects and event handlers in Node. Only the requested host refs
// are attached; charts, network replies and elapsed time are controlled by each test.
let root: Root | undefined;
let tree: ReactNode;
function Probe({ render }: { render: () => ReactNode }) {
  tree = render();
  return null;
}
function mount(render: () => ReactNode) {
  act(() => root!.render(<Probe render={render} />));
}
function elements(node: ReactNode = tree): React.ReactElement<any>[] {
  return Children.toArray(node).flatMap(child =>
    isValidElement<{ children?: ReactNode }>(child) ? [child, ...elements(child.props.children ?? null)] : []);
}
const byTestId = (id: string) => elements().find(e => e.props['data-testid'] === id);
const submitButton = () => elements().find(e => e.type === 'button' && typeof e.props.disabled === 'boolean')!;
function unmount() {
  if (root) act(() => root!.unmount());
  root = undefined;
}
beforeEach(() => {
  overrides = {};
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const view = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, setTimeout, clearTimeout, setInterval, clearInterval });
  vi.stubGlobal('window', view);
  const ownerDocument = Object.assign(new EventTarget(), { defaultView: view });
  vi.stubGlobal('document', ownerDocument);
  root = createRoot(Object.assign(new EventTarget(), { nodeType: 11, ownerDocument }) as unknown as DocumentFragment);
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const [stockA, stockB] = A_SHARES_STOCKS;
function dailyProps(stock = stockA, adjustMode: 'qfq' | 'none' = 'qfq'): Parameters<typeof DailyResearchChart>[0] {
  return {
    stock, adjustMode, period: 'day', mainOverlays: [], subIndicator: 'VOL', showAiLayer: false,
    annotations: [], colorScheme: 'cn', theme: 'dark', selectRangeMode: true,
    selectedRange: { startDate: stock.bars[0].date, endDate: stock.bars[2].date, barsCount: 3 },
    onRangeSelected: vi.fn(), onUpdateBoxPrice: vi.fn(),
  };
}
function pendingPost() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

async function mountStore(onUnreadBadgeChange = vi.fn(), storage = {
  getItem: (_key: string): string | null => null, setItem: vi.fn(), removeItem: vi.fn(),
}, embedded = true) {
  const { WorkbenchProvider, useWorkbench } = await vi.importActual<typeof import('../store/useWorkbenchStore')>('../store/useWorkbenchStore');
  let store!: ReturnType<typeof useWorkbench>;
  function Consumer() {
    store = useWorkbench();
    return null;
  }
  vi.stubGlobal('localStorage', storage);
  act(() => root!.render(<WorkbenchProvider isHarnessEmbedded={embedded} onUnreadBadgeChange={onUnreadBadgeChange}><Consumer /></WorkbenchProvider>));
  return () => store;
}

it.each(['success', 'failure'])('discards a pre-reset backtest %s without unlocking the new request', async outcome => {
  const old = pendingPost(), next = pendingPost();
  const fetchMock = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  vi.stubGlobal('fetch', fetchMock);
  const store = await mountStore();
  const { id, version } = store().strategies[0];
  const run = () => store().runBacktestForStrategy(id, '1y', [stockA.code], false);
  const result = { strategyId: id, strategyVersion: version, rangeKey: '1y', marketData: { provider: 'tencent' } };
  let oldTask!: Promise<void>, newTask!: Promise<void>;
  act(() => { oldTask = run(); });
  act(() => store().resetDemoData());
  expect(store().backtestRunStatus).toEqual({});
  expect(store().backtestRangeByStrategy).toEqual({});
  act(() => { newTask = run(); });
  await act(async () => {
    old.resolve(outcome === 'success' ? Response.json({ result }) : Response.json({ error: '旧请求失败' }, { status: 503 }));
    await oldTask;
  });
  expect(store().backtestResults).toEqual({});
  expect(store().backtestRunStatus[id]).toEqual({ loading: true });
  await act(async () => { await run(); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await act(async () => { next.resolve(Response.json({ result })); await newTask; });
  expect(store().backtestResults[id]).toEqual(result);
  expect(store().backtestRunStatus[id]).toEqual({ loading: false });
});

it('limits scan notifications and host badges to urgent signals while quiet mode is enabled', async () => {
  const badge = vi.fn();
  const store = await mountStore(badge);
  const strategy = store().strategies[0];
  const scan = async (urgency: boolean[]) => {
    const newSignals = urgency.map((isUrgent, i) => ({
      id: 'scan-' + store().signals.length + '-' + i, strategyId: strategy.id, stockCode: stockA.code, read: false, isUrgent,
      title: isUrgent ? '紧急卖出' : '普通买入',
    }));
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, quotes: {}, ledgers: store().ledgers,
      scannedAt: '2026-11-24', newSignals, summary: '扫盘完成' }));
    await act(async () => { await store().triggerStrategyScan(strategy.id); });
  };
  act(() => store().updateSettings({ quietHoursEnabled: true }));
  await scan([]);
  await scan([false]);
  expect(store().toastMessage).toBeNull();
  expect(store().unreadSignalsCount).toBe(1);
  expect(badge).toHaveBeenLastCalledWith(0);
  await scan([true, false]);
  expect(store().toastMessage).toBe('紧急风控提醒：紧急卖出');
  expect(badge).toHaveBeenLastCalledWith(1);
  act(() => store().updateSettings({ quietHoursEnabled: false }));
  expect(badge).toHaveBeenLastCalledWith(3);
  await scan([false]);
  expect(store().toastMessage).toBe('扫盘完成');
  expect(badge).toHaveBeenLastCalledWith(4);
});
function saved(id: string) {
  return Response.json({ id, checks: [], start: stockA.bars[0].date, end: stockA.bars[2].date });
}
function startSubmit() {
  let task!: Promise<void>;
  act(() => { task = submitButton().props.onClick(); });
  return task;
}
it.each(['stock', 'adjustment'] as const)('discards a late save after a %s round trip, even during a new submit', async change => {
  const old = pendingPost();
  const next = pendingPost();
  const post = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
  vi.stubGlobal('fetch', (_: string, options?: RequestInit) => options?.method === 'POST' ? post() : Promise.resolve(Response.json([])));
  const renderA = () => DailyResearchChart(dailyProps());
  mount(renderA);
  const oldTask = startSubmit();
  mount(() => DailyResearchChart(change === 'stock' ? dailyProps(stockB) : dailyProps(stockA, 'none')));
  expect(submitButton().props.disabled).toBe(false);
  mount(renderA);
  const nextTask = startSubmit();
  await act(async () => { old.resolve(saved('old')); await oldTask; });
  expect(host).not.toHaveBeenCalled();
  expect(elements().some(e => e.type === 'select' || e.props.role === 'status')).toBe(false);
  expect(submitButton().props.disabled).toBe(true);
  host.mockResolvedValue(true);
  await act(async () => { next.resolve(saved('new')); await nextTask; });
  expect(host).toHaveBeenCalledOnce();
  expect(elements().find(e => e.type === 'select')?.props.value).toBe('new');
  expect(submitButton().props.disabled).toBe(false);
});

it.each([false, true])('ignores stale host failure after switching (reject=%s)', async reject => {
  let finish!: () => void;
  host.mockImplementation(() => new Promise<boolean>((ok, fail) => {
    finish = () => reject ? fail(Error('stale error')) : ok(false);
  }));
  vi.stubGlobal('fetch', async (_: string, options?: RequestInit) => options?.method === 'POST' ? saved('old') : Response.json([]));
  mount(() => DailyResearchChart(dailyProps()));
  const task = startSubmit();
  await act(async () => {});
  expect(host).toHaveBeenCalledOnce();
  mount(() => DailyResearchChart(dailyProps(stockB)));
  await act(async () => { finish(); await task; });
  expect(elements().some(e => e.type === 'textarea' || e.props.role === 'status')).toBe(false);
});

it('does not send a study when its POST completes after unmount', async () => {
  const post = pendingPost();
  vi.stubGlobal('fetch', (_: string, options?: RequestInit) => options?.method === 'POST' ? post.promise : Promise.resolve(Response.json([])));
  mount(() => DailyResearchChart(dailyProps()));
  const task = startSubmit();
  unmount();
  post.resolve(saved('old'));
  await task;
  expect(host).not.toHaveBeenCalled();
});

it('cancels search blur on refocus, replaces the deadline and clears it on unmount', () => {
  mount(() => WorkbenchShell({}) as ReactNode);
  const input = () => elements().find(e => e.type === 'input')!.props;
  const hasResults = () => elements().some(e => e.props.className?.includes('wd-enter-pop'));
  act(() => { input().onFocus(); input().onChange({ target: { value: '600' } }); });
  expect(hasResults()).toBe(true);
  act(() => { input().onBlur(); vi.advanceTimersByTime(100); input().onFocus(); vi.advanceTimersByTime(180); });
  expect(hasResults()).toBe(true);
  act(() => { input().onBlur(); vi.advanceTimersByTime(100); input().onBlur(); vi.advanceTimersByTime(179); });
  expect(hasResults()).toBe(true);
  act(() => vi.advanceTimersByTime(1));
  expect(hasResults()).toBe(false);
  act(() => input().onBlur());
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('scrolls only the message list and reads the current motion preference on each update', () => {
  const list = { scrollHeight: 480, scrollTo: vi.fn() };
  let reduced = true;
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: reduced }));
  const render = () => {
    const view = DeepSeekSidebar({}) as ReactNode;
    elements(view).find(e => e.props.className?.includes('overflow-y-auto'))!.props.ref.current = list;
    return view;
  };
  mount(render);
  expect(list.scrollTo).toHaveBeenLastCalledWith({ top: 480, behavior: 'auto' });
  reduced = false;
  list.scrollHeight = 910;
  mount(render);
  expect(list.scrollTo).toHaveBeenLastCalledWith({ top: 910, behavior: 'smooth' });
  expect(window.matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
});

it('reopens search on edit after Escape and selects only a visible hit', () => {
  overrides.selectStock = vi.fn();
  mount(() => WorkbenchShell({}) as ReactNode);
  const input = () => elements().find(e => e.type === 'input')!.props;
  const press = (key: string) => act(() => input().onKeyDown({ key, nativeEvent: {}, preventDefault() {} }));
  act(() => input().onChange({ target: { value: stockA.code.slice(0, 5) } }));
  press('Escape');
  expect(elements().some(e => e.props.className?.includes('wd-enter-pop'))).toBe(false);
  press('Enter');
  expect(overrides.selectStock).not.toHaveBeenCalled();
  act(() => input().onChange({ target: { value: stockA.code } }));
  expect(elements().some(e => e.props.className?.includes('wd-enter-pop'))).toBe(true);
  press('Enter');
  expect(overrides.selectStock).toHaveBeenCalledExactlyOnceWith(stockA.code, { switchToMarket: true });
});

const composingEvents = [
  { nativeEvent: { isComposing: true } },
  { nativeEvent: {}, isComposing: true },
  { nativeEvent: { keyCode: 229 }, keyCode: 229 },
];
it('keeps the sidebar draft while Enter confirms an IME candidate', () => {
  overrides = { chatDraftText: '中文草稿', sendChatMessage: vi.fn(), setChatDraftText: vi.fn() };
  mount(() => DeepSeekSidebar({}) as ReactNode);
  const input = elements().find(e => e.type === 'textarea')!.props;
  const preventDefault = vi.fn();
  for (const event of composingEvents) input.onKeyDown({ key: 'Enter', preventDefault, ...event });
  expect(preventDefault).not.toHaveBeenCalled();
  expect(overrides.setChatDraftText).not.toHaveBeenCalled();
  expect(overrides.sendChatMessage).not.toHaveBeenCalled();
  input.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault });
  expect(overrides.sendChatMessage).toHaveBeenCalledExactlyOnceWith('中文草稿');
});

it('commits each numeric setting only after composition ends', () => {
  overrides.updateSettings = vi.fn();
  mount(() => SettingsView({}) as ReactNode);
  const fields = elements().filter(e => e.props.inputMode === 'numeric');
  expect(fields).toHaveLength(2);
  const preventDefault = vi.fn();
  for (const field of fields) {
    for (const event of composingEvents) field.props.onKeyDown({ key: 'Enter', preventDefault, ...event });
  }
  expect(preventDefault).not.toHaveBeenCalled();
  expect(overrides.updateSettings).not.toHaveBeenCalled();
  for (const field of fields) act(() => field.props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault }));
  expect(overrides.updateSettings).toHaveBeenCalledTimes(2);
});

it('keeps the chart and active drag across refresh, theme and indicator changes', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  const node = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 0 }), setPointerCapture: vi.fn(),
    hasPointerCapture: () => true, releasePointerCapture: vi.fn(),
  });
  let props = dailyProps();
  let loader!: DataLoader;
  let data: KLineData[] = [];
  let offset = 0;
  const update = vi.fn((bar: KLineData) => {
    if (bar.timestamp === data.at(-1)?.timestamp) data[data.length - 1] = bar;
    else data.push(bar);
  });
  const reload = () => {
    const symbol = { ticker: stockA.code, pricePrecision: 2, volumePrecision: 0 };
    const period = { type: 'day' as const, span: 1 };
    loader.getBars({ symbol, period, type: 'init', timestamp: null, callback: bars => { data = bars; } });
    loader.subscribeBar!({ symbol, period, callback: update });
    offset = 0;
  };
  const instance = {
    setTimezone: vi.fn(), setLocale: vi.fn(), setStyles: vi.fn(), getIndicators: () => [],
    setDataLoader: (l: DataLoader) => { loader = l; }, setSymbol: vi.fn(), setPeriod: reload,
    setOffsetRightDistance: vi.fn(), getDataList: () => data, createIndicator: vi.fn(), removeOverlay: vi.fn(), createOverlay: vi.fn(),
    convertFromPixel: ([{ x }]: { x: number }[]) => [{ dataIndex: x }],
    getVisibleRange: () => ({ from: 2 }), convertToPixel: () => ({ x: offset }),
    resetData: vi.fn(reload), scrollByDistance: (delta: number) => { offset += delta; },
  };
  vi.mocked(init).mockReturnValue(instance as unknown as Chart);
  const render = () => {
    const view = DailyResearchChart(props);
    elements(view).find(e => e.props['data-testid'] === 'whale-klinechart')!.props.ref.current = node;
    return view;
  };
  const pointer = (type: string, x: number, pointerId = 1, shiftKey = false) => act(() => {
    node.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { button: 0, pointerId, clientX: x, shiftKey }));
  });
  mount(render);
  expect(instance.createOverlay).toHaveBeenCalledWith(expect.objectContaining({ id: 'selection', extendData: '研究选区' }));
  pointer('pointerdown', 6);
  const nativePan = vi.fn();
  node.addEventListener('touchstart', nativePan);
  node.dispatchEvent(new Event('touchstart'));
  expect(nativePan).not.toHaveBeenCalled();
  pointer('pointermove', 2);
  expect(byTestId('whale-range-preview')?.props.children).toContain(5);
  const bars = stockA.bars.map(bar => ({ ...bar }));
  bars[bars.length - 1].close++;
  props = { ...props, stock: { ...stockA, bars }, theme: 'light', mainOverlays: ['MA'], subIndicator: 'MACD' };
  mount(render);
  expect(update).toHaveBeenCalledOnce();
  expect(instance.createIndicator).toHaveBeenCalledWith({ name: 'MACD', paneId: 'whale_sub' });
  offset = 83;
  props = { ...props, stock: { ...stockA, bars: bars.map((bar, i) => i === 1 ? { ...bar, high: bar.high + 1 } : bar) } };
  mount(render);
  expect(instance.resetData).toHaveBeenCalledOnce();
  expect(offset).toBe(83);
  pointer('pointerup', 1, 2);
  expect(byTestId('whale-range-preview')).toBeDefined();
  pointer('pointerup', 1);
  expect(props.onRangeSelected).toHaveBeenCalledWith({ startDate: bars[1].date, endDate: bars[6].date, barsCount: 6 });
  expect(byTestId('whale-range-preview')).toBeUndefined();
  for (const cancel of ['pointercancel', 'lostpointercapture']) {
    pointer('pointerdown', 0);
    pointer('pointermove', 3);
    pointer(cancel, 3);
    pointer('pointerup', 3);
    expect(byTestId('whale-range-preview')).toBeUndefined();
  }
  expect(props.onRangeSelected).toHaveBeenCalledOnce();
  props = { ...props, selectRangeMode: false };
  mount(render);
  pointer('pointerdown', 1, 7, true);
  pointer('pointermove', 4, 7);
  expect(byTestId('whale-range-preview')).toBeDefined();
  const dismissHost = vi.fn();
  window.addEventListener('keydown', dismissHost);
  expect(keydown('Escape').defaultPrevented).toBe(true);
  expect(node.releasePointerCapture).toHaveBeenLastCalledWith(7);
  expect(byTestId('whale-range-preview')).toBeUndefined();
  expect(dismissHost).not.toHaveBeenCalled();
  pointer('pointerup', 4, 7);
  expect(props.onRangeSelected).toHaveBeenCalledOnce();
  node.dispatchEvent(new Event('touchstart'));
  expect(nativePan).toHaveBeenCalledOnce();
  expect(init).toHaveBeenCalledOnce();
  expect(dispose).not.toHaveBeenCalled();
  unmount();
  expect(dispose).toHaveBeenCalledOnce();
});

it('reuses the canvas bitmap for crosshair moves and resizes it on a new DPR', () => {
  const transform = vi.fn(), clear = vi.fn();
  const ctx = new Proxy({ setTransform: transform, clearRect: clear }, {
    get(target, name) { return Reflect.get(target, name) ?? (() => {}); },
  });
  const canvas = Object.assign(new EventTarget(), {
    width: 0, height: 0, style: {}, getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
  });
  const writes: PropertyKey[] = [];
  const instrumented = new Proxy(canvas, {
    get(target, key) {
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, key, value) { writes.push(key); return Reflect.set(target, key, value); },
  });
  const props = { ...dailyProps(), period: 'week' as const };
  mount(() => {
    const view = KlineChart(props) as ReactNode;
    elements(view).find(e => e.type === 'canvas')!.props.ref.current = instrumented;
    return view;
  });
  const move = (y: number) => act(() => {
    elements().find(e => e.type === 'canvas')!.props.onMouseMove({ currentTarget: canvas, clientX: 60, clientY: y });
  });
  expect(writes).toEqual(['width', 'height']);
  move(20);
  move(21);
  expect(writes).toEqual(['width', 'height']);
  expect(clear).toHaveBeenLastCalledWith(0, 0, 820, 360);
  Object.defineProperty(window, 'devicePixelRatio', { value: 1.5 });
  move(22);
  expect(writes).toEqual(['width', 'height', 'width', 'height']);
  expect([canvas.width, canvas.height]).toEqual([1230, 540]);
  expect(transform).toHaveBeenLastCalledWith(1.5, 0, 0, 1.5, 0, 0);
});

function textOf(node: ReactNode): string {
  return Children.toArray(node).map(child => isValidElement<{ children?: ReactNode }>(child)
    ? textOf(child.props.children) : String(child)).join('').trim();
}
function button(label: string, node: ReactNode = tree) {
  return elements(node).find(e => e.type === 'button' && (e.props.title === label || textOf(e.props.children) === label));
}
function click(label: string, node: ReactNode = tree) {
  act(() => button(label, node)!.props.onClick());
}
function keydown(key: string, options: Partial<KeyboardEvent> = {}, target = {}, dispatchTo: EventTarget = window) {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...options, composedPath: () => [target] });
  act(() => { dispatchTo.dispatchEvent(event); });
  return event;
}

it('focuses and selects global search with Ctrl+K, Meta+K or slash, preserving typing and IME', () => {
  const field = { focus: vi.fn(), select: vi.fn() };
  mount(() => {
    const shell = WorkbenchShell({}) as ReactNode;
    elements(shell).find(e => e.type === 'input')!.props.ref.current = field;
    return shell;
  });
  for (const options of [{ ctrlKey: true }, { metaKey: true }]) {
    expect(keydown('k', options).defaultPrevented).toBe(true);
  }
  expect(keydown('/').defaultPrevented).toBe(true);
  expect(elements().find(e => e.type === 'input')!.props.value).toBe('');
  for (const target of [{ tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { tagName: 'SELECT' }, { isContentEditable: true }]) {
    expect(keydown('/', {}, target).defaultPrevented).toBe(false);
    expect(keydown('k', { ctrlKey: true }, target).defaultPrevented).toBe(false);
    expect(keydown('k', { metaKey: true }, target).defaultPrevented).toBe(false);
  }
  expect(keydown('/', { isComposing: true }).defaultPrevented).toBe(false);
  expect(keydown('k', { ctrlKey: true, isComposing: true }).defaultPrevented).toBe(false);
  expect(field.focus).toHaveBeenCalledTimes(3);
  expect(field.select).toHaveBeenCalledTimes(3);
});

function market() {
  mount(() => MarketView({}) as ReactNode);
}
const marketEscape = (options: Partial<KeyboardEvent> = {}, target = {}) => keydown('Escape', options, target, document);
function marketFixture() {
  currentFrame.mockImplementation((code: string) => ({ stock: code === stockB.code ? stockB : stockA, source: 'tencent', date: '2026-11-24' }));
  overrides = {
    selectedStockCode: stockA.code, period: 'day', adjustMode: 'qfq', mainOverlays: [],
    watchlists: [], notes: [], annotationsByStock: {},
    clearAnnotationsForStock: vi.fn(), showToast: vi.fn(),
  };
}
it('shows adjustment controls only for supported periods and omits empty annotation controls', () => {
  marketFixture();
  for (const period of ['day', 'intraday', 'week', '60m', 'month'] as const) {
    overrides.period = period;
    market();
    expect(!!button('前复权')).toBe(!['intraday', '60m'].includes(period));
    expect(button('不复权')).toBeUndefined();
    expect(button('标注(0)')).toBeUndefined();
    expect(button('清空标注')).toBeUndefined();
    expect(!!button('框选')).toBe(period !== 'intraday');
    expect(!!button('画箱体')).toBe(period !== 'intraday');
  }
});

it('requires a second click to clear annotations and disarms on cancel, timeout, Escape or stock change', () => {
  marketFixture();
  const annotation = { id: 'box', label: '箱体', kind: 'box' as const, stockCode: stockA.code, createdAt: '' };
  overrides.annotationsByStock = { [stockA.code]: [annotation], [stockB.code]: [{ ...annotation, stockCode: stockB.code }] };
  market();
  expect(button('标注(1)')).toBeDefined();
  click('清空标注');
  click('取消');
  click('清空标注');
  act(() => vi.advanceTimersByTime(3000));
  click('清空标注');
  marketEscape();
  click('清空标注');
  overrides.selectedStockCode = stockB.code;
  market();
  expect(button('确认清空')).toBeUndefined();
  expect(overrides.clearAnnotationsForStock).not.toHaveBeenCalled();
  click('清空标注');
  click('确认清空');
  expect(overrides.clearAnnotationsForStock).toHaveBeenCalledExactlyOnceWith(stockB.code);
});

it('keeps range selection while typing and consumes Escape when leaving selection', () => {
  marketFixture();
  overrides.setSelectedRange = vi.fn();
  overrides.annotationsByStock = { [stockA.code]: [{ id: 'box', kind: 'box', stockCode: stockA.code, label: '箱体', createdAt: '' }] };
  market();
  click('框选');
  marketEscape({ isComposing: true });
  marketEscape({}, { tagName: 'INPUT' });
  click('清空标注');
  expect(marketEscape().defaultPrevented).toBe(true);
  expect(button('确认清空')).toBeUndefined();
  expect(button('框选中')?.props['aria-pressed']).toBe(true);
  expect(marketEscape().defaultPrevented).toBe(true);
  expect(button('框选')?.props['aria-pressed']).toBe(false);
  const range = { startDate: '2026-01-05', endDate: '2026-01-08', barsCount: 4 };
  const finishDrag = () => act(() => elements().find(e => e.type === DailyResearchChart)!.props.onRangeSelected(range));
  finishDrag();
  expect(overrides.setSelectedRange).not.toHaveBeenCalled();
  act(() => elements().find(e => e.props.onPointerDownCapture)!.props.onPointerDownCapture());
  finishDrag();
  expect(overrides.setSelectedRange).toHaveBeenCalledWith(range);
});

it('disarms range and clear confirmation on switching to intraday', () => {
  marketFixture();
  overrides.annotationsByStock = { [stockA.code]: [{ id: 'box', kind: 'box', stockCode: stockA.code, label: '箱体', createdAt: '' }] };
  market();
  click('框选');
  click('清空标注');
  overrides.period = 'intraday';
  market();
  expect(button('确认清空')).toBeUndefined();
  overrides.period = 'day';
  market();
  expect(button('框选')?.props['aria-pressed']).toBe(false);
});

it('allows drawing only after the selected stock frame arrives', () => {
  marketFixture();
  overrides.addAnnotationsForStock = vi.fn();
  for (const frame of [undefined, { stock: stockB }, { stock: stockA, source: 'demo', date: '2026-11-24' }]) {
    currentFrame.mockReturnValue(frame);
    market();
    expect(button('画箱体')).toBeUndefined();
    expect(overrides.addAnnotationsForStock).not.toHaveBeenCalled();
    expect(overrides.showToast).not.toHaveBeenCalled();
  }
  currentFrame.mockReturnValue({ stock: stockA, source: 'tencent', date: '2026-11-24' });
  market();
  expect(button('画箱体')?.props.disabled).toBe(false);
  click('画箱体');
  expect(overrides.addAnnotationsForStock).toHaveBeenCalledWith(stockA.code, expect.any(Array));
});

it('restores note drafts on stock changes and clears only the saved draft', () => {
  marketFixture();
  overrides.stockDetailTab = 'notes';
  overrides.addUserNote = vi.fn();
  const input = () => elements().find(e => e.props.placeholder?.includes('复盘笔记'))!.props;
  const write = (value: string) => act(() => input().onChange({ target: { value } }));
  const select = (code: string) => { overrides.selectedStockCode = code; market(); };
  select(stockA.code);
  write('甲的草稿');
  select(stockB.code);
  expect(input().value).toBe('');
  write('乙的草稿');
  select(stockA.code);
  expect(input().value).toBe('甲的草稿');
  click('保存');
  expect(overrides.addUserNote).toHaveBeenCalledExactlyOnceWith(stockA.code, '甲的草稿');
  expect(input().value).toBe('');
  select(stockB.code);
  expect(input().value).toBe('乙的草稿');
});

it('hides empty signal controls and supports save, cancel, repeated trigger and IME in note editing', () => {
  overrides = { strategies: INITIAL_STRATEGIES, ledgers: buildInitialLedgers(), ledgerQuotes: {},
    signals: [], unreadSignalsCount: 0, updateSignalNote: vi.fn() };
  const render = () => mount(() => SimulationView({}) as ReactNode);
  render();
  for (const label of ['全部', '未读', '强提醒', '已跟单', '全部已读']) expect(button(label)).toBeUndefined();
  expect(textOf(tree)).toContain('暂无信号 · 扫盘触发');
  expect(textOf(tree)).toContain('当前空仓');
  overrides.signals = [{ id: 'sig', strategyId: INITIAL_STRATEGIES[0].id, strategyName: '测试策略',
    stockCode: stockA.code, stockName: stockA.name, kind: 'buy', title: '买入提醒', evidenceText: '',
    triggerDate: '', createdAt: '', read: true, isUrgent: false, realFollowed: false }];
  render();
  expect(button('全部')).toBeDefined();
  expect(button('全部已读')).toBeUndefined();
  overrides.unreadSignalsCount = 1;
  overrides.signals[0].read = false;
  render();
  expect(button('全部已读')).toBeDefined();

  const editor = () => elements().find(e => e.type === InlineEditor);
  const controls = () => InlineEditor(editor()!.props);
  const input = () => elements(controls()).find(e => e.type === 'input')!.props;
  const press = (key: string, isComposing = false) => act(() => input().onKeyDown({
    key, nativeEvent: { isComposing }, preventDefault() {}, stopPropagation() {},
  }));
  click('记一句');
  expect(input().autoFocus).toBe(true);
  expect(button('保存', controls())).toBeDefined();
  act(() => input().onChange({ target: { value: '草稿' } }));
  press('Enter', true);
  press('Escape', true);
  expect(editor()).toBeDefined();
  press('Escape');
  expect(editor()).toBeUndefined();
  click('记一句');
  expect(input().value).toBe('');
  click('取消', controls());
  click('记一句');
  click('记一句');
  expect(editor()).toBeUndefined();
  expect(overrides.updateSignalNote).not.toHaveBeenCalled();
  click('记一句');
  act(() => input().onChange({ target: { value: '成交后复核' } }));
  press('Enter');
  expect(overrides.updateSignalNote).toHaveBeenCalledExactlyOnceWith('sig', '成交后复核');
  expect(editor()).toBeUndefined();
});

it.each([true, false])('sets the direct API disclosure default for embedded=%s', embedded => {
  overrides = { isHarnessEmbedded: embedded };
  mount(() => SettingsView({}) as ReactNode);
  const details = elements().find(e => e.type === 'details' && textOf(e.props.children).includes('DeepSeek API 直连'));
  expect(details?.props.open).toBe(!embedded);
  expect(textOf(details?.props.children)).toContain(embedded ? '无需单独配置 API Key' : '仅存当前会话');
});

it('offers actionable backtest inputs only for runnable strategies and limits watchlist and screened fills to 12 unique codes', async () => {
  const codes = Array.from({ length: 16 }, (_, i) => String(600000 + i));
  const box = INITIAL_STRATEGIES[0];
  const watchStrategy = { ...box, rules: { ...box.rules, poolPreset: 'watchlist' as const, excludeLoss: false, minDividendYieldPct: undefined } };
  const bars = stockA.bars.slice(-70).map((bar, i) => ({
    ...bar, open: 10, close: 10, high: i === 0 ? 20 : 10.2, low: 9.8, volume: 100,
  }));
  frameReply.mockImplementation(async (code: string) => ({
    source: code === codes[0] ? 'demo' : 'tencent',
    stock: { ...stockA, code, isSuspendedToday: code === codes[1], isST: false, bars },
  }));
  vi.stubGlobal('document', { visibilityState: 'visible' });
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({})));
  overrides = {
    strategies: [watchStrategy, LEGACY_EARNINGS_TEMPLATE], activeStrategyId: box.id, strategySubTab: 'backtest',
    selectedStockCode: stockA.code, backtestRangeByStrategy: {}, backtestResults: {}, previousBacktestResults: {},
    backtestRunStatus: {}, ledgers: {}, ledgerQuotes: {}, runBacktestForStrategy: vi.fn(), selectStock: vi.fn(),
    watchlists: [{ id: 'g', name: '自选', kind: 'manual', stockCodes: [codes[0], ...codes], pinnedCodes: [] }],
  };
  const render = () => mount(() => StrategyView({}) as ReactNode);
  const field = () => elements().find(e => e.props['aria-label'] === '回测标的')!.props;
  const enter = () => act(() => field().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }));
  render();
  expect(button('用当前命中股')).toBeUndefined();
  click('用自选股');
  expect(field().value.split('，')).toEqual(codes.slice(0, 12));
  expect(textOf(tree)).toContain('已填入前 12 只（共 16 只）');
  enter();
  expect(overrides.runBacktestForStrategy).toHaveBeenCalledWith(INITIAL_STRATEGIES[0].id, '1y', codes.slice(0, 12), expect.any(Boolean));
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  click('用当前命中股');
  expect(field().value.split('，')).toEqual(codes.slice(2, 14));
  expect(textOf(tree)).toContain('已填入前 12 只（共 14 只）');
  overrides.backtestRunStatus = { [box.id]: { loading: true } };
  render();
  enter();
  overrides.backtestRunStatus = {};
  render();
  act(() => field().onChange({ target: { value: 'bad' } }));
  expect(textOf(tree)).not.toContain('已填入前');
  enter();
  expect(overrides.runBacktestForStrategy).toHaveBeenCalledTimes(1);
  overrides.activeStrategyId = LEGACY_EARNINGS_TEMPLATE.id;
  render();
  for (const label of ['近半年', '近1年', '全量', '运行回测', '用自选股']) expect(button(label)).toBeUndefined();
  click('去个股公告核对');
  expect(overrides.selectStock).toHaveBeenCalledWith(stockA.code, { switchToMarket: true, detailTab: 'filings' });
});

it('requires confirmation for the specific review note and preserves it on cancel', () => {
  marketFixture();
  overrides.stockDetailTab = 'notes';
  overrides.notes = [{ id: 'n1', content: '收盘后核对', stockCode: stockA.code, createdAt: '' }];
  overrides.deleteUserNote = vi.fn();
  market();
  click('删除');
  click('取消');
  expect(overrides.deleteUserNote).not.toHaveBeenCalled();
  click('删除');
  click('确认删除');
  expect(overrides.deleteUserNote).toHaveBeenCalledExactlyOnceWith('n1');
});

it.each(INITIAL_STRATEGIES)('keeps $kind rule actions quiet until edits or a ledger reset', strategy => {
  overrides = { strategies: [strategy], activeStrategyId: strategy.id, strategySubTab: 'card',
    selectedStockCode: stockA.code, backtestRangeByStrategy: {}, backtestResults: {}, previousBacktestResults: {},
    backtestRunStatus: {}, ledgers: {}, ledgerQuotes: {}, watchlists: [], updateStrategyRules: vi.fn() };
  mount(() => {
    const view = StrategyView({}) as ReactNode;
    const card = elements(view).find(e => e.props.strategy === strategy && (e.props.onSave || e.props.onSavePatch))!;
    const renderCard = card.type as (props: typeof card.props) => ReactNode;
    return renderCard(card.props);
  });
  expect(button('还原草稿')).toBeUndefined();
  const warning = '保存后将清空该策略历史成交与持仓并恢复初始本金';
  const toggle = (label: string, checked?: boolean) => {
    const row = elements().find(e => e.type === 'label' && textOf(e.props.children) === label)!;
    const checkbox = elements(row).find(e => e.type === 'input')!.props;
    act(() => checkbox.onChange({ target: { checked: checked ?? !checkbox.checked } }));
  };
  toggle('同步重置该策略模拟账本', true);
  expect(textOf(tree)).toContain(warning);
  const save = `保存并生效（升至 v${strategy.version + 1}）`;
  expect(button(save)).toBeDefined();
  click('还原草稿');
  expect(textOf(tree)).not.toContain(warning);
  expect(button(save)).toBeUndefined();
  if (strategy.kind === 'box_breakout') click('自定义');
  else toggle('排除 ST');
  expect(textOf(tree)).toContain('有未保存修改');
  click(save);
  expect(overrides.updateStrategyRules).toHaveBeenCalledWith(strategy.id, expect.any(Object), expect.any(String), false);
});


it('updates the streamed dock without rendering its workbench ancestor, and respects IME, editors and a manual collapse', () => {
  const changes = new Set<() => void>();
  const subscribe = (fn: () => void) => { changes.add(fn); return () => { changes.delete(fn); }; };
  let snapshot: HostConversationSnapshotLike = { running: true, nodes: [{ kind: 'user', seq: 1 }], partial: null };
  function useSession<T>(select: (s: HostConversationSnapshotLike) => T) {
    return useSyncExternalStore(subscribe, () => select(snapshot));
  }
  function Stream() {
    const dock = HostSessionDock({ useSession });
    tree = CopilotDock(dock.props) as ReactNode;
    return null;
  }
  overrides = { isHarnessEmbedded: true, activeModule: 'home' };
  const shell = vi.fn(() => {
    const dock = <Stream />;
    const view = WorkbenchShell({ inConversationTab: true, copilotDock: dock });
    return elements(view as ReactNode).find(el => el.type === Stream)!;
  });
  const Shell = shell;
  act(() => root!.render(<Shell />));
  const push = (i: number) => act(() => {
    snapshot = { ...snapshot, partial: { blocks: [{ kind: 'text', text: '最新内容 ' + i }] } };
    changes.forEach(notify => notify());
  });
  for (let i = 1; i <= 40; i++) push(i);
  expect(shell).toHaveBeenCalledTimes(1);
  const expanded = () => elements().some(el => el.props['aria-label'] === 'DeepSeek 盘面副驾回复');
  expect(expanded()).toBe(true);
  expect(keydown('Escape', { isComposing: true }).defaultPrevented).toBe(false);
  expect(keydown('Escape', { keyCode: 229 }).defaultPrevented).toBe(false);
  expect(keydown('Escape', {}, { isContentEditable: true }).defaultPrevented).toBe(false);
  expect(expanded()).toBe(true);
  expect(keydown('Escape').defaultPrevented).toBe(true);
  push(41);
  expect(expanded()).toBe(false);
});

it('completes a manual form once and keeps the second ledger draft when the first request resolves', async () => {
  let resolve!: (ok: boolean) => void;
  const buy = vi.fn(() => new Promise<boolean>(done => { resolve = done; }));
  overrides = { strategies: INITIAL_STRATEGIES, ledgers: buildInitialLedgers(), ledgerQuotes: {}, signals: [], manualSimBuy: buy };
  mount(() => SimulationView({}) as ReactNode);
  const form = () => elements().find(e => e.type === 'form')!.props;
  const symbol = () => elements().find(e => e.props['aria-label'] === '手动模拟买入标的')!.props;
  const submit = () => form().onSubmit({ preventDefault() {} });
  act(() => symbol().onChange({ target: { value: stockA.code } }));
  act(() => form().onCompositionStart());
  const prevent = vi.fn();
  form().onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault: prevent });
  expect(prevent).not.toHaveBeenCalled();
  await act(async () => { await submit(); });
  expect(buy).not.toHaveBeenCalled();
  act(() => { form().onCompositionEnd(); vi.advanceTimersByTime(1); });
  let first!: Promise<void>;
  act(() => { first = submit(); void submit(); });
  expect(buy).toHaveBeenCalledExactlyOnceWith(INITIAL_STRATEGIES[0].id, stockA.code, undefined);
  act(() => elements().find(e => e.type === 'button' && textOf(e.props.children).includes(INITIAL_STRATEGIES[1].name))!.props.onClick());
  expect(symbol().value).toBe('');
  expect(symbol().disabled).toBe(false);
  act(() => symbol().onChange({ target: { value: stockB.code } }));
  await act(async () => { resolve(true); await first; });
  expect(symbol().value).toBe(stockB.code);
  expect(symbol().disabled).toBe(false);
});

it.each(['archive', 'reset'] as const)('discards pending orders after %s without adding a fill or signal', async action => {
  const store = await mountStore();
  const id = store().strategies[0].id;
  let resolve!: (frame: unknown) => void;
  const pending = new Promise(done => { resolve = done; });
  frameReply.mockReturnValue(pending);
  let order!: Promise<boolean>;
  act(() => { order = store().manualSimBuy(id, stockA.code, 100); });
  expect(await store().manualSimBuy(id, stockA.code, 100)).toBe(false);
  act(() => action === 'archive' ? store().setStrategyStatus(id, 'archived') : store().resetDemoData());
  await act(async () => {
    resolve({ stock: stockA, date: stockA.bars.at(-1)!.date, source: 'tencent' });
    expect(await order).toBe(false);
  });
  expect(store().ledgers[id].orders).toHaveLength(0);
  expect(store().signals).toHaveLength(0);
});

it('coalesces visibility, page entry and timer scans, keeps hidden tabs quiet and retries a failed scan silently', async () => {
  vi.setSystemTime(new Date('2026-11-27T02:30:00Z'));
  Object.assign(document, { visibilityState: 'hidden' });
  const pending = pendingPost();
  const fetcher = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(Response.json({ ok: false, error: '离线' }));
  vi.stubGlobal('fetch', fetcher);
  const store = await mountStore();
  act(() => { store().setActiveModule('simulation'); vi.advanceTimersByTime(2600); });
  expect(fetcher).not.toHaveBeenCalled();
  Object.assign(document, { visibilityState: 'visible' });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(60000); });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => { pending.resolve(Response.json({ error: '断网' }, { status: 503 })); });
  expect(store().isScanningLedgers).toBe(false);
  expect(store().toastMessage).toBeNull();
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(store().toastMessage).toBeNull();
  unmount();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(fetcher).toHaveBeenCalledTimes(2);
});


it('preserves an edited retired template and its group while migrating untouched presets once', async () => {
  const key = 'whaledesk_workbench_state_v2';
  const userStrategy = { ...LEGACY_EARNINGS_TEMPLATE, dashboardWidgets: [...LEGACY_EARNINGS_TEMPLATE.dashboardWidgets].reverse() };
  const retired = { ...LEGACY_EARNINGS_TEMPLATE, id: 'strat-earnings-sprint' };
  const raw = JSON.stringify({ schemaVersion: 2, demoSeedPurgedV2: true, demoStrategiesPurgedV3: true,
    strategies: [userStrategy, retired], signals: [], ledgers: {},
    watchlists: [{ id: 'grp-earnings', name: '我的分组', strategyId: userStrategy.id, kind: 'strategy',
      stockCodes: [stockB.code], pinnedCodes: [] }] });
  const values = new Map([[key, raw]]);
  const storage = { getItem: (k: string) => values.get(k) ?? null,
    setItem: vi.fn((k: string, v: string) => { values.set(k, v); }), removeItem: vi.fn() };
  const store = await mountStore(vi.fn(), storage);
  expect(store().strategies.find(s => s.id === userStrategy.id)).toMatchObject(userStrategy);
  expect(store().strategies.some(s => s.id === retired.id)).toBe(false);
  expect(store().watchlists[0]).toMatchObject({ name: '我的分组', kind: 'manual', stockCodes: [stockB.code] });
  expect(values.get(key + '_before_preset_cleanup')).toBe(raw);
  expect(JSON.parse(values.get(key)!)).toMatchObject({ retiredPresetsReviewed: true });
});

const fullAPresets = [
  { id: 'strat-laodeng', previousPool: 'bluechip', guards: { minDividendYieldPct: 2 } },
  { id: 'strat-dividend-box', previousPool: 'bluechip', guards: { minDividendYieldPct: 3, excludeChiNext: true, minRoePct: 10 } },
  { id: 'strat-growth-breakout', previousPool: 'quality_a', guards: { minProfitGrowthPct: 20, minRevenueGrowthPct: 15, minRoePct: 12 } },
  { id: 'strat-high-roe-value', previousPool: 'quality_a', guards: { minConsensusGrowthPct: 5, minProfitGrowthPct: 5, minRoePct: 15 } },
] as const;

function previousPoolStrategy(id: string, poolPreset?: StrategyPoolPreset): Strategy {
  const preset = INITIAL_STRATEGIES.find(s => s.id === id)!;
  const { poolPreset: _pool, minDividendYieldPct: _dividend, minConsensusGrowthPct: _consensus, ...rest } = preset.rules;
  const rules = { ...rest, ...(poolPreset ? { poolPreset } : {}) };
  return { ...preset, rules, status: 'paused', lastScanAt: '2026-11-27 15:20', rawIdea: '旧版说明',
    versionHistory: [{ version: 1, updatedAt: '2026-11-27 10:00', summary: '旧版摘要', rules }] };
}

function fullAPoolStorage(state: Record<string, unknown>) {
  const key = 'whaledesk_workbench_state_v2';
  const values = new Map([[key, JSON.stringify({ schemaVersion: 2, demoSeedPurgedV2: true, ...state })]]);
  const storage = { getItem: (k: string) => values.get(k) ?? null,
    setItem: vi.fn((k: string, v: string) => { values.set(k, v); }), removeItem: vi.fn() };
  return { storage, saved: () => JSON.parse(values.get(key)!) };
}

it.each([
  { retiredPresetsReviewed: true, omitPool: false },
  { retiredPresetsReviewed: true, omitPool: true },
  { retiredPresetsReviewed: false, omitPool: false },
])('upgrades all four untouched presets and persists V4 ($retiredPresetsReviewed, omit pool $omitPool)', async ({ retiredPresetsReviewed, omitPool }) => {
  const strategies = fullAPresets.map(({ id, previousPool }) => previousPoolStrategy(id, omitPool ? undefined : previousPool));
  const ledgers = buildInitialLedgers();
  ledgers[strategies[0].id].cash = 87345;
  ledgers[strategies[0].id].equityHistory = [{ date: '2026-11-27', totalValue: 100150, returnPct: 0.15, hs300Pct: 0 }];
  const { storage, saved } = fullAPoolStorage({ strategies, ledgers, retiredPresetsReviewed });
  const store = await mountStore(vi.fn(), storage);

  for (const [i, { id, guards }] of fullAPresets.entries()) {
    const old = strategies[i];
    const preset = INITIAL_STRATEGIES.find(s => s.id === id)!;
    const current = store().strategies.find(s => s.id === id)!;
    expect(current.rules).toEqual({ ...old.rules, poolPreset: 'all_a', ...guards });
    expect(current).toEqual({ ...old, rules: preset.rules, rawIdea: preset.rawIdea, versionHistory: [
      { ...preset.versionHistory[0], updatedAt: old.versionHistory[0].updatedAt },
    ] });
    expect(current.rawIdea).toContain('全 A 本地库');
    expect(current.versionHistory[0].summary).toContain('全 A 本地库');
    expect(current.versionHistory[0].rules).toEqual(current.rules);
  }
  expect(store().ledgers).toEqual(ledgers);
  expect(saved()).toMatchObject({ fullAPoolMigratedV4: true, retiredPresetsReviewed: true,
    strategies: store().strategies, ledgers });
});

it('preserves user edits and leaves the watchlist radar intact when recording V4', async () => {
  const [laodeng, dividend, growth, roe] = fullAPresets.map(({ id, previousPool }) => previousPoolStrategy(id, previousPool));
  const strategies: Strategy[] = [
    { ...laodeng, version: 2 },
    { ...dividend, rules: { ...dividend.rules, poolPreset: 'watchlist' } },
    { ...growth, rules: { ...growth.rules, minRoePct: 13 } },
    { ...roe, rules: { ...roe.rules, minConsensusGrowthPct: null } },
    { ...laodeng, id: 'user-box' },
    INITIAL_STRATEGIES.find(s => s.id === 'strat-watchlist-radar')!,
  ];
  const { storage, saved } = fullAPoolStorage({ strategies, retiredPresetsReviewed: true });
  const store = await mountStore(vi.fn(), storage);
  expect(store().strategies).toEqual(strategies);
  expect(saved()).toMatchObject({ fullAPoolMigratedV4: true, strategies });
});

it('skips V4 on reload when the persisted migration marker is already set', async () => {
  const old = previousPoolStrategy('strat-laodeng', 'bluechip');
  const { storage, saved } = fullAPoolStorage({ strategies: [old], retiredPresetsReviewed: true, fullAPoolMigratedV4: true });
  const store = await mountStore(vi.fn(), storage);
  expect(store().strategies[0]).toEqual(old);
  expect(saved()).toMatchObject({ fullAPoolMigratedV4: true });
});

it('keeps a manual fill and its quote when an older scan also returns other ledgers', async () => {
  const store = await mountStore();
  const id = store().strategies[0].id;
  const code = stockA.code;
  const original = store().ledgers;
  const pending = pendingPost();
  vi.stubGlobal('fetch', vi.fn((path: string) => path.endsWith('/scan') ? pending.promise : new Promise<Response>(() => {})));
  let scan!: Promise<void>;
  act(() => { scan = store().triggerScanAllRunning(); });
  const last = stockA.bars.at(-1)!;
  frameReply.mockResolvedValue({ source:'tencent', stock: stockA, date: last.date });
  await act(async () => { expect(await store().manualSimBuy(id, code, 100)).toBe(true); });
  const quote = store().ledgerQuotes[code];
  await act(async () => { pending.resolve(Response.json({ ok:true, ledgers: original, newSignals: [],
    reports:{}, quotes:{ [code]: { ...quote, price: quote.price + 1 } }, scannedAt:'2026-11-27', summary:'完成' })); await scan; });
  expect(store().ledgers[id].orders).toHaveLength(1);
  expect(store().ledgerQuotes[code]).toEqual(quote);
  expect(store().signals).toHaveLength(1);
});


it('uses the standalone market reader once on foreground resume and leaves failed automatic scans silent', async () => {
  vi.setSystemTime(new Date('2026-11-27T02:30:00Z'));
  Object.assign(document, { visibilityState: 'hidden', documentElement: { classList: { add() {}, remove() {} } } });
  const fetcher = vi.fn().mockRejectedValue(Error('离线'));
  vi.stubGlobal('fetch', fetcher);
  let finish!: (value: unknown) => void;
  const quote = new Promise(done => { finish = done; });
  frameReply.mockReturnValue(quote);
  const radar = INITIAL_STRATEGIES.find(s => s.id === 'strat-watchlist-radar')!;
  const store = await mountStore(vi.fn(), {
    getItem: key => key === 'whaledesk_workbench_state_v2' ? JSON.stringify({ schemaVersion: 2,
      demoSeedPurgedV2: true, retiredPresetsReviewed: true, fullAPoolMigratedV4: true,
      strategies: [{ ...radar, status: 'running' }],
    }) : null,
    setItem: vi.fn(), removeItem: vi.fn(),
  }, false);
  await act(async () => { vi.advanceTimersByTime(2600); });
  expect(frameReply).not.toHaveBeenCalled();
  Object.assign(document, { visibilityState: 'visible' });
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(store().isScanningLedgers).toBe(true);
  const started = frameReply.mock.calls.length;
  expect(started).toBeGreaterThan(0);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(60000); });
  expect(frameReply).toHaveBeenCalledTimes(started);
  await act(async () => { finish(null); });
  expect(store().isScanningLedgers).toBe(false);
  expect(store().toastMessage).toBeNull();
  expect(fetcher.mock.calls.some(([url]) => String(url).includes('/whaledesk-api/simulation/scan'))).toBe(false);
});

it('disarms sell confirmation on ledger switches even when both own the same symbol', async () => {
  const [a,b] = INITIAL_STRATEGIES;
  const ledgers = buildInitialLedgers();
  for (const s of [a,b]) ledgers[s.id].positions = [{ id:s.id, strategyId:s.id, strategyVersion:1,
    stockCode:stockA.code, stockName:stockA.name, shares:100, buyDate:'2026-11-20', buyPrice:8, buyFee:5,
    stopLossPrice:7.5, peakPrice:8, realFollowed:false, buyReason:'持仓' }];
  const sell = vi.fn().mockResolvedValue(true);
  overrides = { strategies:[a,b], ledgers, ledgerQuotes:{}, signals:[], manualSimSell:sell };
  mount(() => SimulationView({}) as ReactNode);
  click('卖出');
  expect(button('卖出可用股数')).toBeDefined();
  act(() => elements().find(e => e.type === 'button' && textOf(e.props.children).includes(b.name))!.props.onClick());
  expect(button('卖出可用股数')).toBeUndefined();
  click('卖出'); click('取消');
  expect(sell).not.toHaveBeenCalled();
  click('卖出');
  await act(async () => { button('卖出可用股数')!.props.onClick(); button('卖出可用股数')!.props.onClick(); });
  expect(sell).toHaveBeenCalledExactlyOnceWith(b.id, stockA.code);
});

it('逐股显示真实概念，快速切换后丢弃前一只股票的迟到结果',async()=>{
  const a=pendingPost(),b=pendingPost();
  vi.stubGlobal('fetch',vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise));
  marketFixture();overrides.stockDetailTab='concepts';market();
  overrides.selectedStockCode=stockB.code;market();
  expect(textOf(tree)).toContain('--');
  await act(async()=>{b.resolve(Response.json({code:stockB.code,industry:'半导体',concepts:['芯片产业']}));});
  await act(async()=>{a.resolve(Response.json({code:stockA.code,industry:'银行',concepts:['前一只股票']}));});
  expect(textOf(tree)).toContain('芯片产业');expect(textOf(tree)).not.toContain('前一只股票');
});

it('选股表首屏60条，每次展开60条；总数包含宿主未返回的低排名股票',()=>{
  const first=evaluateRealBoxStock(INITIAL_STRATEGIES[0],stockA);
  const items=Array.from({length:131},(_,i)=>({...first,stockCode:String(600000+i),stockName:'股票'+i,status:'breakout' as const}));
  const summary={counts:{breakout:131,watching:0,rejected:500,insufficient:0},items,funnel:[]};
  mount(()=>RealBoxTable({summary,emptySampleText:'',loading:false,colorScheme:'cn',onOpen:vi.fn(),onSave:vi.fn()}));
  const visible=()=>elements().filter(e=>e.type==='tr').length-1;
  expect(visible()).toBe(60);expect(button('全部 (631)')).toBeDefined();
  click('展开更多');expect(visible()).toBe(120);click('展开更多');expect(visible()).toBe(131);
  expect(button('展开更多')).toBeUndefined();
});
