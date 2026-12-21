import { findReaderNarration, inspectGraphCatalog } from "./pipeline/inspect.js";
import { detectRuntimeCapabilities, formatCatalogPlanSummary, planMaterial } from "./pipeline/planner.js";
import { DEFAULT_CAPABILITIES, executePipelineStep, speechDefaults } from "./pipeline/capabilities/index.js";
import { semanticHash } from "./semantic-cache.js";
import type { PipelineGoal } from "./pipeline/types.js";
import { createTaskScheduler, estimateSeriesWeight, estimateWorkWeight, runWeightedPool } from "./task-scheduler.js";
import { QualityReportCollector } from "./step1-validator.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { WeeklyDeliveryBundle } from "@education-software/contracts";
import type { GraphSeries, LearningAtom } from "@education-software/contracts/graph-protocol";
import type { CleanSourceBundle, SeriesGraph, ShelfBridge, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import {
  assembleKnowledgeGraphPackage, DEFAULT_ENGLISH_TAXONOMIES, exportKnowledgeGraphPackage, exportSeriesPackSlice,
  sanitizeKnowledgeGraphPackage, SqliteKnowledgeGraphClient, writeKnowledgeGraphSqlite,
} from "@education-software/knowledge-graph";
import { createLegacyEnglishSeriesPlans } from "../intake/legacy-plans.js";
import { planSeries, scanSeries } from "../intake/intake-planner.js";
import { discoverSeriesPlans, readSeriesPlan, seriesPlanPath, writeSeriesPlan } from "../intake/series-registry.js";
import { runLayer0Task, resolveLayer0Asr, type Extraction } from "../pipeline/layer0-runner.js";
import { cleanSeriesCache } from "../pipeline/clean-cache.js";
import { loadReferenceTrackAlignments, runReferenceTrackAlignments } from "../pipeline/reference-tracks.js";
import { checkContract } from "../contract.js";
import { outputPath } from "../output-path.js";
import { optionalJson, readJson, writeJson } from "./io.js";
import { prepareVideosForBrowser } from "./prepare-videos.js";
import type { PreparedReaderPage } from "./media-render.js";
import { buildStructuredReaderPack } from "./extract-readers.js";
import { enrichReaderPacks } from "./enrich-readers.js";
import { digitizeV23Graph } from "./digitize-v23.js";
import { readStep1Override, repairStep1 } from "./step1-repair.js";
import { repairPu1 } from "./repair-pu1.js";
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
  "clean-cache": ["series", "runtime-dir", "content-root", "dry-run", "force"],
  "extract-layer0": ["prepared-dir", "media-root", "runtime-dir", "series", "task", "work-ids", "force", "concurrency", "config",
    "llm-base-url", "llm-model", "llm-api-key", "semantic-mode"],
  "intake-scan": ["prepared-dir", "series-key", "media-root", "source-roots"],
  "intake-plan": ["prepared-dir", "series-key", "subject-id", "title", "genre-hint", "config", "llm-base-url", "llm-api-key", "llm-model", "cache-dir"],
  "init-legacy-plans": ["prepared-dir"],
  plan: ["graph-db", "media-root", "reader-packs", "video-cache", "series", "work-ids", "goals", "force", "json", "config", "semantic-mode", "llm-base-url", "llm-model"],
  "repair-pu1": ["runtime-dir", "prepared-dir", "media-root", "work-ids", "llm-base-url", "llm-model", "llm-api-key", "concurrency"],
  "digitize-v23": ["graph-db", "media-root", "out-dir", "llm-base-url", "llm-model", "llm-api-key", "llm-cache-dir",
    "tts-provider", "tts-voice", "tts-base-url", "concurrency", "config", "work-ids"],
  "enrich-readers": ["reader-packs", "cache-dir", "llm-base-url", "llm-model", "llm-api-key", "concurrency", "force", "config", "work-ids"],
  "extract-readers": ["graph-db", "media-root", "out-dir", "work-ids", "series", "prepared-dir", "cache-dir", "concurrency", "align-mode", "config"],
  "prepare-videos": ["graph-db", "media-root", "out-dir", "series", "concurrency", "force"],
  step0: ["semantic-mode", "prepared-dir", "media-root", "out-dir", ...selectionArgs],
  step1: ["in-dir", "out-dir", "media-root", "concurrency", ...semanticArgs],
  "repair-step1": ["in-dir", "out-dir", "work-ids", "config", "llm-base-url", "llm-model", "media-root", "llm-cache-dir"],
  "prep-media": ["concurrency", "in-dir", "media-root", "out-dir", "media-mode", "errata"],
  step2: ["prepared-dir", "concurrency", "in-dir", "out-dir", ...semanticArgs],
  step3: ["concurrency", "in-dir", "out-dir", "prepared-dir", "series", "base-graph", ...semanticArgs],
  "check-llm": semanticArgs,
  sanitize: ["in", "out"],
  pack: ["step2-dir", "step3-file", "out-dir", "series"],
  "adapt-tv-bank": ["delivery", "prepared-media-dir", "media-root", "bank-id", "version", "out-dir"],
  "run-all": ["base-graph", "cache-dir", "prepared-dir", "media-root", "out-dir", "media-mode", "errata", "concurrency", ...selectionArgs, ...semanticArgs],
} as const;
const usage = `Usage: npm --workspace=content-pipeline run graph-cli -- <command>

  clean-cache [--series <keys>] [--runtime-dir <dir>] [--content-root <dir>] [--dry-run] [--force]
  intake-scan --prepared-dir <dir> --series-key <key> --media-root <dir> --source-roots <dir1,dir2>
  extract-layer0 --prepared-dir <dir> --media-root <dir> --series <key> --task <taskId> [--work-ids <csv>] [--runtime-dir <dir>] [--config <file>] [--force]
  intake-plan --prepared-dir <dir> --series-key <key> [--subject-id english] [--title <title>] [--genre-hint <genre>] --config <file>
  init-legacy-plans --prepared-dir <dir>
  plan --graph-db <sqlite> --media-root <dir> [--reader-packs <dir>] [--video-cache <dir>] [--series <ids>]
       [--work-ids <ids>] [--goals <list>] [--force] [--json] [semantic options]
  repair-pu1 --runtime-dir <dir> --prepared-dir <dir> --media-root <dir> [--work-ids <csv>]
             [--llm-base-url <url> --llm-model <model> [--llm-api-key <key>]] [--concurrency <n>]
  digitize-v23 --graph-db <sqlite> --media-root <dir> --out-dir <dir> [--llm-base-url <url> --llm-model <model>]
               [--llm-api-key <key>] [--llm-cache-dir <dir>] [--tts-provider doubao|openai|none] [--tts-voice <voice>] [--concurrency <n>]
  enrich-readers --reader-packs <dir> --cache-dir <dir> [--llm-base-url <url> --llm-model <model> --llm-api-key <key>] [--concurrency <n>] [--force]
  extract-readers --graph-db <sqlite> --media-root <dir> --out-dir <dir> [--work-ids <ids>] [--series <ids>] [--concurrency <n>]
                  [--prepared-dir <dir>] [--cache-dir <dir>] [--align-mode whisper|silence]
  prepare-videos --graph-db <sqlite> --media-root <dir> --out-dir <dir> [--series <ids>] [--concurrency <n>] [--force]
  step0 --prepared-dir <dir> --media-root <dir> --out-dir <dir> [selection options] [--semantic-mode rule|llm]
  step1 --in-dir <step0Dir> --out-dir <dir> [--media-root <dir>] [--concurrency <n>] [semantic options]
  repair-step1 --in-dir <step0Dir> --out-dir <step1Dir> --config <file> [--work-ids <csv>] [--media-root <dir>]
  prep-media --in-dir <step1Dir> --media-root <dir> --out-dir <dir> [--concurrency <n>] [--media-mode real|synthetic] [--errata <path>]
  step2 --in-dir <step1OrPreppedDir> --out-dir <dir> [--concurrency <n>] [semantic options]
  step3 --in-dir <step2Dir> --out-dir <dir> [--series <id> --prepared-dir <dir> [--base-graph <sqlite>]] [--concurrency <n>] [semantic options]
  check-llm [semantic options]
  sanitize --in <sqlite> --out <sqlite>
  pack --step2-dir <dir> [--step3-file <path>] --out-dir <dir> [--series <id>]
  run-all [--base-graph <sqlite>] --prepared-dir <dir> --media-root <dir> --out-dir <dir> [--concurrency <n>] [selection options]
          [--media-mode real|synthetic] [--errata <path>] [--cache-dir <dir>] [semantic options]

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

export async function runGraphCli([command, ...args]: string[]): Promise<void> {
  if (!command || ["--help", "-h"].includes(command) || args.some(arg => ["--help", "-h"].includes(arg))) {
    console.log(usage);
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown graph command: ${command}\n${usage}`);
  const { values } = parseArgs({
    args: command === "clean-cache" && args[0] === "--" ? args.slice(1) : args,
    options: Object.fromEntries(commands[command as keyof typeof commands].map(key => [key, { type: ["force", "json", "dry-run"].includes(key) ? "boolean" : "string" }])),
  });
  const value = (key: string) => typeof values[key] === "string" ? values[key] : undefined;
  const requireArg = (key: string) => {
    const arg = value(key);
    if (!arg) throw new Error(`--${key} is required`);
    return arg;
  };
  const list = (key: string) => value(key)?.split(",").map(id => id.trim()).filter(Boolean);
  if (command === "clean-cache") {
    const studio = join(value("runtime-dir") ?? resolve(import.meta.dirname, "../../../runtime-data/english-v6"), "studio");
    const contentRoot = value("content-root") ?? "/data/edu-content";
    const keys = list("series") ?? readdirSync(studio, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
    const series = keys.map(seriesKey => {
      if (!/^[\w-]+$/.test(seriesKey)) throw new Error(`无效系列标识: ${seriesKey}`);
      return cleanSeriesCache({ seriesKey, seriesRuntimeDir: join(studio, seriesKey), contentRoot,
        dryRun: values["dry-run"] === true, force: values.force === true });
    });
    console.log(JSON.stringify({ freedBytes: series.reduce((sum, item) => sum + item.freedBytes, 0), series }, null, 2));
    return;
  }
  if (command === "extract-layer0") {
    const preparedDir = requireArg("prepared-dir"), key = requireArg("series").replace(/^series:/, "");
    const plan = readSeriesPlan(preparedDir, key);
    const configPath = value("config");
    const { llm, concurrency } = resolvePipelineConfig({ configPath, concurrencyOverride: value("concurrency"),
      modeOverride: value("semantic-mode") ?? (value("llm-model") ? "llm" : undefined),
      llmOverride: { baseUrl: value("llm-base-url"), model: value("llm-model"), apiKey: value("llm-api-key") } });
    if (llm && ["127.0.0.1", "localhost"].includes(new URL(llm.baseUrl).hostname)) llm.timeoutMs = Math.max(llm.timeoutMs, 360_000);
    await runLayer0Task({ plan, preparedDir, mediaRoot: requireArg("media-root"), taskId: requireArg("task"),
      runtimeDir: value("runtime-dir") ?? join(preparedDir, "series", key, "runtime"), concurrency, workIds: list("work-ids"),
      llmConfig: llm, asrConfig: resolveLayer0Asr(configPath), force: values.force === true, log: console.log });
    return;
  }
  if (command === "intake-scan" || command === "intake-plan") {
    const location = { preparedDir: requireArg("prepared-dir"), seriesKey: requireArg("series-key") };
    if (command === "intake-scan") {
      const inventory = await scanSeries({ ...location, mediaRoot: requireArg("media-root"),
        sourceRoots: requireArg("source-roots").split(",").map(s => s.trim()) });
      console.log(JSON.stringify(inventory));
      return;
    }
    const { llm } = resolvePipelineConfig({ configPath: value("config"), modeOverride: "llm",
      llmOverride: { baseUrl: value("llm-base-url"), model: value("llm-model"), apiKey: value("llm-api-key") } });
    if (llm && ["127.0.0.1", "localhost"].includes(new URL(llm.baseUrl).hostname)) llm.timeoutMs = Math.max(llm.timeoutMs, 360_000);
    const { plan, board } = await planSeries({ ...location, llmConfig: llm!, subjectId: value("subject-id") ?? "english",
      title: value("title"), genreHint: value("genre-hint"), cacheDir: value("cache-dir"), log: console.error });
    console.log(JSON.stringify({ plan, board }));
    return;
  }
  if (command === "init-legacy-plans") {
    const dir = requireArg("prepared-dir");
    for (const plan of createLegacyEnglishSeriesPlans(dir)) {
      if (!existsSync(seriesPlanPath(dir, plan.seriesKey))) writeSeriesPlan(dir, plan);
    }
    return;
  }
  if (command === "repair-pu1") {
    const baseUrl = value("llm-base-url"), model = value("llm-model");
    const { llm, concurrency } = resolvePipelineConfig({ defaultMode: baseUrl || model ? "llm" : "rule",
      concurrencyOverride: value("concurrency"), llmOverride: { baseUrl, model, apiKey: value("llm-api-key") ?? "local-proxy", timeoutMs: 300_000 } });
    console.log(JSON.stringify(await repairPu1({ runtimeDir: requireArg("runtime-dir"), preparedDir: requireArg("prepared-dir"),
      mediaRoot: requireArg("media-root"), workIds: list("work-ids"), llmConfig: llm, concurrency })));
    return;
  }
  if (command === "plan") {
    const goals = list("goals") as PipelineGoal[] | undefined;
    for (const goal of goals ?? []) {
      if (!DEFAULT_CAPABILITIES.some(c => c.goal === goal)) throw new Error(`Unknown pipeline goal: ${goal}`);
    }
    const inspections = await inspectGraphCatalog({ graphDb: requireArg("graph-db"), mediaRoot: requireArg("media-root"),
      readerPacksDir: value("reader-packs"), videoCacheDir: value("video-cache"),
      seriesIds: list("series")?.flatMap(id => [id, seriesId(id)]), workIds: list("work-ids") });
    const baseUrl = value("llm-base-url"), model = value("llm-model");
    const configured = value("config") || value("semantic-mode") || baseUrl || model;
    const { llm } = resolvePipelineConfig({ configPath: value("config"), modeOverride: value("semantic-mode"),
      llmOverride: { baseUrl, model }, defaultMode: baseUrl || model ? "llm" : "rule" });
    const runtime = detectRuntimeCapabilities(configured && !llm ? { hasLlmText: false, hasLlmVision: false } : { llmConfig: llm });
    const plans = inspections.map(i => planMaterial(i, { runtime, goals, force: values.force === true }));
    console.log(values.json ? JSON.stringify(plans) : formatCatalogPlanSummary(plans));
    return;
  }
  if (command === "digitize-v23" || command === "enrich-readers") {
    const enrich = command === "enrich-readers";
    const baseUrl = value("llm-base-url"), model = value("llm-model"), apiKey = value("llm-api-key");
    const { llm: llmConfig, concurrency } = resolvePipelineConfig({ defaultMode: enrich || baseUrl || model || apiKey ? "llm" : "rule",
      configPath: value("config"), modeOverride: enrich ? "llm" : undefined,
      concurrencyOverride: value("concurrency") ?? (enrich ? 6 : undefined), llmOverride: { baseUrl, model, apiKey } });
    if (enrich) {
      console.log(JSON.stringify(await enrichReaderPacks({ readerPacksDir: requireArg("reader-packs"), workIds: list("work-ids"),
        cacheDir: requireArg("cache-dir"), llmConfig, concurrency, force: values.force === true })));
      return;
    }
    const ttsProvider = value("tts-provider") ?? "none";
    if (ttsProvider !== "none" && ttsProvider !== "doubao" && ttsProvider !== "openai") throw new Error("Invalid --tts-provider");
    console.log(JSON.stringify(await digitizeV23Graph({ graphDb: requireArg("graph-db"), mediaRoot: requireArg("media-root"),
      outDir: requireArg("out-dir"), llmConfig, llmCacheDir: value("llm-cache-dir"), ttsProvider,
      workIds: list("work-ids"), ttsApiKey: process.env.PIPELINE_TTS_API_KEY,
      ttsBaseUrl: value("tts-base-url"), ttsVoice: value("tts-voice"), concurrency })));
    return;
  }
  if (command === "sanitize") {
    const input = requireArg("in");
    const output = outputPath(requireArg("out"), [input]);
    writeKnowledgeGraphSqlite(output, sanitizeKnowledgeGraphPackage(exportKnowledgeGraphPackage(input)));
    return;
  }
  const semantic = resolvePipelineConfig({
    configPath: value("config"), modeOverride: command === "repair-step1" ? "llm" : command === "step0" ? undefined : value("semantic-mode"),
    concurrencyOverride: value("concurrency"),
    llmOverride: { baseUrl: value("llm-base-url"), model: value("llm-model") },
    defaultMode: command === "check-llm" ? "llm" : "rule",
  });
  const scheduler = createTaskScheduler(semantic.concurrency);
  const llmConfig = semantic.llm;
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
    runLimited: scheduler.llmLimit, runMedia: scheduler.mediaLimit,
    quality,
    semanticMode: semantic.semanticMode, llmConfig, mediaRoot, readonlyRoots,
    cacheDir: llmConfig ? outputPath(value("llm-cache-dir") ?? join(outDir, "llm-cache"), readonlyRoots) : undefined,
  };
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
  const plans = value("prepared-dir") ? discoverSeriesPlans(requireArg("prepared-dir")) : [];
  const step0 = (directory: string) => {
    const mode = command === "step0" ? value("semantic-mode") ?? "rule" : semantic.semanticMode;
    if (mode !== "rule" && mode !== "llm") throw new Error("--semantic-mode must be rule or llm");
    const bundles = cleanSourceBundles({
      preparedDir: requireArg("prepared-dir"), mediaRoot: requireArg("media-root"), outDir: directory, plans, slice, seriesIds, workIds, semanticMode: mode,
    });
    write(directory, files.bundles, bundles);
    return bundles;
  };
  const step1 = async (bundles: CleanSourceBundle[], directory: string) => {
    console.log(`step1: ${bundles.length} works · ${scheduler.concurrency} workers (LPT)`);
    const failures: { workId: string; error: string }[] = [];
    const results = await runWeightedPool(bundles, {
      concurrency: scheduler.concurrency, weight: estimateWorkWeight,
      worker: async bundle => {
        try {
          const override = llmConfig && readStep1Override(directory, bundle, quality);
          return override ?? await extractWorkProfileAsync(bundle, { ...semanticOptions, artifactsDir: directory });
        } catch (error) {
          const failure = { workId: bundle.work.workId, error: error instanceof Error ? error.message : String(error) };
          failures.push(failure);
          write(directory, "failed-works.json", failures);
          console.error("step1 failed", failure);
        }
      },
      onDone: ({ item, workerId, done, total }) => console.log(`step1 [W${workerId} · ${done}/${total}] ${item.work.workId}`),
    });
    write(directory, "quality-report.json", quality.toReport());
    const profiles = results.filter(profile => profile !== undefined);
    if (failures.length) {
      write(directory, "work-profiles.partial.json", profiles);
      throw new Error(`step1: ${failures.length}/${bundles.length} failed, see failed-works.json: ` +
        failures.map(f => f.workId).join(", ") + " — " + failures[0].error);
    }
    write(directory, "genres.json", Object.fromEntries(bundles.map(b => [b.work.seriesId, b.genre])));
    write(directory, files.profiles, profiles);
    rmSync(outputPath(join(directory, "work-profiles.partial.json"), readonlyRoots), { force: true });
    rmSync(outputPath(join(directory, "failed-works.json"), readonlyRoots), { force: true });
    write(directory, files.semantic, semanticMeta);
    return profiles;
  };
  const prep = async (profiles: WorkProfile[], input: string, directory: string) => {
    const prepared = await prepareOfflineMedia(profiles, {
      artifactsDir: directory,
      concurrency: scheduler.mediaConcurrency,
      mediaRoot: requireArg("media-root"), outDir: directory, mediaMode, errataOverlayPath: value("errata"), readonlyRoots,
    });
    const genres = optionalJson(join(input, "genres.json"));
    if (genres) write(directory, "genres.json", genres);
    write(directory, files.profiles, prepared);
    write(directory, files.semantic, stageMeta(input) ?? semanticMeta);
    return prepared;
  };
  const unchanged = new Set<string>();
  const step2 = async (profiles: WorkProfile[], input: string, directory: string) => {
    const found = new Set(profiles.map(profile => profile.work.seriesId));
    const seriesProfiles = (id: string) => profiles.filter(profile => profile.work.seriesId === id);
    const genres = optionalJson<Record<string, GraphSeries["genre"]>>(join(input, "genres.json"));
    const descriptions = [...found].map((seriesId): GraphSeries => {
      const known = plans.find(s => s.seriesId === seriesId) ?? ENGLISH_SERIES.find(s => s.seriesId === seriesId);
      if (known) return { seriesId, subjectId: known.subjectId, title: known.title, genre: known.genre };
      const atoms = seriesProfiles(seriesId).flatMap(p => p.atoms);
      const genre = genres?.[seriesId] ?? (atoms.some(a => a.atomType === "reader_text") ? "graded_reader"
        : atoms.some(a => a.atomType === "chapter_reading") ? "chapter_book"
        : atoms.some(a => a.atomType === "episode_full") ? "authentic_video" : "structured_textbook");
      return { seriesId, subjectId: "english", title: seriesId.slice(7), genre };
    });
    await runWeightedPool(descriptions, {
      concurrency: scheduler.concurrency,
      weight: series => estimateSeriesWeight(seriesProfiles(series.seriesId), series.genre),
      worker: async series => {
        const graph = await buildSeriesGraphAsync(series, seriesProfiles(series.seriesId),
          DEFAULT_ENGLISH_TAXONOMIES, { ...semanticOptions, artifactsDir: directory });
        carryMedia(graph.atoms, input, directory, readonlyRoots);
        const key = plans.find(p => p.seriesId === series.seriesId)?.seriesKey ?? series.seriesId.replace(/^series:/, "");
        const file = join(files.graphs, encodeURIComponent(key) + ".json");
        if (command === "run-all" && seriesIds) {
          const previous = optionalJson<SeriesGraph>(join(directory, file));
          if (previous && JSON.stringify({ ...previous, generatedAt: graph.generatedAt }) === JSON.stringify(graph)) {
            unchanged.add(series.seriesId);
          }
        }
        write(directory, file, graph);
      },
      onDone: ({ item, workerId, done, total }) => console.log(`step2 [W${workerId} · ${done}/${total}] ${item.seriesId}`),
    });
    write(directory, files.semantic, combineSemantic(semanticMeta, stageMeta(input)));
  };
  const step3 = async (graphs: SeriesGraph[], directory: string) => {
    const [bridge] = await Promise.all([
      buildShelfBridgeWithMode(graphs, semanticOptions),
      runReferenceTrackAlignments({ seriesGraphs: graphs, plans, llmOptions: semanticOptions, step3Dir: directory, readonlyRoots }),
    ]);
    write(directory, files.bridge, bridge);
    write(directory, files.semantic, semanticMeta);
    return bridge;
  };
  const pack = (graphs: SeriesGraph[], source: string, directory: string, bridge?: ShelfBridge, bridgeMeta?: SemanticMeta,
    mediaSeries?: Set<string>) => {
    if (bridge && (bridge.seriesIds.length !== graphs.length || graphs.some(graph => !bridge.seriesIds.includes(graph.series.seriesId)))) {
      throw new Error("The shelf bridge must match the series being packed");
    }
    const pkg = assembleKnowledgeGraphPackage({ seriesGraphs: graphs, taxonomies: DEFAULT_ENGLISH_TAXONOMIES, shelfBridge: bridge });
    const path = outputPath(join(directory, files.pack), readonlyRoots);
    const metaPath = outputPath(join(directory, "build-meta.json"), readonlyRoots);
    const provenance = combineSemantic(bridgeMeta ?? semanticMeta, stageMeta(source));
    pkg.lessons = graphs.flatMap(graph => graph.lessons ?? []);
    pkg.exerciseSets = graphs.flatMap(graph => graph.exerciseSets ?? []);
    const current = new Set(graphs.filter(g => !mediaSeries || mediaSeries.has(g.series.seriesId))
      .flatMap(g => g.works.map(w => w.workId)));
    carryMedia(pkg.atoms.filter(a => current.has(a.workId)), source, directory, readonlyRoots);
    const packed = new Set(pkg.series.map(series => series.seriesId));
    const bridgePath = value("step3-file");
    const step3Dir = bridgePath ? dirname(bridgePath) : existsSync(join(directory, "step3/reference-tracks"))
      ? join(directory, "step3") : join(dirname(source), "step3");
    const alignments = loadReferenceTrackAlignments(step3Dir, plans).filter(row => packed.has(row.seriesId));
    writeKnowledgeGraphSqlite(path, pkg, alignments);
    writeJson(metaPath, {
      builtAt: pkg.generatedAt, ...provenance, seriesIds: pkg.series.map(series => series.seriesId),
      workCount: pkg.works.length, atomCount: pkg.atoms.length, conceptCount: pkg.concepts.length,
    }, readonlyRoots);
    console.log(`${path} · ${pkg.works.length} works · ${pkg.atoms.length} atoms · ${pkg.concepts.length} concepts`);
  };

  const cacheDir = outputPath(value("cache-dir") ?? join(outDir, ".cache"), readonlyRoots);
  async function extractReaders(graphDb: string, directory: string, seriesIds?: string[], workIds?: string[]) {
    const root = requireArg("media-root");
    const client = SqliteKnowledgeGraphClient.open(graphDb);
    try {
      const { works, series, atoms, appearances, concepts, assets } = client.readCatalogSnapshot();
      const readers = new Set(series.filter(s => (s.genre === "graded_reader" || s.genre === "chapter_book")
        && (!seriesIds || seriesIds.includes(s.seriesId))).map(s => s.seriesId));
      const selected = works.filter(w => readers.has(w.seriesId) && (!workIds || workIds.includes(w.workId)));
      for (const id of workIds ?? []) {
        if (!selected.some(w => w.workId === id)) throw new Error(`Reader not found: ${id}`);
      }
      const readings = atoms.filter(a => a.atomType === "reader_text" || a.atomType === "chapter_reading");
      const prepared = value("prepared-dir");
      const readerPages = new Map<string, PreparedReaderPage[]>();
      for (const plan of plans) {
        if (!prepared || !readers.has(plan.seriesId) || plan.legacyAdapter || plan.genre !== "graded_reader") continue;
        const extracted = optionalJson<Extraction>(join(prepared, "series", plan.seriesKey, "extracted/extract_reader_pages.json"));
        for (const row of extracted?.works ?? []) {
          const book = row.books?.[0];
          if (book) readerPages.set(book.assetId, book.pages);
        }
      }
      const alignMode = value("align-mode");
      if (alignMode !== undefined && alignMode !== "silence" && alignMode !== "whisper") throw new Error("Invalid --align-mode");
      const atomWorks = new Map(atoms.map(a => [a.atomId, a.workId]));
      const byId = new Map(assets.map(a => [a.assetId, a]));
      const byConcept = new Map(concepts.map(c => [c.conceptId, c]));
      const packs = await runWeightedPool(selected, {
        concurrency: scheduler.concurrency, weight: work => work.wordCount ?? 1,
        worker: async ({ workId, seriesId, title, durationMs }) => {
          const entries = readings.filter(a => a.workId === workId);
          const chapter = entries[0]?.atomType === "chapter_reading";
          const book = byId.get(entries[0]?.sourceAnchor.assetId);
          if (!book) throw new Error(`Book PDF missing for ${workId}`);
          const plan = plans.find(p => p.seriesId === seriesId && !p.legacyAdapter && p.genre === "graded_reader");
          const bound = plan?.works.find(w => w.workId === workId)?.assets.find(a => a.role === "reader_audio")?.assetIds[0];
          const audio = plan ? byId.get(bound ?? "") : findReaderNarration(assets, book, chapter ? workId : undefined);
          let audioRelPath = audio?.localRelPath;
          let audioPath = audioRelPath && join(root, audioRelPath);
          const pages = readerPages.get(book.assetId);
          if (!audioPath && !bound && pages && plan?.fallbackSelections?.align_reader_audio === "accept") {
            const text = pages.map(p => p.text).join("\n").trim();
            if (!text) throw new Error(`No narration text for ${workId}`);
            const { model, voice } = speechDefaults("doubao");
            audioRelPath = `prepared-media/${plan.seriesKey}-audio/${semanticHash([model, voice, text])}.mp3`;
            audioPath = outputPath(join(dirname(directory), audioRelPath), readonlyRoots);
            if (!existsSync(audioPath)) await executePipelineStep({ capabilityIds: ["audio_tts_synthesize"] },
              { speech: { provider: "doubao", text, voice, outputPath: audioPath } });
          }
          if (!audioPath) throw new Error(`Narration missing for ${workId}`);
          const data = chapter && prepared ? optionalJson<{ pageText?: PreparedReaderPage[]; author?: string }>(
            join(prepared, "05-flyguy/books", workId + ".json")) : undefined;
          const preExtractedPages = chapter ? data?.pageText ?? entries.map(a => ({
            pdfPage: a.sourceAnchor.pdfPage!, text: a.passage || a.sourceAnchor.quote || a.title || "",
          })) : pages;
          const coverText = data?.author ? `${title}${/[.!?]$/.test(title) ? "" : "."} Written by ${data.author}.` : title;
          const ids = new Set(appearances.filter(a => atomWorks.get(a.atomId) === workId).map(a => a.conceptId));
          const pack = await buildStructuredReaderPack({ workId, seriesId, title, outDir: directory, readonlyRoots,
            preExtractedPages, coverText, cacheDir, alignMode, llmConfig,
            pdfPath: join(root, book.localRelPath), audioPath,
            audioAssetId: audio?.assetId, audioRelPath, durationMs: audio?.durationMs || durationMs,
            concepts: [...ids].map(id => byConcept.get(id)!) });
          return { workId, seriesId, title, pageCount: pack.pageCount, relPath: workId + ".json" };
        },
      });
      const existing = (seriesIds || workIds) && optionalJson<{ packs: typeof packs }>(join(directory, "index.json"));
      const merged = new Map(existing?.packs.map(p => [p.workId, p]));
      for (const pack of packs) merged.set(pack.workId, pack);
      write(directory, "index.json", { generatedAt: new Date().toISOString(), packs: [...merged.values()] });
      return packs.length;
    } finally {
      client.close();
    }
  }

  switch (command) {
    case "step0": step0(outDir); break;
    case "step1": await step1(load<CleanSourceBundle>(requireArg("in-dir"), files.bundles, "cleanSourceBundle"), outDir); break;
    case "repair-step1": {
      const bundles = load<CleanSourceBundle>(requireArg("in-dir"), files.bundles, "cleanSourceBundle");
      const summary = await repairStep1(bundles, outDir, semanticOptions, workIds);
      console.log(JSON.stringify(summary));
      if (summary.failed || summary.errors) throw new Error("Step 1 repair incomplete. See failed-works.json and quality-report.json");
      break;
    }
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
    case "step3": {
      const input = requireArg("in-dir");
      if (!seriesIds) {
        await step3(loadSeriesGraphs(input), outDir);
        break;
      }
      const selected = new Set(seriesIds);
      const local = exportKnowledgeGraphPackage(join(outDir, files.pack));
      const base = value("base-graph") ? exportKnowledgeGraphPackage(requireArg("base-graph")) : undefined;
      const retained = base?.series.map(s => s.seriesId).filter(id => !selected.has(id)) ?? [];
      const graphs = [...seriesIds, ...retained].map(id => {
        const { seriesId: _, ...graph } = exportSeriesPackSlice(selected.has(id) ? local : base!, id, plans.find(p => p.seriesId === id));
        return graph;
      });
      const bridge = await step3(graphs, join(outDir, "step3"));
      pack(graphs, input, outDir, bridge, undefined, selected);
      write(outDir, "quality-report.json", { ...optionalJson<object>(join(outDir, "step1/quality-report.json")),
        generatedAt: new Date().toISOString(), cycleDowngrades: bridge.cycleReviewQueue });
      break;
    }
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
    case "prepare-videos": {
      const summary = await prepareVideosForBrowser({ graphDb: requireArg("graph-db"), mediaRoot: requireArg("media-root"),
        videoCacheDir: outDir, seriesIds, concurrency: value("concurrency") ? scheduler.concurrency : 2, force: values.force === true });
      console.log(JSON.stringify(summary));
      if (summary.failed) throw new Error(`${summary.failed} 个视频处理失败`);
      break;
    }
    case "extract-readers":
      if (!await extractReaders(requireArg("graph-db"), outDir, seriesIds, workIds)) throw new Error("图谱中没有可对齐的读本");
      break;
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
      const changed = new Set(bundles.map(b => b.work.seriesId));
      const local = join(outDir, files.pack);
      const bases = new Set<string>();
      if ((seriesIds || value("base-graph")) && existsSync(local)) bases.add(local);
      if (value("base-graph")) bases.add(requireArg("base-graph"));
      const graphs = loadSeriesGraphs(graphDir);
      const restored = new Set<string>();
      for (const path of bases) {
        const base = exportKnowledgeGraphPackage(path);
        for (const { seriesId: id } of base.series) {
          if (restored.has(id) || (changed.has(id) && !(path === local && unchanged.has(id)))) continue;
          const { seriesId: _, ...graph } = exportSeriesPackSlice(base, id, plans.find(p => p.seriesId === id));
          const existing = graphs.find(g => g.series.seriesId === id);
          if (!existing) {
            write(graphDir, join(files.graphs, encodeURIComponent(id.slice(7)) + ".json"), graph);
            graphs.push(graph);
          } else {
            const quizIds = new Set(graph.atoms.filter(a => a.atomType === "reader_quiz_item" && a.origin === "ai_derived")
              .map(a => a.atomId));
            for (const atom of existing.atoms) quizIds.delete(atom.atomId);
            existing.atoms.push(...graph.atoms.filter(a => quizIds.has(a.atomId)));
            existing.appearances.push(...graph.appearances.filter(a => quizIds.has(a.atomId)));
            existing.lessons = graph.lessons;
            existing.exerciseSets = graph.exerciseSets;
          }
          restored.add(id);
        }
      }
      const bridge = await step3(graphs, join(outDir, "step3"));
      pack(graphs, graphDir, outDir, bridge, undefined, changed);
      write(outDir, "quality-report.json", quality.toReport(bridge.cycleReviewQueue));
      if (mediaMode === "real") {
        const graphDb = join(outDir, files.pack), mediaRoot = requireArg("media-root");
        const readerPacksDir = join(outDir, "reader-packs");
        const videoCacheDir = join(outDir, "video-cache");
        const catalog = await inspectGraphCatalog({ graphDb, mediaRoot, readerPacksDir, videoCacheDir, seriesIds: [...changed] });
        const runtime = detectRuntimeCapabilities({ hasLlmText: !!llmConfig, hasLlmVision: !!llmConfig });
        const extract: string[] = [], enrich: string[] = [];
        const videos = new Set<string>();
        const digitize: string[] = [];
        for (const inspection of catalog) {
          const plan = planMaterial(inspection, { runtime, goals: ["reader_pack", "assessment_pack", "media_compat"] });
          const scheduled = new Set(plan.steps.flatMap(step => step.capabilityIds));
          // Alignment can fall back to silence timing and digitization can build rule-based sets.
          const needed = (id: string) => scheduled.has(id) || plan.skippedCapabilities.some(c => c.capabilityId === id);
          const { workId, hasAudio, readerPackReady, missingListeningAudioCount } = inspection;
          if (hasAudio && !readerPackReady && (needed("audio_align_known_text") || needed("translate_sentences"))) extract.push(workId);
          if ((scheduled.has("translate_sentences") || scheduled.has("extract_word_phrase_gloss")) &&
            (readerPackReady || hasAudio)) enrich.push(workId);
          if (needed("digitize_assessment_items") || scheduled.has("tag_assessment_concepts") ||
            (missingListeningAudioCount && scheduled.has("audio_tts_synthesize"))) digitize.push(workId);
          if (scheduled.has("video_compat_transcode")) videos.add(inspection.seriesId);
        }
        if (extract.length) await extractReaders(graphDb, readerPacksDir, undefined, extract);
        if (enrich.length) await enrichReaderPacks({ readerPacksDir, workIds: enrich, cacheDir, llmConfig, concurrency: scheduler.concurrency });
        if (digitize.length) await digitizeV23Graph({ workIds: digitize, graphDb, mediaRoot, outDir, llmConfig,
          llmCacheDir: semanticOptions.cacheDir, concurrency: scheduler.concurrency });
        if (videos.size) console.log(JSON.stringify(await prepareVideosForBrowser({ graphDb, mediaRoot, videoCacheDir, seriesIds: [...videos] })));
      }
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
