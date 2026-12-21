import { DatabaseSync } from "node:sqlite";
import type { GraphSeries, KnowledgeGraphPackage } from "@education-software/contracts/graph-protocol";
import { exportKnowledgeGraphPackage, insertPackage } from "./writer.js";

export type SeriesPackSlice = Required<Omit<KnowledgeGraphPackage, "series" | "conceptStats" | "crossSubtypeLemmaLinks">> & {
  seriesId: string;
  series: GraphSeries;
};

const collections: Record<string, string[]> = {
  "series:pu1": ["power-up-aj-l1", "power-up-l1"],
  "series:peppa_s1": ["peppa-s1"],
  "series:peppa_s2": ["peppa-s2"],
  "series:raz_f": ["raz-f"],
  "series:flyguy": ["fly-guy"],
};

export function exportSeriesPackSlice(source: string | KnowledgeGraphPackage, seriesId: string,
  options?: { collections?: readonly string[] }): SeriesPackSlice {
  const pkg = typeof source === "string" ? exportKnowledgeGraphPackage(source) : source;
  const belongs = (row: { seriesId: string }) => row.seriesId === seriesId;
  const series = pkg.series.find(belongs);
  if (!series) throw new Error(`Unknown series: ${seriesId}`);
  const works = pkg.works.filter(belongs);
  const workIds = new Set(works.map(w => w.workId));
  const lessons = (pkg.lessons ?? []).filter(belongs);
  const exerciseSets = (pkg.exerciseSets ?? []).filter(belongs);
  const atoms = pkg.atoms.filter(a => workIds.has(a.workId));
  const atomIds = new Set(atoms.map(a => a.atomId));
  const appearances = pkg.appearances.filter(a => atomIds.has(a.atomId));
  const conceptIds = new Set(appearances.map(a => a.conceptId));
  const assetIds = new Set([...atoms, ...appearances].map(a => a.sourceAnchor.assetId));
  for (const atom of atoms) {
    if (atom.preparedAdaptationDraft) assetIds.add(atom.preparedAdaptationDraft.sourceAnchor.assetId);
    for (const slice of atom.preparedMediaSlices ?? []) assetIds.add(slice.sourceAnchor.assetId);
  }
  for (const work of works) for (const note of work.errata ?? []) {
    if (note.sourceAnchor) assetIds.add(note.sourceAnchor.assetId);
  }
  for (const lesson of lessons) if (lesson.mediaAssetId) assetIds.add(lesson.mediaAssetId);
  for (const set of exerciseSets) {
    if (set.printableAssetId) assetIds.add(set.printableAssetId);
    for (const section of set.sections) {
      if (section.audioAssetId) assetIds.add(section.audioAssetId);
      for (const item of section.items) {
        assetIds.add(item.sourceAnchor.assetId);
        if (item.audioAssetId) assetIds.add(item.audioAssetId);
      }
    }
  }
  const names = new Set([seriesId, seriesId.replace(/^series:/, ""), ...(options?.collections ?? collections[seriesId] ?? [])]);
  const knownAssets = new Set(pkg.resourceAssets.map(a => a.assetId));
  for (const asset of pkg.resourceAssets) if (names.has(asset.collection)) assetIds.add(asset.assetId);
  const traps = pkg.traps.filter(t => works.some(w => t.trapId.startsWith(w.workId))
    || t.evidenceAnchors.some(a => assetIds.has(a.assetId) || workIds.has(a.unitOrBookId ?? ""))
    || (!t.evidenceAnchors.some(a => knownAssets.has(a.assetId)) && t.conceptIds.some(id => conceptIds.has(id))));
  for (const trap of traps) {
    for (const id of trap.conceptIds) conceptIds.add(id);
    for (const anchor of trap.evidenceAnchors) assetIds.add(anchor.assetId);
  }
  for (const alias of pkg.conceptAliases) if (alias.sourceSeriesId === seriesId) conceptIds.add(alias.canonicalKey);
  for (const edge of pkg.edges) if (edge.sourceSeriesIds?.includes(seriesId)) {
    conceptIds.add(edge.fromId);
    conceptIds.add(edge.toId);
  }
  const local = (id: string) => conceptIds.has(id) || atomIds.has(id) || workIds.has(id.split(":")[0]) || workIds.has(id);
  const edges = pkg.edges.filter(e => local(e.fromId) && local(e.toId));
  return {
    schemaVersion: pkg.schemaVersion, generatedAt: pkg.generatedAt, taxonomies: pkg.taxonomies,
    seriesId, series, works, lessons, exerciseSets, atoms, appearances, traps, edges,
    textChunks: (pkg.textChunks ?? []).filter(belongs),
    resourceAssets: pkg.resourceAssets.filter(a => assetIds.has(a.assetId)),
    concepts: pkg.concepts.filter(c => conceptIds.has(c.conceptId)),
    conceptAliases: pkg.conceptAliases.filter(a => conceptIds.has(a.canonicalKey)),
  };
}

export function importSeriesPack(dbPath: string | DatabaseSync, slice: SeriesPackSlice): void {
  const db = typeof dbPath === "string" ? new DatabaseSync(dbPath) : dbPath;
  try {
    insertPackage(db, { ...slice, series: [slice.series] }, slice.seriesId);
  } finally {
    if (typeof dbPath === "string") db.close();
  }
}
