import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SeriesPlan } from "@education-software/contracts";
import type { CleanSourceBundle, SeriesGraph, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { assembleKnowledgeGraphPackage, exportKnowledgeGraphPackage, exportSeriesPackSlice,
  writeKnowledgeGraphSqlite, writeReferenceTrackAlignments } from "@education-software/knowledge-graph";
import { readConfig } from "../studio/config.js";
import { digitizeV23Graph } from "../v6/digitize-v23.js";
import { enrichReaderWork } from "../v6/enrich-readers.js";
import { alignReaderWork, assembleStructuredReaderPack } from "../v6/extract-readers.js";
import { optionalJson, readJson, writeJson } from "../v6/io.js";
import { prepareOfflineMedia } from "../v6/offline-media-prep.js";
import { executePipelineStep, speechDefaults } from "../v6/pipeline/capabilities/index.js";
import { findReaderNarration } from "../v6/pipeline/inspect.js";
import { prepareVideosForBrowser } from "../v6/prepare-videos.js";
import { profileBuilder } from "../v6/profile.js";
import { semanticHash } from "../v6/semantic-cache.js";
import { resolveOpenAiConfig } from "../v6/semantic-config.js";
import type { ChapterSource, ReaderSource, TextbookSource } from "../v6/source-data.js";
import { cleanSourceBundles } from "../v6/step0-clean.js";
import { extractWorkProfileAsync, type Step1Options } from "../v6/step1-extract.js";
import { diagnosticsOf, pipeline, restoreDiagnostics } from "../v6/step1-pipeline.js";
import { pu1 } from "../v6/step1-pu1.js";
import { raz } from "../v6/step1-raz.js";
import { QualityReportCollector } from "../v6/step1-validator.js";
import { buildSeriesGraphAsync } from "../v6/step2-series-graph.js";
import { buildShelfBridgeWithMode } from "../v6/step3-llm.js";
import { createLimiter } from "../v6/task-scheduler.js";
import { artifactFilePath, artifactIdOf, computeDigest, readArtifact, setArtifactManualLock, writeArtifact,
  type ArtifactManualLock, type StageId } from "./artifacts.js";
import { buildSeriesDagNodes, finished, stageReadiness, type DagNode } from "./dag-builder.js";
import { resolveLayer0Asr, runLayer0Task } from "./layer0-runner.js";
import { loadReferenceTrackAlignments, runReferenceTrackAlignments } from "./reference-tracks.js";
import { PipelineScheduler, ResourcePoolManager, type ResourcePoolId, type ScheduleStrategy } from "./scheduler.js";
import { PipelineStateDb, type TaskNode } from "./state-db.js";

type Roots = { preparedDir: string; runtimeDir: string };
type RunOptions = {
  stage?: StageId; nodeType?: string; workIds?: string[]; failedOnly?: boolean; force?: boolean; overrideLocked?: boolean;
  configPath: string; mediaRoot: string; contentRoot: string; extraTrackDirs?: string[]; log?: (line: string) => void;
};

async function extractBranch(source: CleanSourceBundle, node: DagNode, options: Step1Options) {
  const tasks = pipeline(source, options);
  const run = tasks.runArtifactNode;
  const boundary = Symbol();
  let selected: Promise<object> | undefined;
  tasks.runArtifactNode = async (producer, outputs, ...args) => {
    if (producer === node.nodeType) {
      selected = run(producer, outputs, ...args);
      await selected;
      throw boundary;
    }
    if (producer === "raz_targets" || producer === "pu_syllabus_concepts") return run(producer, outputs, ...args);
    throw boundary;
  };
  const builder = profileBuilder(source);
  try {
    if (source.genre === "graded_reader") await raz(builder, source.metadata as unknown as ReaderSource, tasks);
    else await pu1(builder, source.metadata as unknown as TextbookSource, tasks);
  } catch (error) {
    if (error !== boundary) throw error;
  }
  await selected;
}

export class PipelineEngine {
  readonly pools = new ResourcePoolManager();
  private readonly scheduler = new PipelineScheduler(this.pools);
  private readonly pending = new Set<string>();
  private readonly graphBuilds = new Map<string, Promise<SeriesGraph>>();
  private readonly dbPath: string;
  stateDb: PipelineStateDb;

  constructor(private readonly roots: Roots) {
    this.dbPath = join(roots.runtimeDir, "pipeline-state.sqlite");
    this.stateDb = new PipelineStateDb(this.dbPath);
  }

  getSchedulerStatus() { return this.scheduler.getStatus(); }

  setScheduleStrategy(strategy: ScheduleStrategy, limits?: Partial<Record<ResourcePoolId, number>>) {
    this.scheduler.setStrategy(strategy);
    if (limits) this.pools.updateLimits(limits);
    return this.getSchedulerStatus();
  }

  private directory(plan: SeriesPlan) { return join(this.roots.runtimeDir, "studio", plan.seriesKey); }

  private sync(plan: SeriesPlan) {
    const dag = buildSeriesDagNodes(plan, { preparedDir: this.roots.preparedDir, runtimeDir: this.directory(plan) });
    const previous = new Map(this.stateDb.listTaskNodes({ seriesKey: plan.seriesKey }).map(n => [n.nodeKey, n]));
    const blocked = new Set<string>();
    for (const node of dag.nodes) {
      const old = previous.get(node.nodeKey);
      previous.delete(node.nodeKey);
      if (old) {
        node.attemptCount = old.attemptCount;
        if (old.status === "running" || old.status === "failed") {
          node.status = old.status;
          node.lastError = old.lastError;
        }
      }
      if (node.status === "ready" && node.dependsOn.some(key => blocked.has(key))) node.status = "blocked";
      if (!finished(node)) blocked.add(node.nodeKey);
      for (const artifact of node.artifacts) this.stateDb.upsertArtifact(artifact);
    }
    if (previous.size) {
      const db = new DatabaseSync(this.dbPath);
      try {
        db.prepare("DELETE FROM task_nodes WHERE series_key = ? AND node_key IN (SELECT value FROM json_each(?))")
          .run(plan.seriesKey, JSON.stringify([...previous.keys()]));
      } finally { db.close(); }
    }
    this.stateDb.upsertTaskNodes(dag.nodes);
    dag.stageGates = stageReadiness(dag.nodes);
    return dag;
  }

  inspectSeries(plan: SeriesPlan) {
    const { seriesKey } = plan;
    const { stageGates, referenceTrackSummary, nodes } = this.sync(plan);
    const summaries = this.stateDb.summarizeByTaskType(seriesKey);
    const order = new Map(nodes.map(n => [n.nodeType, n.topoDepth]));
    const stages = Object.keys(stageGates);
    summaries.sort((a, b) => stages.indexOf(a.stage) - stages.indexOf(b.stage) || order.get(a.nodeType)! - order.get(b.nodeType)!);
    return { seriesKey, stageGates, summaries, referenceTrackSummary, scheduler: this.getSchedulerStatus() };
  }

  listNodes(plan: SeriesPlan, filter: Partial<Pick<TaskNode, "stage" | "nodeType" | "workId" | "status">> = {}) {
    return this.sync(plan).nodes.filter(node => Object.entries(filter).every(([k, v]) =>
      v === undefined || node[k as keyof typeof filter] === v)).map(node => ({ ...node,
      artifacts: node.artifacts.map(({ artifactId, artifactType, filePath, status, manualLocked, diagnostics, updatedAt }) =>
        ({ artifactId, artifactType, filePath, status, manualLocked, diagnosticsCount: diagnostics.length, updatedAt })) }));
  }

  setArtifactLock(plan: SeriesPlan, artifactId: string, lock: ArtifactManualLock) {
    this.sync(plan);
    const artifact = this.stateDb.getArtifact(artifactId);
    if (artifact?.seriesKey !== plan.seriesKey || !existsSync(artifact.filePath)) throw new Error("未找到系列产物 " + artifactId);
    setArtifactManualLock(artifact.filePath, { ...lock, editedAt: new Date().toISOString() });
    this.sync(plan);
    return this.stateDb.getArtifact(artifactId)!;
  }

  rebuildState(plan: SeriesPlan) {
    if (!existsSync(this.dbPath)) {
      this.stateDb.close();
      this.stateDb = new PipelineStateDb(this.dbPath);
    }
    const others = this.stateDb.listArtifacts().filter(a => a.seriesKey !== plan.seriesKey);
    const count = this.stateDb.rebuildFromDisk([join(this.roots.preparedDir, "series", plan.seriesKey, "layer0"), this.directory(plan)]);
    for (const a of others) this.stateDb.upsertArtifact(a);
    this.sync(plan);
    return count;
  }

  close() { this.stateDb.close(); }

  async runNodes(plan: SeriesPlan, options: RunOptions) {
    const { stage, nodeType, workIds, force, failedOnly, overrideLocked, log } = options;
    const { nodes } = this.sync(plan);
    const remaining = new Map<string | undefined, number>();
    for (const n of nodes) if (!finished(n)) remaining.set(n.workId, (remaining.get(n.workId) ?? 0) + 1);
    const satisfied = new Set(nodes.filter(finished).map(n => n.nodeKey));
    const targets: DagNode[] = [];
    for (const n of nodes) {
      if (stage && stage !== n.stage || nodeType && nodeType !== n.nodeType || workIds && (!n.workId || !workIds.includes(n.workId))) continue;
      if (this.pending.has(n.nodeKey) || n.status === "running" || plan.legacyAdapter && n.stage === "layer0") continue;
      if (!overrideLocked && (n.status === "locked" || n.artifacts.some(a => a.manualLocked) && n.status === "failed")) continue;
      if (failedOnly ? n.status !== "failed" : !force && (finished(n) || n.status === "failed")) continue;
      if (!force && n.status === "blocked" && !n.dependsOn.every(key => satisfied.has(key))) continue;
      targets.push(n);
      satisfied.add(n.nodeKey);
    }
    if (!targets.length) throw new Error("没有符合条件的可运行节点");
    const tasks = new Map<string, Promise<void>>();
    for (const node of targets) {
      this.pending.add(node.nodeKey);
      const before = node.dependsOn.flatMap(id => tasks.get(id) ?? []);
      const task = Promise.all(before).then(() => this.scheduler.submit({ ...node,
        workRemainingCount: remaining.get(node.workId) ?? 0, enqueuedAt: Date.now(),
        run: async () => {
          const db = this.stateDb;
          const label = [node.nodeType, node.workId].filter(Boolean).join(" · ");
          const runId = db.recordRunStart({ ...node, status: "running" });
          node.attemptCount = (node.attemptCount ?? 0) + 1;
          node.status = "running";
          delete node.lastError;
          db.upsertTaskNode(node);
          log?.("开始 · " + label);
          try {
            await this.execute(plan, node, options);
            node.status = "completed";
            log?.("完成 · " + label);
          } catch (error) {
            node.status = "failed";
            node.lastError = error instanceof Error ? error.message : String(error);
            log?.(label + " · " + node.lastError);
            throw error;
          } finally {
            db.recordRunFinish(runId, node.status, node.lastError);
            db.upsertTaskNode(node);
          }
        },
      })).finally(() => this.pending.delete(node.nodeKey));
      tasks.set(node.nodeKey, task);
    }
    const results = await Promise.allSettled(tasks.values());
    this.sync(plan);
    const failure = results.find(r => r.status === "rejected");
    if (failure) throw failure.reason;
    return targets.map(n => n.nodeKey);
  }

  private async execute(plan: SeriesPlan, node: DagNode, options: RunOptions) {
    const { seriesKey, seriesId, works } = plan;
    const { preparedDir } = this.roots;
    const dir = this.directory(plan);
    const { mediaRoot, configPath, force, overrideLocked, log } = options;
    const { nodeType, stage, workId: id } = node;
    const workId = id!;
    const config = readConfig(configPath);
    const { semanticMode, tts } = config;
    const stateDb = this.stateDb;
    const common = { force, overrideLocked, stateDb };
    const step0 = join(dir, "step0"), step1 = join(dir, "step1"), prep = join(dir, "prep-media");
    const step2 = join(dir, "step2"), postDir = join(dir, "post"), step3Dir = join(dir, "step3");
    const cacheDir = stage === "step1" ? join(step1, "llm-cache") : stage === "step2" ? join(step2, "llm-cache") : join(dir, ".cache");
    const runLimited = node.executor === "local_cpu" && (stage === "step1" || stage === "step2" || stage === "step3")
      ? (<T>(fn: () => Promise<T>) => this.pools.run("llm_text", fn)) : createLimiter(1);
    const isGraph = stage === "step2" || stage === "step3";
    const graphModel = isGraph ? config.llm.graphModel?.trim() : undefined;
    const graphEffort = isGraph ? config.llm.graphReasoningEffort?.trim() : undefined;
    const llm = () => resolveOpenAiConfig({ ...config, semanticMode: "llm",
      llm: { ...config.llm, ...(graphModel && { model: graphModel }), ...(graphEffort && { reasoningEffort: graphEffort }) } });
    const semantic = () => ({ ...common, semanticMode, cacheDir, runLimited, llmConfig: semanticMode === "llm" ? llm() : undefined });
    const file = (stage: StageId, type: string, scope = workId) => artifactFilePath(dir, stage, type, scope);
    const save = (artifactType: string, data: unknown, dependencies: Record<string, string> = {}) =>
      writeArtifact(file(stage, artifactType, id ?? seriesKey), {
        artifactId: artifactIdOf(stage, artifactType, id ?? seriesKey), stage, artifactType, seriesKey, workId: id,
        producerNode: nodeType, producerVersion: "1", inputDigest: computeDigest(dependencies), dependencies, diagnostics: [], data,
      });
    const graphPath = file("step2", "series-graphs", seriesKey);
    const graphDb = join(dir, "knowledge-graph.sqlite");
    if (stage === "layer0") {
      const key = config.llm.apiKey || process.env[config.llm.apiKeyEnv];
      return runLayer0Task({ ...common, preparedDir, mediaRoot, runtimeDir: dir, plan, taskId: nodeType,
        workIds: [workId], runLimited, llmConfig: key ? llm() : undefined, asrConfig: resolveLayer0Asr(configPath), log });
    }
    if (stage === "step0") {
      cleanSourceBundles({ preparedDir, mediaRoot, semanticMode, plans: [plan], workIds: [workId], outDir: step0 });
      const bundles = works.flatMap(w => readArtifact<CleanSourceBundle>(file("step0", "bundles", w.workId))?.data ?? []);
      writeJson(join(step0, "clean-source-bundles.json"), bundles);
      return;
    }
    const bundle = () => readArtifact<CleanSourceBundle>(file("step0", "bundles"))!.data;
    if (stage === "step1") {
      const source = bundle();
      const quality = new QualityReportCollector();
      const extraction: Step1Options = { ...semantic(), artifactsDir: step1, mediaRoot, quality,
        force: false, forceArtifactTypes: force ? node.produces.map(key => key.split(":")[1]) : [],
        runMedia: node.executor === "local_cpu" ? createLimiter(1) : fn => this.pools.run("local_cpu", fn) };
      if (semanticMode === "llm" && nodeType !== "step1_assemble" && ["graded_reader", "structured_textbook"].includes(plan.genre))
        return extractBranch(source, node, extraction);
      const profile = await extractWorkProfileAsync(source, extraction);
      if (semanticMode === "rule" && (overrideLocked || !readArtifact(file(stage, "profiles"))?.manualLock?.locked))
        writeArtifact(file(stage, "profiles"), {
        artifactId: artifactIdOf(stage, "profiles", workId), artifactType: "profiles", stage, seriesKey, workId,
        producerNode: "rule", producerVersion: "1", inputDigest: computeDigest([source, {}]), dependencies: {},
        diagnostics: diagnosticsOf(quality), data: profile,
      });
      const all = works.map(w => readArtifact<WorkProfile>(file(stage, "profiles", w.workId)));
      if (all.every(p => !!p)) {
        const report = new QualityReportCollector();
        for (const p of all) restoreDiagnostics(report, p.diagnostics);
        writeJson(join(step1, "work-profiles.json"), all.map(p => p.data));
        writeJson(join(step1, "quality-report.json"), report.toReport());
      }
      return;
    }
    if (stage === "prep_media") {
      const profile = readArtifact<WorkProfile>(file("step1", "profiles"))!.data;
      await prepareOfflineMedia([profile], { ...common, mediaRoot, outDir: prep, artifactsDir: prep, concurrency: 1 });
      const all = works.map(w => readArtifact<WorkProfile>(file(stage, "profiles", w.workId)));
      if (all.every(p => !!p)) writeJson(join(prep, "work-profiles.json"), all.map(p => p.data));
      return;
    }
    if (stage === "step2") {
      const profiles = works.map(w => readArtifact<WorkProfile>(file("prep_media", "profiles", w.workId))!.data);
      const { subjectId, genre, title } = plan;
      if (!this.graphBuilds.has(seriesKey)) {
        const build = buildSeriesGraphAsync({ seriesId, subjectId, genre, title }, profiles, undefined,
          { ...semantic(), force: force && (!!options.nodeType || nodeType === "step2_merge_disambiguate"),
            artifactsDir: step2 }).finally(() => this.graphBuilds.delete(seriesKey));
        this.graphBuilds.set(seriesKey, build);
      }
      const graph = await this.graphBuilds.get(seriesKey)!;
      if (nodeType !== "step2_assemble_graph") return;
      if (existsSync(join(prep, "prepared-media"))) cpSync(join(prep, "prepared-media"), join(dir, "prepared-media"), { recursive: true });
      writeJson(graphPath, graph);
      save("graphs", graph);
      writeKnowledgeGraphSqlite(graphDb, assembleKnowledgeGraphPackage({ seriesGraphs: [graph], taxonomies: graph.taxonomies }));
      return;
    }
    const graph = readJson<SeriesGraph>(graphPath);
    if (nodeType === "step3_reference_track_align") {
      const result = await runReferenceTrackAlignments({ ...common, seriesGraphs: [graph], plans: [plan],
        llmOptions: semantic(), step3Dir, extraTrackDirs: options.extraTrackDirs });
      writeJson(join(step3Dir, "reference-track-diagnostics.json"), result.diagnostics);
      if (existsSync(graphDb)) writeReferenceTrackAlignments(graphDb, result.alignments, seriesId);
      log?.("参考域 " + result.domains.join("、") + " · 命中 " + result.alignments.length + " · 待复核 " + result.diagnostics.length);
      return;
    }
    if (stage === "step3") {
      const basePath = join(options.contentRoot, "global/knowledge-graph.sqlite");
      const base = existsSync(basePath) && exportKnowledgeGraphPackage(basePath);
      const graphs = [graph];
      if (base) for (const s of base.series) if (s.seriesId !== seriesId) graphs.push(exportSeriesPackSlice(base, s.seriesId));
      const bridge = await buildShelfBridgeWithMode(graphs, semantic());
      writeJson(join(step3Dir, "shelf-bridge.json"), bridge);
      save("bridges", bridge);
      const pkg = assembleKnowledgeGraphPackage({ seriesGraphs: graphs, taxonomies: graph.taxonomies, shelfBridge: bridge });
      const current = existsSync(graphDb) && exportKnowledgeGraphPackage(graphDb);
      if (current) Object.assign(pkg, { lessons: current.lessons, exerciseSets: current.exerciseSets });
      writeKnowledgeGraphSqlite(graphDb, pkg, loadReferenceTrackAlignments(step3Dir, [plan]));
      writeJson(join(dir, "quality-report.json"), { ...optionalJson<object>(join(step1, "quality-report.json")),
        generatedAt: new Date().toISOString(), cycleDowngrades: bridge.cycleReviewQueue });
      return;
    }
    const post = { ...common, postDir, workId, seriesKey, cacheDir };
    const ttsApiKey = tts.apiKey || process.env[tts.apiKeyEnv];
    if (nodeType === "post_prepare_videos") {
      const temp = mkdtempSync(join(dir, ".temp-video-"));
      try {
        const path = join(temp, "graph.sqlite");
        const db = new DatabaseSync(path);
        try {
          db.prepare("ATTACH DATABASE ? AS source").run(graphDb);
          db.exec("CREATE TABLE resource_assets AS SELECT * FROM source.resource_assets; CREATE TABLE works AS SELECT * FROM source.works");
          db.prepare("CREATE TABLE learning_atoms AS SELECT * FROM source.learning_atoms WHERE work_id = ?").run(workId);
        } finally { db.close(); }
        const report = await prepareVideosForBrowser({ graphDb: path, mediaRoot, videoCacheDir: join(dir, "video-cache"),
          seriesIds: [seriesId], concurrency: 1, force });
        if (report.failed) throw new Error("视频转码失败 " + report.failed);
        save("videos", report);
      } finally { rmSync(temp, { recursive: true }); }
      return;
    }
    if (nodeType === "post_digitize_assessments") {
      const temp = mkdtempSync(join(dir, ".temp-digitize-"));
      try {
        const report = await digitizeV23Graph({ ...post, ...semantic(), graphDb, mediaRoot, outDir: temp,
          workIds: [workId], runLlm: runLimited, runTts: fn => this.pools.run("remote_tts", fn),
          ttsProvider: tts.provider === "none" || tts.provider === "openai" ? tts.provider : "doubao",
          ttsBaseUrl: tts.baseUrl || undefined, ttsApiKey, ttsModel: tts.model || undefined, ttsVoice: tts.voice || undefined });
        const result = exportKnowledgeGraphPackage(join(temp, "knowledge-graph.sqlite"));
        const current = exportKnowledgeGraphPackage(graphDb);
        const merge = <T extends { workId: string }>(old: T[] = [], next: T[] = []) =>
          [...old.filter(r => r.workId !== workId), ...next.filter(r => r.workId === workId)];
        current.lessons = merge(current.lessons, result.lessons);
        current.exerciseSets = merge(current.exerciseSets, result.exerciseSets);
        if (report.mappedVideoUnits.length) {
          const ids = new Set(current.atoms.filter(a => a.workId === workId).map(a => a.atomId));
          current.appearances = [...current.appearances.filter(a => !ids.has(a.atomId)), ...result.appearances.filter(a => ids.has(a.atomId))];
          delete current.conceptStats;
        }
        if (existsSync(join(temp, "prepared-media"))) cpSync(join(temp, "prepared-media"), join(dir, "prepared-media"), { recursive: true });
        writeKnowledgeGraphSqlite(graphDb, current, loadReferenceTrackAlignments(step3Dir, [plan]));
        writeJson(join(dir, "v23-digitize-report.json"), { ...report, lessons: current.lessons.length,
          exerciseSets: current.exerciseSets.length, seriesId: { [seriesId]: current.exerciseSets.filter(s => s.seriesId === seriesId).length } });
        if (!existsSync(file(stage, "digitized-items"))) save("digitized-items", { items: {}, report });
      } finally { rmSync(temp, { recursive: true }); }
      return;
    }
    const outDir = join(dir, "reader-packs");
    const title = graph.works.find(w => w.workId === workId)!.title;
    if (nodeType === "post_reader_align") {
      const source = bundle().metadata as unknown as ReaderSource | ChapterSource;
      const book = graph.resourceAssets.find(a => a.assetId === source.book.assetId)!;
      const audio = graph.resourceAssets.find(a => a.assetId === source.audio?.assetId)
        ?? findReaderNarration(graph.resourceAssets, book, plan.genre === "chapter_book" ? workId : undefined);
      const preExtractedPages = "pageText" in source ? source.pageText : undefined;
      const fallbackTextPages = "pageText" in source ? source.pageText : source.uniqueStoryPages;
      let audioRelPath = audio?.localRelPath;
      let audioPath = audioRelPath && join(mediaRoot, audioRelPath);
      if (!audio && plan.genre === "graded_reader" && plan.fallbackSelections?.align_reader_audio === "accept") {
        const text = fallbackTextPages?.map(p => p.text).join("\n").trim();
        if (text) {
          const { model, voice } = speechDefaults("doubao", tts.voice || undefined, tts.model || undefined);
          audioRelPath = join("prepared-media", seriesKey + "-audio", semanticHash([model, voice, text]) + ".mp3");
          const outputPath = audioPath = join(dir, audioRelPath);
          if (!existsSync(outputPath)) await this.pools.run("remote_tts", () =>
            executePipelineStep({ capabilityIds: ["audio_tts_synthesize"] },
              { speech: { provider: "doubao", text, voice, model, outputPath, baseUrl: tts.baseUrl || undefined, apiKey: ttsApiKey } }));
        }
      }
      await alignReaderWork({ ...post, seriesId, title, outDir, pdfPath: join(mediaRoot, book.localRelPath),
        audioPath, audioAssetId: audio?.assetId, audioRelPath, preExtractedPages });
      return;
    }
    const alignment = readArtifact<Awaited<ReturnType<typeof alignReaderWork>>>(file(stage, "reader-alignments"))!;
    if (nodeType === "post_reader_enrich") {
      await enrichReaderWork({ ...post, pages: alignment.data.pages, readerPacksDir: outDir, llmConfig: llm() });
      return;
    }
    const enrichment = readArtifact<Awaited<ReturnType<typeof enrichReaderWork>>>(file(stage, "reader-enrichments"))!;
    const pack = assembleStructuredReaderPack({ seriesId, workId, title, outDir, alignment: alignment.data,
      enrichment: enrichment.data, concepts: graph.concepts });
    const indexPath = join(outDir, "index.json");
    const existingIndex = optionalJson<{ packs?: Array<{ workId: string; seriesId: string; title: string; pageCount: number; relPath: string }> }>(indexPath);
    const merged = new Map((existingIndex?.packs ?? []).map(p => [p.workId, p]));
    merged.set(workId, { workId, seriesId, title, pageCount: pack.pageCount, relPath: workId + ".json" });
    writeJson(indexPath, { generatedAt: new Date().toISOString(), packs: [...merged.values()].sort((a, b) => a.workId.localeCompare(b.workId, "en")) });
    save("reader-packs", pack, { "reader-alignments": alignment.contentDigest, "reader-enrichments": enrichment.contentDigest });
  }
}
