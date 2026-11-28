/**
 * 鲸盘（WhaleDesk）DeepSeek Harness 原生 Client UI 插件入口（一等公民融合架构）
 * - 原生会话视图 Tab（conversation.view）：与官方「对话 / Trajectory」平级，原地切换中间主区、零弹窗、零浮窗，并直接共用底部 DeepSeek 原生输入框！
 * - 对话流原生内联卡片（tool.call.toolview）：whaledesk_* 工具调用在对话流内直接渲染行情/箱体/回测/确认提案卡片，支持就地确认写入与一键跳转鲸盘视图！
 * - 宿主外观自动同步（ctx.theme）：随 DeepSeek Harness 深浅色主题实时切换，彻底消除黑白割裂！
 * - 侧边栏入口（sidebar.footer.action）：活跃会话下直接原地切换「鲸盘 ↔ 对话」Tab；空白 Hero 页下无边框平铺在主内容区（精确保留左侧边栏、绝不弹出独立窗口）！
 * - Shadow DOM 物理隔离样式 + 单一 POST 命令总线：document.head 零注入、0 像素污染宿主、彻底杜绝双轮询竞态！
 */
import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import './plugin.css';
import { WhaleDeskWorkbench } from '../App';
import type { HostBridgeCommand } from '../store/useWorkbenchStore';
import type { PendingProposal } from '../types';
import type { DirectHarnessAction } from '../harness/agentEngine';
import { HostSessionDock, type UseHostSessionHook } from '../components/HostSessionDock';
import { WhaleDeskInlineToolCard } from './toolViews';

export const inject = ['slots'];

// 由 scripts/build-dsh-plugin.mjs 注入的 Shadow DOM 专用作用域样式文本
declare const __WHALEDESK_SHADOW_CSS__: string | undefined;

// The sidebar slot lives outside the workbench ShadowRoot.
const standardEasing = 'cubic-bezier(0.22, 1, 0.36, 1)';
const sidebarEasing = `var(--wd-ease-standard, ${standardEasing})`;
function subscribeMotionPreference(update: () => void) {
  const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  query?.addEventListener('change', update);
  return () => query?.removeEventListener('change', update);
}
function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

const WHALEDESK_TAB_LABEL = '鲸盘';

interface PluginUiState {
  /** 仅在空白 Hero 页（尚无会话 Tab 栏）时启用无边框主区平铺 */
  heroSurfaceOpen: boolean;
  /** 当前是否处于原生 conversation.view 的「鲸盘」Tab 内 */
  inWhaleTab: boolean;
  /** 同步自 DeepSeek 宿主的深浅色外观 */
  hostTheme: 'dark' | 'light';
  /** 未读策略信号角标（受「同步推送到宿主侧栏角标」开关控制） */
  unreadBadge: number;
}

const uiListeners = new Set<() => void>();
let uiState: PluginUiState = {
  heroSurfaceOpen: false,
  inWhaleTab: false,
  hostTheme: 'light',
  unreadBadge: 0,
};

function setUiState(patch: Partial<PluginUiState>): void {
  const next = { ...uiState, ...patch };
  if (
    next.heroSurfaceOpen === uiState.heroSurfaceOpen &&
    next.inWhaleTab === uiState.inWhaleTab &&
    next.hostTheme === uiState.hostTheme &&
    next.unreadBadge === uiState.unreadBadge
  ) {
    return;
  }
  uiState = next;
  for (const fn of uiListeners) fn();
}

function usePluginUiState(): PluginUiState {
  const [snap, setSnap] = useState<PluginUiState>(uiState);
  useEffect(() => {
    const sync = () => setSnap(uiState);
    uiListeners.add(sync);
    return () => {
      uiListeners.delete(sync);
    };
  }, []);
  return snap;
}

/** 单一 Host 命令事件总线（带缓冲：在「对话」Tab 收到或确认的命令，切到「鲸盘」Tab 时 0ms 立即回放生效） */
const bufferedCommands: HostBridgeCommand[] = [];
const commandSubscribers = new Set<(cmd: HostBridgeCommand) => void>();

