import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DualTrackKG } from "../src/reference-tracks.js";
export * from "../src/reference-tracks.js";

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const baseDir = dirname(fileURLToPath(import.meta.url));
  const rulesPath = process.argv[2] ?? resolve(baseDir, "english/mapping_rules.json");
  const resourcesPath = process.argv[3] ?? resolve(baseDir, "english/resources.json");
  const outputPath = process.argv[4] ?? resolve(dirname(rulesPath), "kg_graph.json");
  const catalog = resolve(dirname(rulesPath), "works_catalog.json");
  const worksPath = process.argv[5] ?? (existsSync(catalog) ? catalog : undefined);
  const kg = DualTrackKG.fromFiles(rulesPath, resourcesPath, worksPath);
  const errors = kg.validateData();
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(`[OK] ${kg.schemaMeta.domain} 校验通过，${kg.resourcesList.length} 个资源，${kg.works.size} 部作品。`);
  const graph = kg.exportGraph(outputPath);
  console.log(`\n[OK] 图谱已导出至 ${outputPath}：${graph.meta.node_count} 节点，${graph.meta.edge_count} 显式边。`);
}
