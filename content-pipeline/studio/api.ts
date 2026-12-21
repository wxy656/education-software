import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import type { RawInventory, SeriesPlan, SeriesTaskBoard, TargetTaskItem } from "@education-software/contracts";
import { listReferenceTrackNodes, ReferenceTrackRegistry, writeReferenceTrackAlignments } from "@education-software/knowledge-graph";
import { resolvePlanReferenceTrackBinding, runReferenceTrackAlignments } from "../src/pipeline/reference-tracks.js";
import { setArtifactManualLock } from "../src/pipeline/artifacts.js";
import { cleanSeriesCache } from "../src/pipeline/clean-cache.js";
import { getBlueprint } from "../src/blueprints/registry.js";
import { buildSeriesTaskBoard } from "../src/blueprints/task-board.js";
import type { TaskRunState } from "../src/blueprints/types.js";
import { checkContract } from "../src/contract.js";
import { createLegacyEnglishSeriesPlans } from "../src/intake/legacy-plans.js";
import { discoverSeriesPlans, readSeriesPlan, seriesPlanPath } from "../src/intake/series-registry.js";
import { optionalJson, writeAtomicJson } from "../src/v6/io.js";
import { SemanticConfigError } from "../src/v6/semantic-config.js";
import { publicConfig, readConfig, testConnection } from "./config.js";
import { runTask, type StudioOptions } from "./runner.js";
import { inspectArtifacts } from "./artifacts.js";
import { PipelineEngine } from "../src/pipeline/engine.js";

class HttpError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}
type Job = {
  jobId: string; seriesKey: string; taskIds: string[]; status: "running" | "completed" | "failed";
  startedAt: string; finishedAt?: string; currentTask?: string; error?: string; logs: string[];
};
type RunRequest = { taskIds?: string[]; mode?: "selected" | "all_ready"; force?: boolean };
const now = () => new Date().toISOString();
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const resources = new Map([["/", "text/html"], ["/app.js", "text/javascript"], ["/styles.css", "text/css"]]);

function selectTasks(board: SeriesTaskBoard, { mode = "selected", taskIds, force }: RunRequest) {
  if (mode === "all_ready") {
    const pending = board.tasks.filter(t => t.taskId !== "publish_incremental" && !["completed", "skipped"].includes(t.status));
    if (pending.some(t => t.taskId === "confirm_structure" && t.status === "missing_required")) return [];
    return pending.filter(t => t.status === "ready" && t.layer === pending[0].layer);
  }
  if (mode !== "selected" || !Array.isArray(taskIds) || !taskIds.length) throw new HttpError("请选择需要运行的任务");
  const tasks = board.tasks.filter(t => taskIds.includes(t.taskId));
  if (tasks.length !== new Set(taskIds).size) throw new HttpError("包含未知任务");
  for (const task of tasks) {
    const fail = (why: string) => { throw new HttpError(task.title + "：" + why); };
    switch (task.status) {
      case "missing_required": fail("缺少必备材料或存在阻断项：" + (task.missingMaterials.map(m => m.label).join("、") || board.blockingReason)); break;
      case "blocked_by_dep": fail("前置依赖尚未完成，" + board.blockingReason); break;
      case "fallback_available": fail("请先明确确认补全方案或跳过可选任务"); break;
      case "completed": if (!force) fail("已完成，请使用重跑"); break;
      case "ready": case "failed": break;
      default: fail("任务已跳过或正在运行");
    }
    if (task.taskId === "publish_incremental" && !board.publishReady) fail(board.blockingReason!);
  }
  return tasks;
}

type PipelineStudioOptions = StudioOptions & { extraTrackDirs?: string[] };