function dispatchHostCommand(cmd: HostBridgeCommand): void {
  if (commandSubscribers.size === 0) {
    bufferedCommands.push(cmd);
    if (bufferedCommands.length > 40) bufferedCommands.splice(0, bufferedCommands.length - 40);
    return;
  }
  for (const sub of commandSubscribers) sub(cmd);
}

function subscribeHostCommands(handler: (cmd: HostBridgeCommand) => void): () => void {
  commandSubscribers.add(handler);
  if (bufferedCommands.length > 0) {
    const flushed = bufferedCommands.splice(0, bufferedCommands.length);
    for (const cmd of flushed) handler(cmd);
  }
  return () => {
    commandSubscribers.delete(handler);
  };
}

/** 查找当前活跃会话顶部原生 Tab 栏里的「鲸盘」标签按钮 */
function findNativeWhaleTabButton(): HTMLButtonElement | null {
  if (typeof document === 'undefined') return null;
  const tabs = document.querySelectorAll<HTMLButtonElement>('[role="tablist"] button[role="tab"]');
  for (const btn of tabs) {
    if (btn.textContent?.trim() === WHALEDESK_TAB_LABEL) return btn;
  }
  return null;
}

/** 查找会话顶部第一个原生标签按钮（即「对话」Tab） */
function findNativeChatTabButton(): HTMLButtonElement | null {
  if (typeof document === 'undefined') return null;
  const first = document.querySelector<HTMLButtonElement>('[role="tablist"] button[role="tab"]');
  return first ?? null;
}

/** 切回当前会话的原生「对话」Tab */
function switchToNativeChatTab(): void {
  const whaleTab = findNativeWhaleTabButton();
  const chatTab = findNativeChatTabButton();
  if (chatTab && chatTab !== whaleTab) {
    chatTab.click();
  }
}

/** 原地切入鲸盘视图：优先走原生 conversation.view Tab，仅在无会话 Hero 空白页时启用无边框主区平铺 */
function openWhaleDeskNatively(): void {
  const whaleTab = findNativeWhaleTabButton();
  if (whaleTab) {
    setUiState({ heroSurfaceOpen: false });
    if (whaleTab.getAttribute('aria-selected') !== 'true') {
      whaleTab.click();
    }
    return;
  }
  // 当前处于无会话 Hero 欢迎页（官方未渲染 Tab 栏），改为无边框平铺在主内容区，绝不弹浮窗
  setUiState({ heroSurfaceOpen: true });
}

/** 侧边栏入口点击：原地切换「对话 ↔ 鲸盘」 */
function toggleWhaleDeskNatively(): void {
  const whaleTab = findNativeWhaleTabButton();
  if (whaleTab) {
    setUiState({ heroSurfaceOpen: false });
    if (whaleTab.getAttribute('aria-selected') === 'true') {
      const chatTab = findNativeChatTabButton();
      if (chatTab && chatTab !== whaleTab) chatTab.click();
    } else {
      whaleTab.click();
    }
    return;
  }
  setUiState({ heroSurfaceOpen: !uiState.heroSurfaceOpen });
}

/** 鲸鱼品牌极简矢量图标 */
const WhaleIconSvg: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M3 14c1.5-4.5 5.5-7 10-7 3.8 0 6.5 1.8 8 4.5-1.2 2.4-3.8 4.5-7.5 4.5H5.5C4 16 3 15.2 3 14Z" />
    <path d="M18 10c1.2-2.2 2.5-3.2 3.5-3.5-.2 1.8-.8 3.2-1.8 4.2" />
    <circle cx="9.5" cy="11.5" r="1" fill="currentColor" stroke="none" />
    <path d="M2 19c2-1 4-1 6 0s4 1 6 0 4-1 6 0" />
  </svg>
);

