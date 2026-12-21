import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DualTrackKG } from "../src/reference-tracks.js";
export * from "../src/reference-tracks.js";

// ------------------------------------------------------------------
// CLI entrypoint (when executed directly via `tsx dual-track-kg.ts`)
// ------------------------------------------------------------------
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const baseDir = dirname(fileURLToPath(import.meta.url));
  const rulesPath = process.argv[2] ?? resolve(baseDir, "english/mapping_rules.json");
  const resourcesPath = process.argv[3] ?? resolve(baseDir, "english/resources.json");
  const outputPath = process.argv[4] ?? resolve(baseDir, "english/kg_graph.json");

  const kg = DualTrackKG.fromFiles(rulesPath, resourcesPath);
  const errors = kg.validateData();
  if (errors.length > 0) {
    console.error("数据校验失败：");
    for (const err of errors) console.error("  -", err);
    process.exit(1);
  }

  console.log(
    `[OK] 数据校验通过（domain=${kg.schemaMeta.domain}）：共 ${kg.resourcesList.length} 个标准化资源节点，${kg.seriesResources.size} 个系列。`,
  );

  const samples: Array<[string, string]> = [
    ["PU", "3"],
    ["RAZ", "L"],
    ["牛津树", "Stage 8"],
    ["ODF", "5"],
    ["Think", "2"],
  ];

  for (const [seriesName, level] of samples) {
    const res = kg.alignByLevel(seriesName, level);
    const qm = res.query_matched!;
    console.log(
      `\n=== 查询 (${seriesName}, ${level}) -> 命中 ${qm.official_series} / ${qm.matched_node_id} ${JSON.stringify(qm.node_levels)} ===`,
    );
    console.log("  挂载锚点:", res.mounted_anchors);
    console.log("  系列下一级:", res.next_in_series.map((x) => x.title));
    console.log(
      "  同轨 Top 3:",
      res.same_track_peers.slice(0, 3).map((x) => [x.title, `offset=${x.offset}`, x.weight]),
    );
    console.log(
      "  跨轨 Top 3:",
      res.cross_track_aligned.slice(0, 3).map((x) => [x.title, `offset=${x.offset}`, x.weight]),
    );
  }

  const graph = kg.exportGraph(outputPath);
  console.log(`\n[OK] 图谱已导出至 ${outputPath}：${graph.meta.node_count} 节点，${graph.meta.edge_count} 显式边。`);
}
