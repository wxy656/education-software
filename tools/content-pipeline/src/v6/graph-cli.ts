import { QualityReportCollector } from "./step1-validator.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { WeeklyDeliveryBundle } from "@education-software/contracts";
import type { LearningAtom } from "@education-software/contracts/graph-protocol";
import type { CleanSourceBundle, SeriesGraph, ShelfBridge, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { assembleKnowledgeGraphPackage, DEFAULT_ENGLISH_TAXONOMIES, writeKnowledgeGraphSqlite } from "@education-software/knowledge-graph";
import { checkContract } from "../contract.js";
import { outputPath } from "../output-path.js";
import { optionalJson, readJson, writeJson } from "./io.js";
import { prepareOfflineMedia } from "./offline-media-prep.js";
import { cleanSourceBundles, ENGLISH_SERIES, seriesId } from "./step0-clean.js";
import { extractWorkProfileAsync } from "./step1-extract.js";
import { buildSeriesGraphAsync } from "./step2-series-graph.js";
import { buildShelfBridgeWithMode } from "./step3-llm.js";
import { resolvePipelineConfig, SemanticConfigError, type SemanticMode } from "./semantic-config.js";
import { checkOpenAiReady } from "./openai-llm.js";
import { adaptAssessmentSetToTvBank } from "./tv-practice-adapter.js";

const semanticArgs = ["config", "semantic-mode", "llm-base-url", "llm-model", "llm-cache-dir"];
const selectionArgs = ["slice", "series", "work-ids"];
const commands = {
  step0: ["semantic-mode", "prepared-dir", "media-root", "out-dir", ...selectionArgs],
  step1: ["in-dir", "out-dir", "media-root", "concurrency", ...semanticArgs],
  "prep-media": ["in-dir", "media-root", "out-dir", "media-mode", "errata"],
  step2: ["in-dir", "out-dir", ...semanticArgs],
  step3: ["in-dir", "out-dir", ...semanticArgs],
  "check-llm": semanticArgs,
  pack: ["step2-dir", "step3-file", "out-dir", "series"],
  "adapt-tv-bank": ["delivery", "prepared-media-dir", "media-root", "bank-id", "version", "out-dir"],
  "run-all": ["prepared-dir", "media-root", "out-dir", "media-mode", "errata", "concurrency", ...selectionArgs, ...semanticArgs],
} as const;
const usage = `Usage: npm --workspace=tools/content-pipeline run graph-cli -- <command>

  step0 --prepared-dir <dir> --media-root <dir> --out-dir <dir> [selection options] [--semantic-mode rule|llm]
  step1 --in-dir <step0Dir> --out-dir <dir> [--media-root <dir>] [--concurrency <n>] [semantic options]
  prep-media --in-dir <step1Dir> --media-root <dir> --out-dir <dir> [--media-mode real|synthetic] [--errata <path>]
  step2 --in-dir <step1OrPreppedDir> --out-dir <dir> [semantic options]
  step3 --in-dir <step2Dir> --out-dir <dir> [semantic options]
  check-llm [semantic options]
  pack --step2-dir <dir> [--step3-file <path>] --out-dir <dir> [--series <id>]
  run-all --prepared-dir <dir> --media-root <dir> --out-dir <dir> [--concurrency <n>] [selection options]
          [--media-mode real|synthetic] [--errata <path>] [semantic options]

  Selection options: --slice small|full --series <ids> --work-ids <ids>
  Semantic options: --config <path> --semantic-mode llm|rule --llm-base-url <url> --llm-model <model> --llm-cache-dir <dir>`;

const files = {
  bundles: "clean-source-bundles.json",
  profiles: "work-profiles.json",
  graphs: "series-graphs",
  bridge: "shelf-bridge.json",
  pack: "knowledge-graph.sqlite",
  semantic: "semantic-meta.json",
} as const;

function loadSeriesGraphs(dir: string): SeriesGraph[] {
  const directory = join(dir, files.graphs);
  const order: string[] = ENGLISH_SERIES.map(series => series.seriesId);
  const rank = (id: string) => order.includes(id) ? order.indexOf(id) : order.length;
  return readdirSync(directory).filter(file => file.endsWith(".json")).map(file => {
    const path = join(directory, file);
    const graph = readJson<SeriesGraph>(path);
    checkContract("seriesGraph", graph, path);
    return graph;
  }).sort((a, b) => rank(a.series.seriesId) - rank(b.series.seriesId)
    || a.series.seriesId.localeCompare(b.series.seriesId, "en"));
}

type SemanticMeta = { semanticMode: SemanticMode; llmModel?: string };

function combineSemantic(current: SemanticMeta, inherited?: SemanticMeta): SemanticMeta {
  return current.semanticMode === "llm" || !inherited ? current : inherited;
}

// The CLI carries the media files alongside stage artifacts. Graph construction consumes only the protocol objects.
function carryMedia(atoms: readonly LearningAtom[], inDir: string, outDir: string, readonlyRoots: string[]): void {
  if (resolve(inDir) === resolve(outDir)) return;
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const paths = new Map<string, string | undefined>();
  for (const atom of atoms) {
    if (atom.mediaStatus === "ready") for (const slice of atom.preparedMediaSlices ?? []) {
      paths.set(slice.audioRelPath, slice.sha256);
      if (slice.keyframeRelPath) paths.set(slice.keyframeRelPath, slice.keyframeSha256);
    }
    const pictures = [atom.preparedAdaptationDraft?.imageRelPath, ...[
      ...(atom.options ?? []), ...(atom.preparedAdaptationDraft?.options ?? []),
    ].map(option => option.imageRelPath)];
    for (const path of pictures) {
      if (path?.startsWith("prepared-media/") && !paths.has(path)) paths.set(path, undefined);
    }
  }
  for (const [relPath, checksum] of paths) {
    const source = join(inDir, relPath);
    // Options can reference a planned keyframe whose clip did not pass preparation.
    if (!checksum && !existsSync(source)) continue;
    const dest = outputPath(join(outDir, relPath), readonlyRoots);
    if (checksum && existsSync(dest) && hash(readFileSync(dest)) === checksum) continue;
    const bytes = readFileSync(source);
    if (!bytes.length || checksum && hash(bytes) !== checksum) throw new Error(`Prepared media checksum mismatch: ${relPath}`);
    mkdirSync(dirname(dest), { recursive: true });
    const staging = mkdtempSync(join(dirname(dest), ".graph-media-"));
    try {
      writeFileSync(join(staging, "media"), bytes);
      renameSync(join(staging, "media"), dest);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}

function createLimiter(slots: number) {
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>) => {
    if (slots) slots--;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      if (waiting.length) waiting.shift()!();
      else slots++;
    }
  };
}

export async function runGraphCli([command, ...args]: string[]): Promise<void> {
  if (!command || ["--help", "-h"].includes(command) || args.some(arg => ["--help", "-h"].includes(arg))) {
    console.log(usage);
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown graph command: ${command}\n${usage}`);
  const { values } = parseArgs({
    args, options: Object.fromEntries(commands[command as keyof typeof commands].map(key => [key, { type: "string" }])),
  });
  const value = (key: string) => typeof values[key] === "string" ? values[key] : undefined;
  const requireArg = (key: string) => {
    const arg = value(key);
    if (!arg) throw new Error(`--${key} is required`);
    return arg;
  };
  const concurrency = Number(value("concurrency") ?? 1);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer");
  const usesSemantics = ["step1", "step2", "step3", "run-all", "check-llm"].includes(command);
  const semantic = usesSemantics ? resolvePipelineConfig({
    configPath: value("config"), modeOverride: value("semantic-mode"),
    llmOverride: { baseUrl: value("llm-base-url"), model: value("llm-model") },
    defaultMode: command === "check-llm" ? "llm" : "rule",
  }) : { semanticMode: "rule" as const };
  const llmConfig = "llm" in semantic ? semantic.llm : undefined;
  if (command === "check-llm" && !llmConfig) throw new SemanticConfigError('check-llm requires semanticMode "llm".');
  if (llmConfig) {
    const ready = await checkOpenAiReady(llmConfig);
    if (command === "check-llm") {
      console.log(JSON.stringify({ ...ready, model: llmConfig.model }));
      return;
    }
  }
  const mediaRoot = value("media-root");
  const readonlyRoots = [value("prepared-dir"), mediaRoot].filter(path => path !== undefined);
  const outDir = outputPath(requireArg("out-dir"), readonlyRoots);
  const semanticMeta: SemanticMeta = { semanticMode: semantic.semanticMode, llmModel: llmConfig?.model };
  const quality = new QualityReportCollector();
  const semanticOptions = {
    runLimited: createLimiter(concurrency),
    quality,
    semanticMode: semantic.semanticMode, llmConfig, mediaRoot, readonlyRoots,
    cacheDir: llmConfig ? outputPath(value("llm-cache-dir") ?? join(outDir, "llm-cache"), readonlyRoots) : undefined,
  };
  const list = (key: string) => value(key)?.split(",").map(id => id.trim()).filter(Boolean);
  const seriesIds = list("series")?.map(seriesId);
  const workIds = list("work-ids");
  const slice = value("slice") ?? "small";
  if (slice !== "small" && slice !== "full") throw new Error("--slice must be small or full");
  const mediaMode = value("media-mode") ?? "real";
  if (mediaMode !== "real" && mediaMode !== "synthetic") throw new Error("--media-mode must be real or synthetic");
  const write = (dir: string, file: string, data: unknown) => writeJson(join(dir, file), data, readonlyRoots);
  const stageMeta = (directory: string) => optionalJson<SemanticMeta>(join(directory, files.semantic));
  const load = <T>(dir: string, file: string, contract: "cleanSourceBundle" | "workProfile"): T[] => {
    const path = join(dir, file);
    const rows = readJson<T[]>(path);
    if (!Array.isArray(rows) || !rows.length) throw new Error(`Expected a non-empty array: ${path}`);
    for (const row of rows) checkContract(contract, row, path);
    return rows;
  };
  const step0 = (directory: string) => {
    const mode = command === "step0" ? value("semantic-mode") ?? "rule" : semantic.semanticMode;
    if (mode !== "rule" && mode !== "llm") throw new Error("--semantic-mode must be rule or llm");
    const bundles = cleanSourceBundles({
      preparedDir: requireArg("prepared-dir"), mediaRoot: requireArg("media-root"), outDir: directory, slice, seriesIds, workIds, semanticMode: mode,
    });
    write(directory, files.bundles, bundles);
    return bundles;
  };
  const step1 = async (bundles: CleanSourceBundle[], directory: string) => {
    const profiles: WorkProfile[] = [];
    let next = 0;
    let done = 0;
    async function worker() {
      while (next < bundles.length) {
        const index = next++;
        const bundle = bundles[index];
        try {
          profiles[index] = await extractWorkProfileAsync(bundle, semanticOptions);
        } catch (error) {
          next = bundles.length;
          throw error;
        }
        console.log(`step1 [${++done}/${bundles.length}] ${bundle.work.workId}`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, bundles.length) }, worker));
    write(directory, files.profiles, profiles);
    write(directory, "quality-report.json", quality.toReport());
    write(directory, files.semantic, semanticMeta);
    return profiles;
  };
  const prep = async (profiles: WorkProfile[], input: string, directory: string) => {
    const prepared = await prepareOfflineMedia(profiles, {
      mediaRoot: requireArg("media-root"), outDir: directory, mediaMode, errataOverlayPath: value("errata"), readonlyRoots,
    });
    write(directory, files.profiles, prepared);
    write(directory, files.semantic, stageMeta(input) ?? semanticMeta);
    return prepared;
  };
  const step2 = async (profiles: WorkProfile[], input: string, directory: string) => {
    const found = new Set(profiles.map(profile => profile.work.seriesId));
    const descriptions = ENGLISH_SERIES.filter(series => found.has(series.seriesId));
    if (descriptions.length !== found.size) throw new Error("Step 2 found an unrecognized English series");
    for (const series of descriptions) {
      const graph = await buildSeriesGraphAsync(series, profiles.filter(profile => profile.work.seriesId === series.seriesId),
        DEFAULT_ENGLISH_TAXONOMIES, semanticOptions);
      carryMedia(graph.atoms, input, directory, readonlyRoots);
      const safeId = encodeURIComponent(series.seriesId.replace(/^series:/, ""));
      write(directory, join(files.graphs, safeId + ".json"), graph);
    }
    write(directory, files.semantic, combineSemantic(semanticMeta, stageMeta(input)));
  };
  const step3 = async (graphs: SeriesGraph[], directory: string) => {
    const bridge = await buildShelfBridgeWithMode(graphs, semanticOptions);
    write(directory, files.bridge, bridge);
    write(directory, files.semantic, semanticMeta);
    return bridge;
  };
  const pack = (graphs: SeriesGraph[], source: string, directory: string, bridge?: ShelfBridge, bridgeMeta?: SemanticMeta) => {
    if (bridge && (bridge.seriesIds.length !== graphs.length || graphs.some(graph => !bridge.seriesIds.includes(graph.series.seriesId)))) {
      throw new Error("The shelf bridge must match the series being packed");
    }
    const pkg = assembleKnowledgeGraphPackage({ seriesGraphs: graphs, taxonomies: DEFAULT_ENGLISH_TAXONOMIES, shelfBridge: bridge });
    const path = outputPath(join(directory, files.pack), readonlyRoots);
    const metaPath = outputPath(join(directory, "build-meta.json"), readonlyRoots);
    const provenance = combineSemantic(bridgeMeta ?? semanticMeta, stageMeta(source));
    carryMedia(pkg.atoms, source, directory, readonlyRoots);
    writeKnowledgeGraphSqlite(path, pkg);
    writeJson(metaPath, {
      builtAt: pkg.generatedAt, ...provenance, seriesIds: pkg.series.map(series => series.seriesId),
      workCount: pkg.works.length, atomCount: pkg.atoms.length, conceptCount: pkg.concepts.length,
    }, readonlyRoots);
    console.log(`${path} · ${pkg.works.length} works · ${pkg.atoms.length} atoms · ${pkg.concepts.length} concepts`);
  };

  switch (command) {
    case "step0": step0(outDir); break;
    case "step1": await step1(load<CleanSourceBundle>(requireArg("in-dir"), files.bundles, "cleanSourceBundle"), outDir); break;
    case "prep-media": {
      const input = requireArg("in-dir");
      await prep(load<WorkProfile>(input, files.profiles, "workProfile"), input, outDir);
      break;
    }
    case "step2": {
      const input = requireArg("in-dir");
      await step2(load<WorkProfile>(input, files.profiles, "workProfile"), input, outDir);
      break;
    }
    case "step3": await step3(loadSeriesGraphs(requireArg("in-dir")), outDir); break;
    case "pack": {
      const input = requireArg("step2-dir");
      const graphs = loadSeriesGraphs(input);
      if (seriesIds && seriesIds.length !== 1) throw new Error("pack --series takes one series ID");
      const selected = seriesIds ? graphs.filter(graph => graph.series.seriesId === seriesIds[0]) : graphs;
      if (!selected.length) throw new Error(`Series not found in Step 2: ${seriesIds?.[0]}`);
      const bridgePath = value("step3-file");
      const bridge = bridgePath ? readJson<ShelfBridge>(bridgePath) : undefined;
      if (bridge) checkContract("shelfBridge", bridge, bridgePath!);
      pack(selected, input, outDir, bridge, bridgePath ? stageMeta(dirname(bridgePath)) : undefined);
      break;
    }
    case "adapt-tv-bank": {
      const deliveryFile = requireArg("delivery");
      const delivery = readJson<WeeklyDeliveryBundle>(deliveryFile);
      checkContract("weeklyDeliveryBundle", delivery, deliveryFile);
      const bankId = value("bank-id") ?? `weekly-${delivery.plan.weekLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      const version = value("version") ?? "v1";
      const adapted = adaptAssessmentSetToTvBank({
        assessmentSet: delivery.assessmentSet,
        preparedMediaDir: value("prepared-media-dir"),
        mediaRoot: value("media-root"),
        bankId,
        version,
        title: `${delivery.plan.weekLabel} · 客厅刷题包`,
        curriculumId: delivery.plan.curriculumId,
      });
      write(outDir, `${bankId}.json`, adapted.bankData);
      const zipPath = outputPath(join(outDir, `${bankId}-${version}.zip`), readonlyRoots);
      mkdirSync(dirname(zipPath), { recursive: true });
      writeFileSync(zipPath, adapted.zipBytes);
      console.log(`${zipPath} · ${adapted.bankData.questions.length} questions · skipped ${adapted.skippedItemIds.length}`);
      break;
    }
    case "run-all": {
      const bundles = step0(join(outDir, "step0"));
      const profileDir = join(outDir, "step1");
      const profiles = await step1(bundles, profileDir);
      const mediaDir = join(outDir, "prep-media");
      const prepared = await prep(profiles, profileDir, mediaDir);
      const graphDir = join(outDir, "step2");
      await step2(prepared, mediaDir, graphDir);
      const graphs = loadSeriesGraphs(graphDir);
      const bridge = await step3(graphs, join(outDir, "step3"));
      pack(graphs, graphDir, outDir, bridge);
      write(outDir, "quality-report.json", quality.toReport(bridge.cycleReviewQueue));
      break;
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runGraphCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