/** Shadow DOM 物理隔离承载器（确保 Tailwind v4 样式 100% 锁死在 ShadowRoot 内，document.head 零注入） */
const WhaleDeskShadowMount: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    const hostEl = hostRef.current;
    if (!hostEl) return;
    let shadow = hostEl.shadowRoot;
    if (!shadow && typeof hostEl.attachShadow === 'function') {
      shadow = hostEl.attachShadow({ mode: 'open' });
      const styleEl = document.createElement('style');
      styleEl.textContent = typeof __WHALEDESK_SHADOW_CSS__ === 'string' ? __WHALEDESK_SHADOW_CSS__ : '';
      shadow.appendChild(styleEl);

      const mount = document.createElement('div');
      mount.className = 'whaledesk-plugin-scope';
      mount.style.width = '100%';
      mount.style.height = '100%';
      mount.style.display = 'flex';
      mount.style.flexDirection = 'column';
      shadow.appendChild(mount);
      setPortalTarget(mount);
    } else if (shadow) {
      const existing = shadow.querySelector('.whaledesk-plugin-scope') as HTMLDivElement | null;
      if (existing) setPortalTarget(existing);
    }
  }, []);

  return (
    <div
      ref={hostRef}
      data-whaledesk-shadow-host="true"
      style={{ width: '100%', height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', flex: 1 }}
    >
      {portalTarget
        ? ReactDOM.createPortal(children, portalTarget)
        : typeof window === 'undefined' || typeof HTMLElement === 'undefined'
          ? <div className="whaledesk-plugin-scope" style={{ width: '100%', height: '100%' }}>{children}</div>
          : null}
    </div>
  );
};

/** 1. 原生会话视图标签页组件（挂载于 conversation.view，与「对话 / Trajectory」完全平级！） */
interface WhaleDeskTabViewProps {
  sessionId?: string;
  useSession?: UseHostSessionHook;
  inputActions?: { setDraft?: (text: string) => void };
  sendToCurrentSession?: (text: string, target?: 'current') => boolean | Promise<boolean>;
}

const WhaleDeskConversationTabView: React.FC<WhaleDeskTabViewProps> = ({ sessionId, useSession, inputActions, sendToCurrentSession }) => {
  const { hostTheme } = usePluginUiState();

  useEffect(() => {
    setUiState({ inWhaleTab: true, heroSurfaceOpen: false });
    return () => {
      setUiState({ inWhaleTab: false });
    };
  }, []);

  return (
    <div
      data-conversation-composer-overlay=""
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        width: '100%',
        overflow: 'hidden',
        boxSizing: 'border-box',
        background: 'var(--dsw-alias-bg-base)',
        /* 与官方 TrajectoryView 保持同一协议：为底部共享的 DeepSeek 原生输入框预留高度 */
        paddingBottom: 'calc(var(--dsh-composer-height, 0px) + 6px)',
      }}
    >
      <WhaleDeskShadowMount>
        <WhaleDeskWorkbench
          isHarnessEmbedded
          inConversationTab
          enableHostBridge
          hostTheme={hostTheme}
          hostSessionId={sessionId}
          copilotDock={useSession && <HostSessionDock key={sessionId} sessionId={sessionId} useSession={useSession} onSwitchToHostChat={switchToNativeChatTab} />}
          onSwitchToHostChat={switchToNativeChatTab}
          onSendToHostChat={sendToCurrentSession}
          onFillHostInput={(text) => {
            if (typeof inputActions?.setDraft === 'function') {
              inputActions.setDraft(text);
              return true;
            }
            return false;
          }}
          subscribeHostCommands={subscribeHostCommands}
          onUnreadBadgeChange={(count) => setUiState({ unreadBadge: count })}
        />
      </WhaleDeskShadowMount>
    </div>
  );
};

