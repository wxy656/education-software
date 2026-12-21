# 双轨分级参考图谱（Dual-Track Reference Tracks）

本目录存放**学科级双轨分级参考图谱数据与通用 TypeScript 对齐引擎**，用于后续在知识图谱建边（如跨系列对齐、同级推荐、阶梯衔接）与课程规划时提供标准锚点参考。

> 当前为**独立预置资产**，尚未接入 `@education-software/knowledge-graph` 的主包导出或 `content-pipeline` 运行链路。

## 目录结构

```text
reference-tracks/
├── dual-track-kg.ts          # 通用双轨对齐与图谱导出引擎（零依赖 TypeScript）
├── dual-track-kg.test.ts     # 独立单元测试（K-12 回归 + 成人/商务/多语种扩展场景）
├── README.md                 # 本说明文档
└── english/
    ├── mapping_rules.json    # 英语 K-12 双轨规则（CEFR + R1-R8 标尺、跨轨映射、别名、完结衔接）
    ├── resources.json        # 英语 K-12 资源元数据（38 个系列、197 个标准化节点）
    └── kg_graph.json         # 自动导出的标准知识图谱 JSON（212 节点、432 显式边）
```

## 抽象设计要点（v2.1）

相较于早期的 K-12 专用版（v2.0），当前 Schema 与引擎完成了两项关键抽象，换场景只需替换 JSON 数据，无需改动引擎代码：

1. **轨道 B 标尺字典化（`metrics`）与显式挂载双模式**
   - 轨道 B 锚点统一使用领域无关 ID（如 `R1`–`R8`），标尺区间收敛到可选字典 `metrics`（如 `{ lexile, atos, headwords }`），不再把 K-12 专属的 `lexile` / `atos` / `grl` 写死为顶层必填字段。
   - 轨道 B 资源既可以通过 `metrics` 按优先级（`schema_meta.metric_priority`）动态重叠挂载，也可以直接通过 `anchor_id` / `anchor_ids` 显式挂载到对应阅读/输入难度带。
2. **原生支持局部稀疏、单册无链与多场景过滤**
   - 允许部分轨道 A / 轨道 B 锚点下挂载 0 个资源（如商务英语 BEC 或行业 ESP 从 `A2`/`B1` 起步）。
   - 允许单册系列（仅 1 个 `ResourceUnit`，无 `NEXT_LEVEL` 边）与显式 `next_id` / `next_ids` 链式声明并存。
   - 支持单文件极简 Bundle（`DualTrackKG.fromBundleFile(...)`）与规则/资源双文件分离（`DualTrackKG.fromFiles(...)`）两种加载方式。
   - 资源支持可选扁平 `tags` 与 `domain`，查询时可通过 `AlignFilter` 按 `domains` / `tags` / `categories` 过滤。

## 本地运行与测试

在 `wt-content-pipeline/packages/knowledge-graph` 目录下执行：

```bash
# 校验英语 K-12 数据、运行示例对齐查询并重新生成 english/kg_graph.json
npx tsx reference-tracks/dual-track-kg.ts

# 运行独立单元测试
npx tsx --test reference-tracks/dual-track-kg.test.ts
```

## 代码调用示例

```ts
import { DualTrackKG } from "./dual-track-kg.js";

// 方式 1：加载规则 + 资源双文件
const kg = DualTrackKG.fromFiles(
  "./english/mapping_rules.json",
  "./english/resources.json",
);

// 任意系列别名 + 单级定位并返回双向对齐结果
const result = kg.alignByLevel("RAZ", "L");
console.log(result.mounted_anchors);     // 挂载的轨道 B 难度带（R3 / R4）
console.log(result.same_track_peers);    // 同轨跨系列推荐（offset 0 与 ±1）
console.log(result.cross_track_aligned); // 跨轨匹配的 CEFR 教材与考级

// 方式 2：加载符合最小 Schema 的单文件 Bundle（如成人/商务/日语 JLPT）
const customKg = DualTrackKG.fromBundleFile("./custom-bundle.json");
const filtered = customKg.alignResource("market_leader_pre_int", {
  tags: ["business"],
});
```