export function createStudioApi(options: PipelineStudioOptions) {
  const { preparedDir, mediaRoot, contentRoot, runtimeDir } = options;
  const shared = join(contentRoot, "user-data/pipeline-config.json");
  const configPath = options.configPath ?? (existsSync(shared) ? shared : join(runtimeDir, "pipeline-config.json"));
  const jobs: Job[] = [];
  const engine = new PipelineEngine(options);
  function configure(patch?: Parameters<typeof readConfig>[1]) {
    const config = readConfig(configPath, patch);
    if (patch) writeAtomicJson(configPath, config, 0o600);
    engine.setScheduleStrategy(config.scheduleStrategy!, { ...config.poolLimits, llm_total: config.concurrency });
    return publicConfig(config);
  }
  configure();
  const catalog = () => optionalJson<{ series: { seriesKey: string; seriesId: string }[] }>(join(contentRoot, "catalog.json"))?.series ?? [];
  const legacy = (plans = createLegacyEnglishSeriesPlans(preparedDir)) => plans.filter(p => !existsSync(seriesPlanPath(preparedDir, p.seriesKey)));
  const output = (key: string) => join(runtimeDir, "studio", key);
  const busy = (key: string) => jobs.some(j => j.seriesKey === key && j.status === "running");
  function savePlan(plan: SeriesPlan) {
    checkContract("seriesPlan", plan, plan.seriesKey);
    const { board } = snapshot(plan);
    writeAtomicJson(seriesPlanPath(preparedDir, plan.seriesKey), plan);
    return { plan, board };
  }
  function snapshot(plan: SeriesPlan, legacyPlans?: SeriesPlan[]) {
    if (plan.legacyAdapter) {
      const original = (legacyPlans ?? createLegacyEnglishSeriesPlans(preparedDir)).find(p => p.seriesKey === plan.seriesKey);
      plan = { ...plan, materialSlots: { ...original?.materialSlots, ...plan.materialSlots } };
    }
    const dir = join(preparedDir, "series", plan.seriesKey);
    const inventory = optionalJson<RawInventory>(join(dir, "raw-inventory.json"));
    const statePath = join(dir, "task-state.json");
    const runStates = optionalJson<Record<string, TaskRunState>>(statePath) ?? {};
    const artifacts = inspectArtifacts(output(plan.seriesKey), plan);
    const board = buildSeriesTaskBoard(plan, { inventory, runStates, existingOutputs: artifacts });
    const historical = !!plan.legacyAdapter && !Object.keys(runStates).length && !plan.reviewFlags.some(f => f.severity === "block");
    return { plan, board, inventory, runStates, statePath, historical, artifacts };
  }

  async function execute(job: Job, plan: SeriesPlan, tasks: TargetTaskItem[], request: RunRequest, state: ReturnType<typeof snapshot>) {
    const log = (line: string) => job.logs.push(now().slice(11, 19) + "  " + line);
    const { runStates, statePath } = state;
    try {
      for (const task of tasks) {
        const id = job.currentTask = task.taskId;
        log("开始 · " + task.title);
        runStates[id] = { status: "running", lastRun: { jobId: job.jobId } };
        writeAtomicJson(statePath, runStates);
        try {
          await runTask({ ...options, configPath, runtimeDir: output(plan.seriesKey) }, plan, task, request.force === true, log);
          runStates[id] = { status: "completed", lastRun: { jobId: job.jobId, finishedAt: now(), summary: { title: task.title } } };
          log("完成 · " + task.title);
        } catch (error) {
          runStates[id] = { status: "failed", lastRun: { jobId: job.jobId, finishedAt: now(), error: message(error) } };
          throw error;
        } finally {
          writeAtomicJson(statePath, runStates);
        }
        if (request.mode === "all_ready" && task === tasks.at(-1)) {
          const { board } = snapshot(plan);
          const next = selectTasks(board, request);
          tasks.push(...next);
          job.taskIds.push(...next.map(t => t.taskId));
        }
      }
      job.status = "completed";
    } catch (error) {
      job.status = "failed";
      job.error = message(error);
      log("失败 · " + job.error);
    } finally {
      job.finishedAt = now();
      delete job.currentTask;
    }
  }

  function enqueue(state: ReturnType<typeof snapshot>, body: RunRequest) {
    const { board, plan } = state;
    const tasks = selectTasks(board, body);
    if (!tasks.length) throw new HttpError(board.blockingReason || "暂无就绪任务");
    const taskIds = tasks.map(t => t.taskId);
    if (taskIds.includes("publish_incremental") && jobs.some(j => j.status === "running" && j.taskIds.includes("publish_incremental")))
      throw new HttpError("其他系列正在发布", 409);
    const job = newJob(plan.seriesKey, taskIds);
    setImmediate(() => void execute(job, plan, tasks, body, state));
    return job;
  }

  function newJob(seriesKey: string, taskIds: string[]) {
    const job: Job = { jobId: randomUUID(), seriesKey, taskIds, status: "running", startedAt: now(), logs: [] };
    jobs.unshift(job);
    if (jobs.length > 50) jobs.splice(50, jobs.length - 50, ...jobs.slice(50).filter(j => j.status === "running"));
    return job;
  }

  options.automatic?.connect(key => {
    const state = snapshot(readSeriesPlan(preparedDir, key));
    return { tasks: state.board.tasks, running: jobs.find(j => j.seriesKey === key && j.status === "running") };
  }, (key, task) => {
    if (busy(key)) return;
    const state = snapshot(readSeriesPlan(preparedDir, key));
    const current = state.board.tasks.find(t => t.taskId === task.taskId);
    if (current?.status !== task.status || current.lastRun?.jobId !== task.lastRun?.jobId) return;
    return enqueue(state, { taskIds: [task.taskId] });
  }, id => engine.pools.isTripped(id));

  const listener: RequestListener = async (req, res) => {
    const send = (data: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };
    try {
      const { pathname: path, searchParams } = new URL(req.url!, "http://localhost");
      const route = req.method + " " + path;
      if (req.method === "GET" && resources.has(path)) {
        const data = readFileSync(join(import.meta.dirname, "public", path === "/" ? "index.html" : path));
        res.writeHead(200, { "Content-Type": resources.get(path) + "; charset=utf-8" });
        return void res.end(data);
      }
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) throw new HttpError("请从本地工作台发起请求", 403);
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      switch (route) {
        case "GET /api/studio/health":
          return send({ ok: true, status: "ok", host: req.socket.localAddress, port: req.socket.localPort,
            preparedDir, mediaRoot, contentRoot, runtimeDir, configPath, automatic: options.automatic?.status });
        case "GET /api/studio/reference-tracks": {
          const registry = new ReferenceTrackRegistry().discover(options.extraTrackDirs);
          const subject = searchParams.get("subjectId");
          const tracks = subject ? registry.listBySubject(subject) : registry.listDomains().map(d => registry.getByDomain(d)!);
          return send({ tracks: tracks.map(({ domain, subjectId, kg }) => ({
            domain, subjectId, trackAStandard: kg.schemaMeta.track_a_standard, trackBStandard: kg.schemaMeta.track_b_standard,
            nodes: listReferenceTrackNodes(kg), anchors: { A: [...kg.trackAById.keys()], B: [...kg.trackBById.keys()] },
          })) });
        }
        case "GET /api/studio/series": {
          const entries = catalog();
          const legacyPlans = createLegacyEnglishSeriesPlans(preparedDir);
          const series = discoverSeriesPlans(preparedDir).map(plan => {
            const { seriesKey, seriesId, subjectId, genre, title } = plan;
            const { board, historical } = snapshot(plan, legacyPlans);
            const published = entries.some(e => e.seriesKey === seriesKey || e.seriesId === seriesId);
            return { seriesKey, seriesId, subjectId, genre, title, publishReady: board.publishReady,
              published, historical: published && historical,
              completedTasks: board.tasks.filter(t => ["completed", "skipped"].includes(t.status)).length,
              totalTasks: board.tasks.length, pendingFallbacks: board.tasks.filter(t => t.status === "fallback_available").length,
              blockFlags: plan.reviewFlags.filter(f => f.severity === "block").length,
              missingRequired: board.tasks.some(t => t.status === "missing_required") };
          });
          return send({ series, canInitLegacy: legacy(legacyPlans).length > 0 });
        }
        case "POST /api/studio/series/init-legacy": {
          const created = legacy();
          for (const plan of created) savePlan(plan);
          return send({ created });
        }
        case "POST /api/studio/intake/scan-and-plan": {
          const { seriesKey, subjectId, sourceRoots } = body;
          if (typeof seriesKey !== "string" || !/^[\w-]+$/.test(seriesKey) || typeof subjectId !== "string" || !subjectId.trim()
            || !Array.isArray(sourceRoots) || !sourceRoots.length || sourceRoots.some(s => typeof s !== "string" || !s.trim()))
            throw new HttpError("请提供有效的系列标识、学科和源目录列表");
          if (!options.intakePlanner) throw new HttpError("请先完成 Phase 2 目录扫描与 LLM 规划能力挂接", 501);
          if (existsSync(seriesPlanPath(preparedDir, seriesKey))) throw new HttpError("系列已存在", 409);
          const plan = await options.intakePlanner({ seriesKey, subjectId, sourceRoots });
          if (plan.seriesKey !== seriesKey || plan.subjectId !== subjectId) throw new HttpError("规划结果与接入参数不一致");
          return send(savePlan(plan));
        }
        case "GET /api/studio/jobs": return send({ jobs: jobs.map(({ logs, ...job }) => job) });
        case "GET /api/studio/config": return send(configure());
        case "PUT /api/studio/config": return send(configure(body));
        case "GET /api/studio/scheduler/status":
          configure();
          return send(engine.getSchedulerStatus());
        case "PUT /api/studio/scheduler/strategy":
          configure({ ...("strategy" in body && { scheduleStrategy: body.strategy }), ...("limits" in body && { poolLimits: body.limits }) });
          return send(engine.getSchedulerStatus());
        case "POST /api/studio/config/test": return send(await testConnection(readConfig(configPath, body)));
      }
      const jobMatch = path.match(/^\/api\/studio\/jobs\/([^/]+)$/);
      if (jobMatch && req.method === "GET") {
        const job = jobs.find(j => j.jobId === jobMatch[1]);
        if (!job) throw new HttpError("任务不存在", 404);
        return send(job);
      }
      const match = path.match(/^\/api\/studio\/series\/([^/]+)\/(board|plan|reference-track|run|clean-cache|pipeline|nodes|run-nodes|rebuild-state|artifacts\/([^/]+)\/lock)$/);
      if (!match) throw new HttpError("接口不存在", 404);
      const key = decodeURIComponent(match[1]);
      if (/[/\\\0]|^\.{1,2}$/.test(key)) throw new HttpError("无效系列标识");
      if (!existsSync(seriesPlanPath(preparedDir, key))) throw new HttpError("系列不存在", 404);
      if (!["board", "plan", "run"].includes(match[2])) {
        const plan = readSeriesPlan(preparedDir, key);
        if (match[3] && req.method === "PUT") {
          if (typeof body.locked !== "boolean" || body.note !== undefined && typeof body.note !== "string")
            throw new HttpError("请提供有效的锁定状态和备注");
          const artifact = engine.setArtifactLock(plan, decodeURIComponent(match[3]), { locked: body.locked, note: body.note });
          return send({ artifact });
        }
        switch (req.method + " " + match[2]) {
          case "POST clean-cache":
            if (busy(key)) throw new HttpError("此系列正在运行任务", 409);
            return send(cleanSeriesCache({ seriesKey: key, seriesRuntimeDir: output(key), contentRoot,
              dryRun: body.dryRun === true, force: body.force === true }));
          case "PUT reference-track": {
            if (busy(key)) throw new HttpError("此系列正在运行任务", 409);
            const { domain, nodeId, series, level, lock = true } = body;
            if ((!nodeId && !(series && level)) || typeof lock !== "boolean" ||
              [domain, nodeId, series, level].some(v => v !== undefined && typeof v !== "string"))
              throw new HttpError("请选择参考节点或指定系列和级别");
            plan.referenceTrackBinding = { domain, nodeId, series, level, source: "manual" };
            const { referenceTrackBinding } = await resolvePlanReferenceTrackBinding(plan, options);
            if (!referenceTrackBinding?.nodeId) throw new HttpError("参考节点不存在或与学科不符");
            plan.referenceTrackBinding = referenceTrackBinding;
            if (!nodeId) referenceTrackBinding.level = level;
            plan.reviewFlags = plan.reviewFlags.filter(f => !(f.severity === "warn" && f.message.startsWith("参考图谱：")));
            const result = savePlan(plan);
            const step3Dir = join(output(key), "step3");
            const root = join(step3Dir, "reference-tracks");
            if (existsSync(root)) {
              const { seriesId, subjectId, title, genre } = plan;
              const aligned = await runReferenceTrackAlignments({ step3Dir, extraTrackDirs: options.extraTrackDirs,
                plans: [plan], seriesGraphs: [{ series: { seriesId, subjectId, title, genre } }], overrideLocked: true });
              setArtifactManualLock(join(root, encodeURIComponent(aligned.domains[0]), "alignments.json"), { locked: lock });
              writeAtomicJson(join(step3Dir, "reference-track-diagnostics.json"), aligned.diagnostics);
              const db = join(output(key), "knowledge-graph.sqlite");
              if (existsSync(db)) writeReferenceTrackAlignments(db, aligned.alignments, seriesId);
              engine.inspectSeries(plan);
            }
            return send(result);
          }
          case "GET pipeline": return send(engine.inspectSeries(plan));
          case "GET nodes": {
            const filter = Object.fromEntries(["stage", "nodeType", "workId", "status"]
              .filter(k => searchParams.has(k)).map(k => [k, searchParams.get(k)]));
            return send({ nodes: engine.listNodes(plan, filter) });
          }
          case "POST rebuild-state": return send({ restored: engine.rebuildState(plan) });
          case "POST run-nodes": {
            const { stage, nodeType, workIds, failedOnly, force, overrideLocked } = body;
            if (workIds !== undefined && (!Array.isArray(workIds) || !workIds.length || workIds.some(id => typeof id !== "string"))
              || [force, failedOnly, overrideLocked].some(v => v !== undefined && typeof v !== "boolean"))
              throw new HttpError("无效的节点运行参数");
            configure();
            const job = newJob(key, [nodeType ?? stage ?? "pipeline"]);
            job.currentTask = job.taskIds[0];
            const log = (line: string) => job.logs.push(now().slice(11, 19) + "  " + line);
            void engine.runNodes(plan, { stage, nodeType, workIds, failedOnly, force, overrideLocked,
              configPath, mediaRoot, contentRoot, extraTrackDirs: options.extraTrackDirs, log }).then(() => { job.status = "completed"; }, error => {
              job.status = "failed";
              job.error = message(error);
              log("失败 · " + job.error);
            }).finally(() => { job.finishedAt = now(); delete job.currentTask; });
            return send(job, 202);
          }
          default: throw new HttpError("请求方法错误", 405);
        }
      }
      if (req.method !== "GET" && busy(key)) throw new HttpError("此系列正在运行任务", 409);
      if (match[2] === "plan" && req.method === "PUT") {
        if (body.seriesKey !== key) throw new HttpError("seriesKey 与路径不一致");
        try {
          return send(savePlan(body));
        } catch (error) {
          throw new HttpError(message(error));
        }
      }
      const state = snapshot(readSeriesPlan(preparedDir, key));
      const { plan, board, inventory } = state;
      if (match[2] === "board" && req.method === "GET") {
        const slots = getBlueprint(plan.subjectId, plan.genre).resolveSlots?.(plan, inventory) ?? plan.materialSlots;
        const publishedEntry = catalog().find(e => e.seriesKey === key || e.seriesId === plan.seriesId) ?? null;
        const qualityReport = optionalJson(join(output(key), "quality-report.json"))
          ?? optionalJson(join(output(key), "step1/quality-report.json")) ?? optionalJson(join(runtimeDir, "quality-report.json")) ?? null;
        return send({ plan, board, publishedEntry, historical: !!publishedEntry && state.historical, qualityReport, slots,
          artifacts: state.artifacts });
      }
      if (match[2] !== "run" || req.method !== "POST") throw new HttpError("请求方法错误", 405);
      send(enqueue(state, body), 202);
    } catch (error) {
      send({ error: message(error) }, error instanceof HttpError || error instanceof SemanticConfigError ? error.statusCode
        : error instanceof SyntaxError || error instanceof URIError ? 400 : 500);
    }
  };
  return Object.assign(listener, { close: () => engine.close() });
}

export function createStudioServer(options: PipelineStudioOptions) {
  const api = createStudioApi(options);
  return createServer(api).once("close", api.close);
}