/** 2. 侧边栏底部原生快捷入口（挂载于 sidebar.footer.action，不弹浮窗，直接原地切「鲸盘 ↔ 对话」） */
const WhaleDeskSidebarTrigger: React.FC<{ wide?: boolean }> = ({ wide = true }) => {
  const { heroSurfaceOpen, inWhaleTab, unreadBadge } = usePluginUiState();
  const active = inWhaleTab || heroSurfaceOpen;
  const reducedMotion = React.useSyncExternalStore(subscribeMotionPreference, prefersReducedMotion, () => true);

  return (
    <button
      type="button"
      title={active ? '切回 DeepSeek 对话视图' : '切入鲸盘 WhaleDesk（A 股 AI 看盘与白话策略）'}
      aria-pressed={active}
      onClick={toggleWhaleDeskNatively}
      style={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: wide ? 'flex-start' : 'center',
        gap: wide ? '8px' : '0px',
        width: wide ? 'calc(100% + 8px)' : '36px',
        height: wide ? '34px' : '36px',
        margin: wide ? '4px -4px 2px' : '4px 0',
        padding: wide ? '6px 10px' : '0px',
        boxSizing: 'border-box',
        border: active ? '1px solid rgba(14, 165, 233, 0.4)' : '1px solid transparent',
        borderRadius: wide ? '12px' : '50%',
        background: active ? 'rgba(14, 165, 233, 0.12)' : 'transparent',
        color: active ? '#0284c7' : 'var(--dsw-alias-label-primary, currentColor)',
        fontFamily: 'inherit',
        fontSize: '14px',
        fontWeight: active ? 600 : 500,
        lineHeight: '22px',
        cursor: 'pointer',
        transition: reducedMotion ? 'none' : `background-color 160ms ${sidebarEasing}, border-color 160ms ${sidebarEasing}, color 160ms ${sidebarEasing}`,
      }}
    >
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '20px',
          height: '20px',
          borderRadius: '6px',
          background: '#0284c7',
          color: '#ffffff',
          flexShrink: 0,
        }}
      >
        <WhaleIconSvg size={13} />
      </span>
      {wide && (
        <span
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
            textAlign: 'left',
          }}
        >
          鲸盘 · AI金融
        </span>
      )}
      {unreadBadge > 0 && (
        <span
          style={{
            position: wide ? 'static' : 'absolute',
            top: wide ? undefined : '2px',
            right: wide ? undefined : '2px',
            minWidth: '16px',
            height: '16px',
            boxSizing: 'border-box',
            width: wide ? undefined : '16px',
            padding: wide ? '0 4px' : 0,
            whiteSpace: 'nowrap',
            borderRadius: '9999px',
            background: '#be123c',
            color: '#ffffff',
            fontSize: !wide && unreadBadge > 99 ? '8px' : '10px',
            fontFamily: 'Arial, sans-serif',
            letterSpacing: 'normal',
            fontWeight: 700,
            lineHeight: '16px',
            textAlign: 'center',
            flexShrink: 0,
          }}
        >
          {unreadBadge > 99 ? '99+' : unreadBadge}
        </span>
      )}
      {wide && active && unreadBadge === 0 && (
        <span
          style={{
            width: '6px',
            height: '6px',
            borderRadius: '9999px',
            background: '#10b981',
            flexShrink: 0,
          }}
        />
      )}
    </button>
  );
};

/**
 * 3. 空白 Hero 页主区无边框平铺承载（仅当用户尚未进入会话、顶部尚无原生 Tab 栏时使用）
 *    - 实时紧贴左侧 DeepSeek 原生 sidebar 右边界（零圆角、零重阴影、零弹窗感，100% 露出左侧边栏！）
 *    - 用户点击左侧任意历史会话进入会话后自动让位给原生 conversation.view Tab
 */
