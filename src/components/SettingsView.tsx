import { DailyCacheControl } from './DailyCacheControl';
import React, { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { HithinkSource } from './HithinkSource';
import { isSafeApiBaseUrl } from '../harness/agentEngine';
import { useBriefingSchedule, useWorkbench } from '../store/useWorkbenchStore';
import { BRIEFING_SCHEDULE_SLOTS, defaultBriefingScheduleConfig } from '../data/dailyBriefingTypes';

const segmentActive = 'border-[1.5px] border-(--wd-ink) bg-(--wd-surface-active) font-semibold text-(--wd-ink)';
const segmentInactive = 'border border-(--wd-border-strong) bg-(--wd-panel) font-medium text-(--wd-body) hover:bg-(--wd-hover) hover:text-(--wd-ink)';

function BriefingScheduleSettings({ embedded }: { embedded: boolean }) {
  const { status, saving, update, error } = useBriefingSchedule();
  const config = status?.schedule.config ?? defaultBriefingScheduleConfig();
  const disabled = !embedded || saving || !status;
  return <fieldset disabled={disabled} aria-busy={saving} className="m-0 min-w-0 border-0 py-3 text-(--wd-body)">
    <legend className="sr-only">AI 每日精选定时任务</legend>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-[13px] font-semibold text-(--wd-ink)">AI 每日精选定时任务</h3>
      <label className="flex items-center gap-2"><input type="checkbox" checked={config.enabled}
        onChange={e => void update({ enabled: e.target.checked })} />启用自动筛选</label>
    </div>
    <div className="my-3 flex flex-wrap gap-2">
      {BRIEFING_SCHEDULE_SLOTS.map(({ slot, label, time }) => {
        const selected = config.slots.includes(slot);
        return <button key={slot} type="button" aria-pressed={selected}
          className={`wd-pressable rounded-full border px-3 py-1 ${selected
            ? 'border-(--wd-ink) bg-(--wd-ink) font-semibold text-(--wd-panel)'
            : 'border-(--wd-border-strong) bg-(--wd-panel) text-(--wd-body)'}`}
          onClick={() => void update({ slots: selected ? config.slots.filter(s => s !== slot) : [...config.slots, slot] })}>
          {label} {time}
        </button>;
      })}
    </div>
    <label className="flex items-center gap-2"><input type="checkbox" checked={config.catchUpMissed}
      onChange={e => void update({ catchUpMissed: e.target.checked })} />
      错过档位时打开即补跑{config.skipWeekends && '（自动跳过周末）'}
    </label>
    <div className="mt-3 space-y-1 leading-relaxed">
      {embedded ? <>
        <p>下次预计触发：{status?.nextRun?.displayText ?? (!status ? '等待读取配置' : config.enabled ? '未选档位' : '已关闭')}</p>
        <p>上次运行：{status?.schedule.lastRunAt && new Date(status.schedule.lastRunAt).toLocaleString('zh-CN', {
          timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) + ' · '}
          {status?.schedule.lastMessage ?? (status ? '尚无运行记录' : '等待读取记录')}</p>
      </> : <p>在 DeepSeek 客户端打开鲸盘后，定时任务会按以下设置运行。</p>}
      <p>DeepSeek 在独立后台会话中筛选，不打扰当前对话。没有可用素材或盘面无更新时自动跳过，节省 Token。</p>
      {error && <p role="status" className="wd-enter-fade font-semibold text-(--wd-ink)">{error}</p>}
    </div>
  </fieldset>;
}

export const SettingsView: React.FC = () => {
  const { settings, updateSettings, resetDemoData, isHarnessEmbedded } = useWorkbench();
  const [confirmingReset, setConfirmingReset] = useState(false);

  const [capitalDraft, setCapitalDraft] = useState(String(settings.defaultInitialCapital));
  const [posPctDraft, setPosPctDraft] = useState(String(settings.defaultPositionSizePct));

  useEffect(() => {
    setCapitalDraft(String(settings.defaultInitialCapital));
  }, [settings.defaultInitialCapital]);

  useEffect(() => {
    setPosPctDraft(String(settings.defaultPositionSizePct));
  }, [settings.defaultPositionSizePct]);

  const commitCapitalDraft = () => {
    const parsed = Number(capitalDraft);
    const safe = Number.isFinite(parsed) && parsed > 0 ? Math.max(10000, Math.min(100_000_000, Math.round(parsed))) : 100000;
    updateSettings({ defaultInitialCapital: safe });
    setCapitalDraft(String(safe));
  };

  const commitPosPctDraft = () => {
    const parsed = Number(posPctDraft);
    const safe = Number.isFinite(parsed) && parsed > 0 ? Math.max(5, Math.min(100, Math.round(parsed))) : 20;
    updateSettings({ defaultPositionSizePct: safe });
    setPosPctDraft(String(safe));
  };

  const hostSource = isHarnessEmbedded ? '已配置' : '在 DeepSeek 客户端自动启用';
  const dataSources = [
    { name: '腾讯行情', status: '已配置', description: '提供个股行情和日 K。行情中断时标明缓存日期或提示缺数。' },
    { name: '巨潮资讯', status: hostSource, description: '按证券查询最新公告、年度报告和 PDF 原文。' },
    { name: '东方财富财务与估值', status: hostSource, description: '可查财报披露日期、每日估值和所属行业。' },
    { name: '机构一致预期', status: '已配置', description: '东方财富券商一致预期与目标价，股息率按已实施现金分红计算。' },
    { name: '回测边界', status: '严格口径', description: '只用真实行情，缺少日 K 和停牌的日期会分别列出。' },
  ];

  const baseUrlUnsafe = Boolean(settings.deepseekBaseUrl.trim()) && !isSafeApiBaseUrl(settings.deepseekBaseUrl);

  return (
    <div className="h-full overflow-y-auto bg-[#0b0f16]">
      <div className="mx-auto max-w-4xl divide-y divide-slate-800/60">
        <section className="px-6 py-5">
          <h2 className="mt-0 mb-3 text-[13px] font-semibold text-(--wd-ink)">数据源状态</h2>
          <div className="wd-hairline-grid-wrap border border-slate-800/60">
            <div className="grid auto-rows-fr grid-cols-1 wd-hairline-grid wd-source-grid sm:grid-cols-2 lg:grid-cols-3">
              {isHarnessEmbedded && <DailyCacheControl />}
              <HithinkSource embedded={isHarnessEmbedded} />
              {dataSources.map(({ name, status, description }) => (
                <div key={name} className="flex min-w-0 flex-col gap-1.5 bg-[#0e1624] px-4 py-3 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                    <span className="whitespace-nowrap font-medium text-slate-100">{name}</span>
                    <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#0a101b] px-2 py-0.5 text-[11px] text-slate-400">
                      <span aria-hidden="true" className={`size-[6px] shrink-0 rounded-full ${status === '已配置' ? 'bg-sky-400' : 'bg-neutral-500'}`} />
                      {status}
                    </span>
                  </div>
                  <div className="text-[11px] leading-relaxed text-slate-500">{description}</div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* 2. 模拟盘默认参数与外观偏好 */}
        <section className="grid grid-cols-1 gap-6 px-6 py-5 lg:grid-cols-2">
          <div>
            <h2 className="mt-0 mb-3 text-[13px] font-semibold text-(--wd-ink)">模拟盘与界面偏好</h2>
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <label className="block">
                  <span className="text-[11px] text-slate-400">新策略默认虚拟本金</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={capitalDraft}
                    onChange={(e) => setCapitalDraft(e.target.value.replace(/[^\d]/g, ''))}
                    onBlur={commitCapitalDraft}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || (e as unknown as { isComposing?: boolean }).isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitCapitalDraft();
                      }
                    }}
                    className="mt-1 w-full rounded-md border border-(--wd-border-strong) bg-(--wd-panel) px-2.5 py-1.5 tabular-nums text-slate-100 focus-visible:outline-1 focus-visible:outline-(--wd-ink)"
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] text-slate-400">单只默认仓位 (%)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={posPctDraft}
                    onChange={(e) => setPosPctDraft(e.target.value.replace(/[^\d]/g, ''))}
                    onBlur={commitPosPctDraft}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || (e as unknown as { isComposing?: boolean }).isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitPosPctDraft();
                      }
                    }}
                    className="mt-1 w-full rounded-md border border-(--wd-border-strong) bg-(--wd-panel) px-2.5 py-1.5 tabular-nums text-slate-100 focus-visible:outline-1 focus-visible:outline-(--wd-ink)"
                  />
                </label>
              </div>

              <div className="divide-y divide-slate-800/50 border-t border-slate-800/50">
                <label className="flex items-center justify-between py-2.5 text-slate-300">
                  <span>模拟与回测计入佣金（最低5元）及印花税</span>
                  <input
                    type="checkbox"
                    checked={settings.enableFees}
                    onChange={(e) => updateSettings({ enableFees: e.target.checked })}
                  />
                </label>

                <div className="flex items-center justify-between py-2.5 text-slate-300">
                  <span>工作台外观主题</span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      aria-pressed={settings.theme === 'dark'}
                      onClick={() => updateSettings({ theme: 'dark' })}
                      className={`wd-pressable rounded-md px-2 py-0.5 text-[11px] ${
                        settings.theme === 'dark' ? segmentActive : segmentInactive
                      }`}
                    >
                      深海暗色
                    </button>
                    <button
                      type="button"
                      aria-pressed={settings.theme === 'light'}
                      onClick={() => updateSettings({ theme: 'light' })}
                      className={`wd-pressable rounded-md px-2 py-0.5 text-[11px] ${
                        settings.theme === 'light' ? segmentActive : segmentInactive
                      }`}
                    >
                      晴空浅色
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between py-2.5 text-slate-300">
                  <span>涨跌配色</span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      aria-pressed={settings.colorScheme === 'cn'}
                      onClick={() => updateSettings({ colorScheme: 'cn' })}
                      className={`wd-pressable rounded-md px-2 py-0.5 text-[11px] ${
                        settings.colorScheme === 'cn' ? segmentActive : segmentInactive
                      }`}
                    >
                      红涨绿跌
                    </button>
                    <button
                      type="button"
                      aria-pressed={settings.colorScheme === 'intl'}
                      onClick={() => updateSettings({ colorScheme: 'intl' })}
                      className={`wd-pressable rounded-md px-2 py-0.5 text-[11px] ${
                        settings.colorScheme === 'intl' ? segmentActive : segmentInactive
                      }`}
                    >
                      绿涨红跌
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div>
            <h2 className="mt-0 mb-3 text-[13px] font-semibold text-(--wd-ink)">提醒与后台盯盘</h2>
            <div className="divide-y divide-slate-800/50 border-t border-slate-800/50 text-xs text-slate-300">
              <label className="flex items-center justify-between py-2.5">
                <span>插件内信号即时提醒</span>
                <input
                  type="checkbox"
                  checked={settings.notifyInApp}
                  onChange={(e) => updateSettings({ notifyInApp: e.target.checked })}
                />
              </label>
              <label className="flex items-center justify-between py-2.5">
                <span>同步推送到宿主侧栏角标</span>
                <input
                  type="checkbox"
                  checked={settings.notifyHarness}
                  onChange={(e) => updateSettings({ notifyHarness: e.target.checked })}
                />
              </label>
              <label className="flex items-center justify-between py-2.5">
                <span>静默免打扰（仅提醒紧急信号，屏蔽普通扫盘提示）</span>
                <input
                  type="checkbox"
                  checked={settings.quietHoursEnabled}
                  onChange={(e) => updateSettings({ quietHoursEnabled: e.target.checked })}
                />
              </label>
              <BriefingScheduleSettings embedded={isHarnessEmbedded} />
            </div>
          </div>
        </section>

        {/* 3. API 直连（可选，仅会话内生效） */}
        <section className="px-6 py-5">
          <details open={!isHarnessEmbedded}>
            <summary className="cursor-pointer text-[13px] font-semibold text-(--wd-ink)">
              {isHarnessEmbedded ? 'DeepSeek API 直连（当前已直连 DeepSeek 宿主，无需单独配置 API Key）' : 'DeepSeek API 直连（可选 · 仅存当前会话）'}
            </summary>
          <div className="mt-3 grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
            <label className="block">
              <span className="text-[11px] text-slate-400">API Key</span>
              <input
                type="password"
                value={settings.deepseekApiKey}
                onChange={(e) => updateSettings({ deepseekApiKey: e.target.value })}
                placeholder="sk-..."
                className="mt-1 w-full rounded-md border border-(--wd-border-strong) bg-(--wd-panel) px-2.5 py-1.5 text-slate-100 placeholder-slate-500 focus-visible:outline-1 focus-visible:outline-(--wd-ink)"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-400">Base URL</span>
              <input
                type="text"
                value={settings.deepseekBaseUrl}
                onChange={(e) => updateSettings({ deepseekBaseUrl: e.target.value })}
                className={`mt-1 w-full rounded-md border bg-(--wd-panel) px-2.5 py-1.5 text-slate-100 ${
                  baseUrlUnsafe ? 'border-rose-500 focus-visible:outline-1 focus-visible:outline-rose-500' : 'border-(--wd-border-strong) focus-visible:outline-1 focus-visible:outline-(--wd-ink)'
                }`}
              />
              {baseUrlUnsafe && (
                <span className="wd-enter-fade mt-0.5 block text-[10px] text-rose-400">仅允许 https:// 或 localhost</span>
              )}
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-400">模型</span>
              <input
                type="text"
                value={settings.deepseekModel}
                onChange={(e) => updateSettings({ deepseekModel: e.target.value })}
                className="mt-1 w-full rounded-md border border-(--wd-border-strong) bg-(--wd-panel) px-2.5 py-1.5 text-slate-100 focus-visible:outline-1 focus-visible:outline-(--wd-ink)"
              />
            </label>
          </div>
          </details>
        </section>

        {/* 4. 底部重置与合规声明 */}
        <section className="flex flex-wrap items-center justify-between gap-3 px-6 py-5 text-xs">
          <span className="text-[11px] text-slate-500">
            仅供个人金融研究与模拟盘验证，不构成投资建议，不执行实盘委托。
          </span>
          {confirmingReset ? (
            <div className="wd-enter-fade flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-rose-400">将重置自选分组、图表标注、复盘笔记、自建策略、回测结果、模拟盘记录、工作台对话与个人设置（API Key 保留）。确定清空吗？</span>
              <button
                type="button"
                onClick={() => {
                  resetDemoData();
                  setConfirmingReset(false);
                }}
                className="wd-pressable rounded-md bg-rose-500 px-2.5 py-1 text-xs font-semibold text-white"
              >
                确认清空
              </button>
              <button
                type="button"
                onClick={() => setConfirmingReset(false)}
                className="wd-pressable rounded-md border border-slate-800 px-2 py-1 text-xs text-slate-400"
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmingReset(true)}
              className="wd-pressable inline-flex items-center gap-1 rounded-md border border-slate-800/80 px-2.5 py-1 text-xs text-slate-400 hover:border-rose-500/40 hover:text-rose-400"
            >
              <RotateCcw className="h-3 w-3" /> 清空本地数据并恢复默认
            </button>
          )}
        </section>
      </div>
    </div>
  );
};
