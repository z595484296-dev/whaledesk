<p align="center">
  <img src="./docs/assets/hero-banner.jpg" alt="鲸盘 WhaleDesk — 全 A 开源 AI 投研工作台" width="100%" />
</p>

<h1 align="center">鲸盘 WhaleDesk</h1>

<p align="center">
  <b>开源 A 股全市场 AI 投研、白话策略工坊与 DeepSeek Harness 原生双端插件</b>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-0ea5e9?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-22c55e?style=flat-square" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178c6?style=flat-square" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Tests-196%20Passed-10b981?style=flat-square" alt="Tests 196 Passed" />
  <img src="https://img.shields.io/badge/A--Share%20Cache-5%2C200%2B%20Stocks-f59e0b?style=flat-square" alt="5200+ A-Shares" />
  <img src="https://img.shields.io/badge/Demo%20Data-Zero%20Fake%20Data-ef4444?style=flat-square" alt="Zero Demo Data" />
</p>

---

> **拒绝满屏广告、拒绝演示假数据、拒绝满嘴套话。**  
> **鲸盘 WhaleDesk** 将 **5,200+ 只沪深全 A 本地增量日 K 库**、**真实 TTM 股息率与券商一致预期**、**无未来函数按日盯市回测**、**严格 T+1 模拟盘** 与 **DeepSeek 盘面读屏副驾** 融为一体——既可作为 **DeepSeek Harness 原生插件（`@local/dsh-whaledesk`）** 零污染内嵌会话，也可通过 `npm run dev` 独立运行于浏览器。

---

## 视觉亮点一览

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="./docs/assets/funnel-5223.jpg" alt="全市场 5,223 只 A 股秒级筛选漏斗" width="92%" />
      <br />
      <b>全 A 5,200+ 秒级本地漏斗选股</b>
      <br />
      <sub>32 分片原子落盘 · 纯形态 ~2.9 秒 · 含股息与一致预期 ~5.6 秒</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="./docs/assets/copilot-box.jpg" alt="大白话对话与 AI 盘面副驾画箱体" width="92%" />
      <br />
      <b>说大白话建策略 · AI 读屏直接画箱体</b>
      <br />
      <sub>零广告清爽盘面 · 可视化条件积木 · 看图直接操作 / 改策略先确认</sub>
    </td>
  </tr>
</table>

---

## 实测性能基线（真实全 A 数据）

| 能力场景 | 覆盖规模 | 实测表现 |
| :--- | :--- | :--- |
| **全 A 10 年日 K 冷启动（Parquet 流式）** | 5,223 只沪深 A 股（1,042 万行） | 纯 JS `hyparquet` 流式解析，零 OOM，32 分片原子落盘 |
| **每日收盘全市场增量同步** | 5,220+ 只（`0.99 MB` 近 10 日包） | **~8.4 秒**更新全市场最新交易日与分红除权流 |
| **全 A 本地库箱体形态扫描** | 5,223 只（满 520 根有效日 K） | **~2.9 秒**完成全市场计算并返回完整漏斗 |
| **全 A 形态 + 财报 + 股息率 + 一致预期** | 5,223 只全链路联动 | **~5.6 秒**完成基本面与形态联合筛选 |
| **免 Key 自动降级模式** | 240 全 A 绩优 + 60 红利蓝筹 | 腾讯新版 + 新浪异构容灾 + 批量快照 **0.35 秒**增量 |
| **自动化验证覆盖** | 金融引擎 + 缓存 + 交互 + 插件纯度 | **21 个测试文件 / 196 项单测全部通过** |

---

## 系统与多源容灾架构

