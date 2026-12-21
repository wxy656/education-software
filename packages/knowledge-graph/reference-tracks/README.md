# 通用多域双轨参考图谱

引擎位于 `packages/knowledge-graph/src/reference-tracks.ts`，由 `@education-software/knowledge-graph` 导出。流水线按学科发现可用领域，先用人工绑定或本地规则匹配，再按配置启用两阶段 LLM 兜底。Studio 和 LLM 都可以选择资源或作品 ID。

## 数据组织

`ReferenceTrackRegistry.discover()` 扫描内置目录和指定的扩展目录。一个领域可使用 `bundle.json` 或 `*.bundle.json`，也可将下列文件放在同一目录。分文件加载时，注册表会将所有源文件计入流水线缓存摘要。

| 文件 | 内容 |
| --- | --- |
| `mapping_rules.json` | `schema_meta` 声明领域、学科、两轨标准和指标优先级。规则定义两轨锚点、跨轨映射、系列别名、边权与完结衔接。 |
| `resources.json` | 系列分级骨架。支持按 `seq` 排序，或用 `next_id`、`next_ids` 显式衔接。允许单册无链和局部空锚点。 |
| `works_catalog.json`（可选） | 子作品通过 `parent_id` 继承 B 轨资源。独立作品的 `parent_id` 为 `null`，直接挂载到 B 轨。单文件 Bundle 对应字段为 `works`。 |
| `kg_graph.json` | CLI 导出的节点和显式边。动态同轨、跨轨推荐在查询时计算。 |

A 轨资源通过 `anchor_id` 或 `anchor_ids` 绑定锚点。B 轨资源和独立作品优先使用显式锚点，否则按 `metric_priority` 选择可用的 `metrics` 区间。可用 `metric_aliases` 声明共享标尺，挂载和同轨 IoU 都遵循该配置。`metric_source` 记录指标来源。推荐可按 `AlignFilter` 的 `domains`、`tags` 和 `categories` 筛选。

## 输入模态偏移

领域可在 `mapping_rules.json` 中配置 `modality_config`。`category_to_modality` 将 B 轨资源的 `category` 和作品的 `media_type` 映射到 `reading`、`audio_only` 或 `audiovisual`。`metric_shifts` 按共享标尺和模态指定从指标区间两端减去的数值。英语 K-12 的 `lexile` 标尺分别减去 0、60、100，`lexile_audio` 共用该规则，`atos` 保持原值。

配置后，推荐默认使用 `aligned_metrics` 和 `aligned_anchors`。子作品按自身模态调整继承的指标。原始指标、`mounted_anchors` 和导出的 `BELONGS_TO` 边保持客观值。`AlignFilter` 可用 `applyModalityShift: false` 关闭偏移，或用 `modalityShiftOverride: { audiovisual: 0 }` 仅覆盖本次查询中已配置标尺的视听偏移。未配置的领域沿用客观对齐。

## 英语 K-12 v3.0

`english/` 含 39 个系列、194 个资源、45 部子作品和 43 部独立作品。加上 7 个 CEFR 锚点和 8 个 R1–R8 输入难度锚点，共 297 个节点、535 条显式边。Little Fox 覆盖 1–9 级。Listenwise 优先使用官方听力蓝思 `lexile_audio`，通过别名与 `lexile` 共用标尺。

```ts
import { ReferenceTrackRegistry } from "@education-software/knowledge-graph";

const { kg } = new ReferenceTrackRegistry().discover().getByDomain("english_k12")!;
kg.query("Little Fox");       // 系列概览
kg.query("Little Fox", "4");  // 分级资源及子作品
kg.query("西游记");           // 子作品、父级、同级与下一级作品
kg.query("小猪佩奇");         // 独立作品
kg.query("listenwise_low");   // 直接查询资源 ID
kg.alignWork("ip_fly_guy", { categories: ["graded_reader"] });
```

在仓库根目录运行以下命令。CLI 可依次指定规则、资源、输出和作品路径，默认自动查找规则同目录的作品文件。直接调用 `DualTrackKG.fromFiles(rulesPath, resourcesPath, worksPath?)` 时，含作品的领域需传入第三个路径。

```bash
npx tsx packages/knowledge-graph/reference-tracks/dual-track-kg.ts
npx tsx --test packages/knowledge-graph/reference-tracks/dual-track-kg.test.ts packages/knowledge-graph/tests/reference-tracks-integration.test.ts
```
