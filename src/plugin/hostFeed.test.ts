import { describe, expect, it } from 'vitest';
import { describeHostToolCall, selectLatestHostTurnFeed } from './hostFeed';

describe('hostFeed 宿主会话实时投影', () => {
  it('空白且未运行的会话返回 null（静默态）', () => {
    expect(selectLatestHostTurnFeed({ running: false, nodes: [], partial: null, runningCalls: [] })).toBeNull();
  });

  it('用户刚发送提问、模型思考中时立即输出 0ms 状态条文案', () => {
    const feed = selectLatestHostTurnFeed({
      running: true,
      nodes: [
        { kind: 'user', seq: 10, content: [{ type: 'text', text: '看看宁德时代最近的箱体' }] },
      ],
      partial: { blocks: [{ kind: 'reasoning', text: '先读取盘面上下文' }] },
      runningCalls: [],
    });
    expect(feed).not.toBeNull();
    expect(feed?.turnKey).toBe('u-10');
    expect(feed?.running).toBe(true);
    expect(feed?.isReasoning).toBe(true);
    expect(feed?.liveStatusText).toBe('DeepSeek 思考中…');
    expect(feed?.userText).toBe('看看宁德时代最近的箱体');
  });

  it('仅提取最新一轮，并合并已完成工具回执、运行中工具与流式 partial 文本', () => {
    const feed = selectLatestHostTurnFeed({
      running: true,
      nodes: [
        { kind: 'user', seq: 1, content: [{ type: 'text', text: '旧问题' }] },
        { kind: 'assistant', seq: 2, blocks: [{ kind: 'text', text: '旧回答' }] },
        { kind: 'user', seq: 5, content: [{ type: 'text', text: '帮我查华能国际并画箱体' }] },
        {
          kind: 'tool-result',
          seq: 6,
          callId: 'c1',
          call: { name: 'whaledesk_query_stock', argsRaw: JSON.stringify({ query: '华能国际' }) },
          content: [{ type: 'text', text: JSON.stringify({ found: true, source: 'tencent', name: '华能国际', quote: { latestPrice: 8.25, changePct: 1.35 } }) }],
          isError: false,
        },
      ],
      runningCalls: [
        { callId: 'c2', name: 'whaledesk_control_view', argsRaw: JSON.stringify({ action: 'draw_box' }) },
      ],
      partial: {
        blocks: [{ kind: 'text', text: '华能国际目前处于 50 日箱体中轨附近。' }],
      },
    });

    expect(feed?.turnKey).toBe('u-5');
    expect(feed?.userText).toBe('帮我查华能国际并画箱体');
    expect(feed?.assistantText).toBe('华能国际目前处于 50 日箱体中轨附近。');
    expect(feed?.tools).toHaveLength(2);
    expect(feed?.tools[0]).toMatchObject({
      callId: 'c1',
      status: 'done',
      summary: '华能国际 ¥8.25 (+1.35%)',
    });
    expect(feed?.tools[1]).toMatchObject({
      callId: 'c2',
      status: 'running',
      label: '正在联动鲸盘盘面视图…',
    });
    expect(feed?.liveStatusText).toBe('正在联动鲸盘盘面视图…');
  });

  it('捕获 promptError 与工具中文描述', () => {
    expect(describeHostToolCall('whaledesk_valuation', JSON.stringify({ code: '601138' }), true)).toBe('正在查询 601138 估值分位…');
    const feed = selectLatestHostTurnFeed({
      running: false,
      nodes: [{ kind: 'user', seq: 9, content: [{ type: 'text', text: '测试报错' }] }],
      promptError: { op: 'send', error: { message: '网络连接中断' } },
    });
    expect(feed?.errorText).toBe('网络连接中断');
    expect(feed?.liveStatusText).toBe('提示：网络连接中断');
  });
});
