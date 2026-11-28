# 鲸盘 WhaleDesk

面向 **A 股个人投研与 AI 协同盯盘** 的开源工作台，同时支持作为 **DeepSeek Harness 原生双端插件（`@local/dsh-whaledesk`）** 深度嵌入对话流，或以独立 Web 应用本地运行。

> 全程坚持 **零演示样本、真实公开行情与财务数据驱动**：支持全市场 5,000+ 只沪深 A 股本地 Parquet / 多源 HTTP 增量日 K 缓存、真实 TTM 股息率、券商一致预期、透明白话箱体策略筛选、无未来函数组合按日盯市回测与严格 T+1 模拟盘。

---

## 核心特性

### 1. 全市场本地增量缓存与多源行情容灾
- **官方 Parquet 全 A 极速引擎（配置 `HITHINK_FINANCE_API_KEY` 自动启用）**：基于纯 JavaScript 的 `hyparquet` + `hyparquet-compressors` 流式解析同花顺扶摇官方 ZSTD Parquet 整包（10 年全市场日 K / 近 10 日轻量增量包 / 全历史分红除权事件流），32 分片原子落盘至 `~/.whaledesk/daily-cache-v2`，零 Python / 原生编译依赖，秒级扫描 5,200+ 只沪深 A 股。
- **免 Key 多源 HTTP 自动降级**：无同花顺密钥时自动切换至 **腾讯新版日 K（`proxy.finance.qq.com`）→ 新浪财经（`CN_MarketData`）** 异构容灾与批量实时快照极速增量，覆盖 240 只全 A 绩优大池 + 60 只红利蓝筹池。
- **真实基本面全链路补强**：
  - 东方财富财报与估值（最新报告期归母净利润、营收/净利同比、加权 ROE、PE/PB/总市值）；
  - 真实 **TTM 股息率**（近 365 日已实施现金分红合计 / 最新未复权收盘价，优先本地全 A 除权流，自动回退东财分红接口）；
  - 东方财富 **券商一致预期**（EPS 一致预期增速、覆盖机构家数、一致目标价区间、真实行业与概念板块标签）；
  - 巨潮资讯公司公告、年度报告与 PDF 原文链接。

### 2. A 股行情盘面与 AI 图层协同
- 基于 `klinecharts` 的多周期专业盘面：分时（十字星悬浮读数）、日 K、自然周 K、自然月 K、60 分钟，支持前复权 / 不复权切换与 MA / BOLL / VOL / MACD / KDJ 指标。
- 独立 AI 标注图层：横盘箱体自动识别与上下沿拖拽微调、历史区间框选测算振幅与涨跌幅、个股财务/股息/一致预期/板块概念/公告原文四维资料面板、自定义自选分组与复盘笔记。

### 3. 白话策略工坊与组合级按日盯市回测
- 5 档候选池一键切换：**全 A 本地库（5,000+ 只）**、**全 A 绩优大池（240 只）**、**红利蓝筹 60**、**我的自选池**、**自定义代码池**。
- 可视化积木规则与筛选漏斗：低位回撤、箱体横盘振幅、收盘突破、放量确认、排除 ST / 亏损 / 创业板、净利/营收同比、加权 ROE、**真实股息率 TTM**、**机构一致预期增速**。
- 无未来函数组合级按日盯市（Mark-to-Market）历史回测：严格遵守 `maxPositions`、100 股一手、T+1、涨跌停（主板 ±10% / 创业板与科创板 ±20%）、停牌顺延、佣金（最低 5 元）与印花税，支持版本对比与亏损反例诊断。

### 4. 独立分账模拟盘与自动扫盘值守
- 一策略一独立模拟账本，严格按真实未复权行情盯市与成交；支持当日加仓后的严格 T+1 旧股拆分卖出、实盘跟单记录及交易时段自动扫盘值守。

### 5. DeepSeek Harness 原生一等公民融合
- **原生会话视图 Tab（`conversation.view`）+ 底部盘面副驾浮卡**：与原生对话并排呈现，订阅隔离零多余重渲染，支持分页面精准读屏与流式回复浮卡。
- **9 个原生 Host 工具（`whaledesk_*`）+ 原生内联工具卡片（`tool.call.toolview`）**：遵守**看图直接做、改数据先弹窗确认**原则，涵盖读屏、查股/画箱体/查公告、选股与回测、安全提案、同花顺特色数据、东财估值、图表选区研究与 AI 每日精选。
- **Shadow DOM 物理样式隔离**：客户端全部样式收敛于独立 `ShadowRoot` 内（`document.head` 零 `<style>` 注入），自动同步宿主深浅色主题与红涨绿跌 / 绿涨红跌配色。

---

## 快速开始

### 环境要求
- Node.js `>= 20`（推荐 `22+`）
- npm `>= 10`

### 安装与验证

```bash
# 安装依赖
npm install

# 运行全部单元测试（Vitest，196 项用例）
npm test

# 构建独立 Web + DeepSeek Harness 双端插件（lib/host.js 与 lib/client.js）
npm run build

# 校验双端插件包纯度、Shadow DOM 隔离与卸载清理
npm run verify:plugin

# 启动独立 Web 预览（默认端口 5188）
npm run dev
```

### 挂载到 DeepSeek Harness

构建完成后会生成：
- Host 入口：`./lib/host.js`（Node ESM，挂载 `/whaledesk-api` 安全同源路由与 9 个 `whaledesk_*` 工具）
- Client 入口：`./lib/client.js`（浏览器/Electron CJS 惰性模块 + Shadow DOM 隔离样式）
- Cordis 配置：`./cordis.patch.yml`

将本仓库通过符号链接 / `link:` 方式安装至 DeepSeek Harness 插件目录（包名 `@local/dsh-whaledesk`）并重启客户端即可生效。

---

## 数据源与可选环境变量

| 环境变量 | 是否必需 | 说明 |
| :--- | :---: | :--- |
| `HITHINK_FINANCE_API_KEY` | 可选 | [同花顺扶摇开放金融 API](https://fuyao.aicubes.cn) 密钥。配置后自动解锁全 A 5,000+ 只官方 Parquet 日 K 整包、近 10 日极速增量、全历史分红除权流、涨跌停市场广度与交易日历；未配置时自动降级免 Key 多源 HTTP 容灾模式。 |
| `WHALEDESK_DAILY_CACHE_DIR` | 可选 | 自定义本地日 K 增量缓存目录，默认 `~/.whaledesk/daily-cache-v2`。 |
| `DEEPSEEK_API_KEY` | 仅评测脚本需要 | 仅运行 `scripts/eval-deepseek-context.mjs` 真实对话评测时读取（宿主模式自动复用 DeepSeek Harness 连接）。 |

---

## 目录结构

```text
src/
├── components/     # 首页、行情盘面、策略工坊、模拟盘、设置页与底部副驾浮卡
├── data/           # 多源行情、东财财报/估值/分红/一致预期、巨潮公告与同花顺客户端
├── engine/         # 箱体形态算法、真实施筛引擎、按日盯市回测与 T+1 模拟盘引擎
├── harness/        # AI 读屏与规则提案辅助引擎
├── plugin/         # DeepSeek Harness Host/Client 入口、Parquet 全 A 缓存与每日精选调度
├── store/          # 工作台持久化状态、安全迁移与实时上下文管理
└── types/          # 完整 TypeScript 领域模型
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