const WhaleDeskHeroSurface: React.FC<{ onSendToHostChat?: (text: string, target?: 'current') => boolean | Promise<boolean> }> = ({ onSendToHostChat }) => {
  const { heroSurfaceOpen, hostTheme } = usePluginUiState();
  const [sidebarWidth, setSidebarWidth] = useState(280);
  const surface = useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    const layer = surface.current;
    if (!heroSurfaceOpen || !layer?.animate || prefersReducedMotion()) return;
    const easing = getComputedStyle(layer).getPropertyValue('--wd-ease-standard').trim() || standardEasing;
    const entrance = layer.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing });
    const unsubscribe = subscribeMotionPreference(() => {
      if (prefersReducedMotion()) entrance.cancel();
    });
    return () => {
      entrance.cancel();
      unsubscribe();
    };
  }, [heroSurfaceOpen]);

  useEffect(() => {
    if (!heroSurfaceOpen || typeof document === 'undefined') return;
    const measure = () => {
      const sidebarSlot =
        document.querySelector<HTMLElement>('[data-slot="sidebar"]') ??
        document.querySelector<HTMLElement>('aside');
      if (sidebarSlot) {
        const rect = sidebarSlot.getBoundingClientRect();
        if (rect.width >= 48 && rect.width <= 460) {
          setSidebarWidth(Math.round(rect.right));
        }
      }
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    const target = document.querySelector<HTMLElement>('[data-slot="sidebar"]');
    if (ro && target) ro.observe(target);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [heroSurfaceOpen]);

  // Esc 返回空白 Hero 对话页（排除输入控件与富文本）
  useEffect(() => {
    if (!heroSurfaceOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key !== 'Escape') return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const topTarget = (path[0] ?? document.activeElement) as HTMLElement | null;
      const tag = (topTarget?.tagName ?? '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || topTarget?.isContentEditable) return;
      setUiState({ heroSurfaceOpen: false });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [heroSurfaceOpen]);

  if (!heroSurfaceOpen) return null;

  return (
    <div
      ref={surface}
      data-whaledesk-hero-surface="true"
      style={{
        position: 'fixed',
        top: 0,
        right: 0,
        bottom: 0,
        left: `${sidebarWidth}px`,
        zIndex: 18,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--dsw-alias-bg-base)',
        borderLeft: '1px solid var(--dsw-alias-border-l1, rgba(148,163,184,0.2))',
        pointerEvents: 'auto',
      }}
    >
      <WhaleDeskShadowMount>
        <WhaleDeskWorkbench
          isHarnessEmbedded
          enableHostBridge
          hostTheme={hostTheme}
          onExitHeroSurface={() => setUiState({ heroSurfaceOpen: false })}
          onSendToHostChat={onSendToHostChat}
          subscribeHostCommands={subscribeHostCommands}
          onUnreadBadgeChange={(count) => setUiState({ unreadBadge: count })}
        />
      </WhaleDeskShadowMount>
    </div>
  );
};

/** DeepSeek Harness Client 插件入口 */
export function apply(ctx: any): void {
  // 1. 实时同步 DeepSeek 宿主深浅色外观（ctx.theme）
  const syncTheme = () => {
    const scheme = ctx.get?.('theme')?.getTheme?.()?.active?.colorScheme;
    if (scheme === 'dark' || scheme === 'light') {
      setUiState({ hostTheme: scheme });
    }
  };
  syncTheme();
  if (typeof ctx.effect === 'function' && typeof ctx.on === 'function') {
    ctx.effect(() => {
      const off = ctx.on('theme/change', (snapshot: any) => {
        const scheme = snapshot?.active?.colorScheme;
        if (scheme === 'dark' || scheme === 'light') {
          setUiState({ hostTheme: scheme });
        }
      });
      return () => {
        if (typeof off === 'function') off();
      };
    }, 'whaledesk: theme sync');
  }

  // 2. 监听宿主会话切换：用户从左侧点选任意活跃会话时，自动收起 Hero 平铺层并平滑交接给原生 Tab
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const sessions = ctx.get?.('sessions');
      const listStore = sessions?.list ?? sessions?.store ?? sessions;
      if (typeof listStore?.subscribe !== 'function') return () => {};
      let lastCurrent = listStore.getSnapshot?.()?.current;
      return listStore.subscribe(() => {
        const snap = listStore.getSnapshot?.();
        if (snap && snap.current !== lastCurrent) {
          lastCurrent = snap.current;
          if (uiState.heroSurfaceOpen) {
            setUiState({ heroSurfaceOpen: false });
          }
        }
      });
    }, 'whaledesk: session switch listener');
  }

  // 3. 向指定或当前活跃的 DeepSeek 主对话发消息（返回 boolean，无活跃会话时不吞字）
  const sendToSession = async (explicitSessionId: string | undefined, text: string, target?: 'current'): Promise<boolean> => {
    try {
      const sessions = ctx.get?.('sessions');
      if(!sessions?.using)return false;
      // A standalone chart must never inject research into an unrelated active chat.
      let targetId = explicitSessionId;
      if (!targetId && target === 'current') {
        const current = (sessions.list ?? sessions.store ?? sessions).getSnapshot?.()?.current;
        targetId = typeof current === 'string' ? current : current?.id;
        if (!targetId) return false;
      }
      targetId ||= await sessions.create({});
      const result=await sessions.using(targetId,{source:target === 'current' ? 'whaledesk-briefing' : 'whaledesk-chart'},(ref:any)=>
        ref.binding.session.prompt([{type:'text',text}],'queue'));
      return result?.ok===true;
    } catch {
      return false;
    }
  };

  // 4. 单一 POST 命令轮询总线（受 Cordis effect 管理，绝不产生双轮询竞态）
  const startPolling = () => {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return () => {};
    let alive = true;
    const controller = new AbortController();
    const sentSnapshots = new Set<string>();
    const storageKey = 'whaledesk:scheduled-briefing-session-id';
    let dedicatedId: string | null = null;
    let delivery = Promise.resolve();
    try { dedicatedId = window.localStorage.getItem(storageKey); } catch { /* 存储受限时仅复用内存 ID */ }
    async function sendToScheduledSession(text: string) {
      const sessions = ctx.get?.('sessions');
      if (!sessions?.using || !alive) return false;
      const isCurrent = (id: string) => {
        const current = (sessions.list ?? sessions.store ?? sessions).getSnapshot?.()?.current;
        return id === (typeof current === 'string' ? current : current?.id);
      };
      async function send(id: string) {
        if (!alive || isCurrent(id)) return false;
        let accepted = false;
        try {
          await sessions.using(id, { source: 'whaledesk-briefing-schedule' }, async (ref: any) => {
            if (!alive || isCurrent(id)) throw Error('专用会话已切到前台');
            const receipt = await ref.binding.session.prompt([{ type: 'text', text }], 'queue');
            accepted = receipt !== false && receipt?.ok !== false;
            return receipt;
          });
        } catch { /* 已入队的 prompt 不因 using 释放绑定失败而再发一次 */ }
        return accepted;
      }
      if (dedicatedId && await send(dedicatedId)) return true;
      if (!alive) return false;
      const created = await sessions.create({});
      const id = typeof created === 'string' ? created : created?.id;
      if (!alive || typeof id !== 'string' || !id || isCurrent(id)) return false;
      dedicatedId = id;
      try { window.localStorage.setItem(storageKey, id); } catch { /* 仍可使用内存会话 */ }
      return send(id);
    }
    const poll = async () => {
      try {
        const resp = await fetch('/whaledesk-api/commands/consume', { method: 'POST', signal: controller.signal });
        if (!resp.ok || !alive) return;
        const data = (await resp.json()) as { commands?: (Omit<HostBridgeCommand, 'kind' | 'directAction'> &
          { kind: string; directAction?: Record<string, unknown> })[] };
        const cmds = data.commands ?? [];
        if (!alive || cmds.length === 0) return;

        let shouldFocusWhaleView = false;
        for (const cmd of cmds) {
          if (cmd.kind === 'run_scheduled_briefing') {
            const { snapshotId, prompt } = cmd.directAction ?? {};
            if (typeof snapshotId !== 'string' || typeof prompt !== 'string' || sentSnapshots.has(snapshotId)) continue;
            sentSnapshots.add(snapshotId);
            dispatchHostCommand({ id: cmd.id, kind: 'briefing_updated', silent: true });
            delivery = delivery.then(async () => {
              if (!alive) return;
              const sent = await sendToScheduledSession(prompt).catch(() => false);
              if (!sent && alive) await fetch('/whaledesk-api/briefing/schedule/delivery-error', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ snapshotId }),
                signal: controller.signal,
              });
            }).catch(() => {});
          } else if (cmd.kind === 'open_panel') {
            shouldFocusWhaleView = true;
          } else if (cmd.kind === 'direct_action' || cmd.kind === 'proposal' || cmd.kind === 'briefing_updated') {
            dispatchHostCommand(cmd as HostBridgeCommand);
          }
        }
        // 仅当 Host 显式执行看图/画箱体/定位公告等盘面动作时，原地切入原生「鲸盘」Tab（绝不弹窗口）
        if (shouldFocusWhaleView) {
          openWhaleDeskNatively();
        }
      } catch {
        // 独立预览或离线静默忽略
      }
    };
    const timer = window.setInterval(poll, 1200);
    return () => {
      alive = false;
      controller.abort();
      sentSnapshots.clear();
      window.clearInterval(timer);
      bufferedCommands.splice(0, bufferedCommands.length);
      uiState = { heroSurfaceOpen: false, inWhaleTab: false, hostTheme: 'light', unreadBadge: 0 };
    };
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(startPolling, 'whaledesk: single command poller');
  }

  // 5. 【核心原生能力 A】注册到会话顶部原生视图 Tab 环（conversation.view，与「对话 / Trajectory」平级！）
  ctx.slots.inject('conversation.view', () =>
    ctx.slots.register(
      {
        name: 'conversation.view',
        id: 'whaledesk',
        order: 20,
        label: () => WHALEDESK_TAB_LABEL,
        inject: (sessionId?: string) => ({
          sendToCurrentSession: (text: string, target?: 'current') => sendToSession(sessionId, text, target),
        }),
      },
      WhaleDeskConversationTabView,
    ),
  );

  // 6. 注册原生对话流工具卡片
  const WHALE_TOOL_NAMES = [
    'whaledesk_get_screen_context',
    'whaledesk_query_stock',
    'whaledesk_control_view',
    'whaledesk_screen_and_backtest',
    'whaledesk_propose_mutation',
    'whaledesk_chart_research',
    'whaledesk_valuation',
    'whaledesk_hithink',
    'whaledesk_daily_briefing',
  ] as const;

  const toolCardInject = () => ({
    onOpenWhaleDesk: (action?: DirectHarnessAction) => {
      if (action) {
        dispatchHostCommand({
          id: `card-act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: 'direct_action',
          directAction: action,
        });
      }
      openWhaleDeskNatively();
    },
    onConfirmProposal: (proposal: PendingProposal) => {
      dispatchHostCommand({
        id: `card-confirm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'apply_confirmed_proposal',
        proposal,
      });
      // 就地确认后原地切到「鲸盘」视图立刻落盘并展示结果
      openWhaleDeskNatively();
    },
  });

  for (const key of WHALE_TOOL_NAMES) {
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register(
        {
          name: 'tool.call.toolview',
          key,
          inject: toolCardInject,
        },
        WhaleDeskInlineToolCard,
      ),
    );
  }

  // 7. 【核心原生能力 C】侧边栏底部快捷入口（原地切「鲸盘 ↔ 对话」，带未读角标）
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register(
      {
        name: 'sidebar.footer.action',
        id: 'whaledesk-trigger',
        order: 15,
      },
      WhaleDeskSidebarTrigger,
    ),
  );

  // 8. 空白 Hero 欢迎页兜底无边框主区平铺层（紧贴左栏，不挡侧栏、零浮窗感、进入会话后自动隐退）
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'whaledesk-hero-surface',
        order: 30,
        inject: () => ({
          onSendToHostChat: (text: string, target?: 'current') => sendToSession(undefined, text, target),
        }),
      },
      WhaleDeskHeroSurface,
    ),
  );
}