```mermaid
flowchart TB
  subgraph Sources["真实公开金融数据源（零演示样本）"]
    S1["同花顺扶摇 API（可选 Key）<br/>10年全A Parquet / 10日增量 / 除权流 / 广度"]
    S2["免 Key 多源行情容灾<br/>腾讯新版 proxy.finance.qq.com → 新浪 → 批量快照"]
    S3["东方财富 DataCenter<br/>最新财报 / 每日估值 / 分红送转 / 券商一致预期与行业"]
    S4["巨潮资讯<br/>公司公告 / 年报 / 业绩预告 PDF 原文"]
  end

  subgraph Host["Node.js Host 插件 (lib/host.js · /whaledesk-api)"]
    C1["全 A 本地增量引擎 (~/.whaledesk/daily-cache-v2)<br/>hyparquet ZSTD 流式解析 · 32 分片原子写入"]
    C2["真实基本面聚合引擎<br/>TTM 股息率 · EPS 一致预期 · 目标价 · 行业/概念"]
    C3["金融核心引擎<br/>箱体筛选 · 按日盯市无未来函数回测 · 严格 T+1 模拟盘"]
    C4["9 个 DeepSeek 原生工具 (whaledesk_*)<br/>分页面实时读屏 · AI 每日精选调度"]
  end

  subgraph Client["Shadow DOM 零污染前端 (lib/client.js)"]
    U1["行情盘面 (klinecharts + AI 箱体标注图层)"]
    U2["白话策略工坊 (5 档候选池 + 可视化积木漏斗)"]
    U3["模拟盘独立账本与自动扫盘值守"]
    U4["底部盘面副驾浮卡 (HostSessionDock 订阅隔离)"]
  end

  S1 --> C1
  S2 --> C1
  S1 --> C2
  S3 --> C2
  S4 --> C4
  C1 --> C3
  C2 --> C3
  C3 --> U1
  C3 --> U2
  C3 --> U3
  C4 --> U4
```

---

## 核心特性详解

### 1. 全市场本地增量缓存与多源容灾
- **官方 Parquet 全 A 极速引擎（配置 `HITHINK_FINANCE_API_KEY` 自动启用）**：纯 JavaScript `hyparquet` + `hyparquet-compressors` 流式解析同花顺扶摇官方 ZSTD Parquet 整包（10 年全市场日 K / 近 10 日轻量增量包 / 全历史分红除权事件流），32 分片原子落盘，零 Python / 原生编译依赖。
- **免 Key 多源 HTTP 自动降级**：未配置密钥时无缝降级至 **腾讯新版日 K（`proxy.finance.qq.com`）→ 新浪财经（`CN_MarketData`）** 异构容灾与批量实时快照增量，告别单一接口限流截断。
- **真实基本面全链路补强**：最新报告期归母净利/营收同比/ROE、真实 **TTM 股息率**（仅计近 365 日已实施现金分红）、东方财富 **券商一致预期**（EPS 增速、覆盖券商家数、一致目标价区间、真实行业与概念标签）以及巨潮公告 PDF 原文。

### 2. A 股行情盘面与 AI 图层协同
- 基于 `klinecharts` 的多周期专业盘面：分时（十字星悬浮读数）、日 K、自然周 K、自然月 K、60 分钟，支持前复权 / 不复权切换与 MA / BOLL / VOL / MACD / KDJ。
- 独立 AI 标注图层：横盘箱体自动识别与上下沿拖拽微调、历史区间框选测算振幅与涨跌幅、个股财务/股息/一致预期/板块概念/公告原文四维资料区、自选分组与复盘笔记。

### 3. 白话策略工坊与组合级按日盯市回测
- 5 档候选池随时切换：**全 A 本地库（5,200+ 只）**、**全 A 绩优大池（240 只）**、**红利蓝筹 60**、**我的自选池**、**自定义代码池**。
- 可视化积木规则与漏斗：低位回撤、箱体横盘振幅、收盘突破、放量确认、排除 ST / 亏损 / 创业板、净利/营收同比、加权 ROE、**真实股息率 TTM**、**机构一致预期增速**。
- 组合级按日盯市（Mark-to-Market）无未来函数历史回测：严格遵守 `maxPositions`、100 股一手、T+1、涨跌停（主板 ±10% / 双创 ±20%）、停牌顺延、最低 5 元佣金与印花税，支持版本对比与亏损反例一键诊断。

### 4. 独立分账模拟盘与自动扫盘值守
- 一策略一独立模拟账本，严格按真实未复权行情盯市与成交；支持当日加仓后的严格 T+1 旧股拆分卖出、实盘跟单同步与交易时段自动扫盘值守。

### 5. DeepSeek Harness 原生一等公民融合
- **原生会话视图 Tab（`conversation.view`）+ 底部盘面副驾浮卡**：与原生对话并排呈现，订阅隔离零多余重渲染，支持分页面精准读屏与三态折叠流式浮卡。
- **9 个原生 Host 工具（`whaledesk_*`）+ 原生内联工具卡片（`tool.call.toolview`）**：遵守**看图直接做、改数据先弹窗确认**原则，支持 AI 每日精选定时调度。
- **Shadow DOM 物理样式隔离**：客户端样式 100% 收敛于独立 `ShadowRoot` 内（`document.head` 零 `<style>` 注入），自动同步宿主深浅色主题与红涨绿跌 / 绿涨红跌配色。

---

## 快速开始

### 环境要求
- Node.js `>= 20`（推荐 `22+`）
- npm `>= 10`

### 安装、测试与运行

```bash
# 克隆仓库
git clone https://github.com/z595484296-dev/whaledesk.git
cd whaledesk

# 安装依赖
npm install

# 运行全部 196 项单元测试（Vitest）
npm test

# 构建独立 Web + DeepSeek Harness 双端插件（lib/host.js 与 lib/client.js）
npm run build

# 校验双端插件依赖纯度、Shadow DOM 隔离与卸载清理
npm run verify:plugin

# 启动独立 Web 预览（默认端口 5188）
npm run dev
```

### 挂载到 DeepSeek Harness

执行 `npm run build` 后将产出：
- Host 入口：`./lib/host.js`（Node ESM，挂载 `/whaledesk-api` 安全同源路由与 9 个 `whaledesk_*` 工具）
- Client 入口：`./lib/client.js`（浏览器/Electron CJS 惰性模块 + Shadow DOM 隔离样式）
- Cordis 补丁：`./cordis.patch.yml`

通过符号链接 / `link:` 方式将本仓库挂载至 DeepSeek Harness 插件目录（包名 `@local/dsh-whaledesk`）并重启客户端即可生效。

---

## 可选环境变量

| 环境变量 | 是否必需 | 说明 |
| :--- | :---: | :--- |
| `HITHINK_FINANCE_API_KEY` | 可选 | [同花顺扶摇开放金融 API](https://fuyao.aicubes.cn) 密钥。配置后自动启用全 A 5,200+ 只官方 Parquet 日 K 整包、近 10 日极速增量、全历史分红除权流、涨跌停市场广度与交易日历；未配置时自动降级免 Key 多源 HTTP 容灾模式。 |
| `WHALEDESK_DAILY_CACHE_DIR` | 可选 | 自定义本地日 K 增量缓存目录，默认 `~/.whaledesk/daily-cache-v2`。 |
| `DEEPSEEK_API_KEY` | 仅评测脚本需要 | 仅运行 `scripts/eval-deepseek-context.mjs` 端到端对话评测时使用（宿主模式自动复用 DeepSeek Harness 连接）。 |

---

## 目录结构

```text
docs/assets/                # README 视觉封面与功能概念图
src/
├── components/             # 首页、行情盘面、策略工坊、模拟盘、设置页与底部副驾浮卡
├── data/                   # 多源行情、东财财报/估值/分红/一致预期、巨潮公告与同花顺客户端
├── engine/                 # 箱体形态算法、真实筛选引擎、按日盯市回测与 T+1 模拟盘引擎
├── harness/                # AI 读屏与规则提案辅助引擎
├── plugin/                 # DeepSeek Harness Host/Client 入口、Parquet 全 A 缓存与每日精选调度
├── store/                  # 工作台持久化状态、安全迁移与实时上下文管理
└── types/                  # 完整 TypeScript 领域模型
scripts/
├── build-dsh-plugin.mjs    # 双端插件构建与 Shadow DOM CSS 转换脚本
└── verify-dsh-plugin.mjs   # 客户端依赖纯度、槽位、SSR 与卸载清理自动化校验
```

---

## 免责声明（Disclaimer）

1. **非投资建议**：本项目仅用于个人金融数据研究、策略回测学习与量化工具开发，软件界面、策略筛选结果、模拟盘记录及 AI 辅助分析均**不构成任何证券投资建议、收益承诺或买卖依据**。股市有风险，决策须自行审慎评估并承担相应风险。
2. **第三方公开数据源**：本项目通过公开网络接口或用户自行配置的合法 API Key 读取第三方行情、财报、公告与估值信息，相关数据版权与解释权归各原始数据提供方所有。请遵守各平台的服务条款与合理访问频率，勿将本项目用于高频抓取或商业再分发。

## License

[MIT](./LICENSE)
