import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { SeriesPlan, TargetTaskItem } from "@education-software/contracts";
import { writeSeriesPlan } from "../src/intake/series-registry.js";
import { readJson, writeJson } from "../src/v6/io.js";
import { createStudioServer } from "../studio/api.js";

async function listen(t: TestContext, server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

async function fixture(t: TestContext, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "studio-"));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const preparedDir = join(root, "prepared"), contentRoot = join(root, "content"), runtimeDir = join(root, "runtime");
  const plan: SeriesPlan = {
    schemaVersion:"1.0.0", seriesKey:"demo", seriesId:"series:demo", subjectId:"english", genre:"graded_reader",
    title:"Demo", collections:["books"], sourceRoots:["raw"], reviewFlags:[],
    materialSlots:{ reader_pdf:{ status:"present", assetIds:["pdf"] } },
    works:[{ workId:"book", order:1, title:"Book", assets:[{ role:"book", assetIds:["pdf"] }] }],
  };
  writeSeriesPlan(preparedDir, plan);
  const dir = join(preparedDir,"series/demo");
  writeJson(join(dir,"raw-inventory.json"), { assets:[{ assetId:"pdf", mediaKind:"pdf", pdfTextLayer:"scanned" }] });
  const url = await listen(t, createStudioServer({ preparedDir, contentRoot, runtimeDir, mediaRoot:join(root,"media"), ...extra }));
  async function request(path: string, method = "GET", body?: unknown, status = 200) {
    const response = await fetch(url + "/api/studio" + path, { method, body:JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  async function wait(jobId: string) {
    for (let i = 0; i < 1800; i++) {
      const job = await request("/jobs/" + jobId);
      if (job.status !== "running") return job;
      await delay(100);
    }
    assert.fail("任务超时");
  }
  return { url, plan, dir, preparedDir, contentRoot, runtimeDir, request, wait };
}
const board = "/series/demo/board", save = "/series/demo/plan", run = "/series/demo/run";
const task = (data: { board: { tasks: TargetTaskItem[] } }, id: string) => data.board.tasks.find(t => t.taskId === id)!;

test("工作台预览并强制清理单系列媒体缓存", async t => {
  const { runtimeDir, request } = await fixture(t);
  const file = join(runtimeDir, "studio/demo/reader-packs/book.json");
  writeJson(file, {});
  const endpoint = "/series/demo/clean-cache";
  const preview = await request(endpoint, "POST", { dryRun: true, force: true });
  assert.deepEqual(preview.removedPaths, ["reader-packs"]);
  assert.ok(existsSync(file));
  const result = await request(endpoint, "POST", { force: true });
  assert.equal(result.freedBytes, preview.freedBytes);
  assert.ok(!existsSync(file));
});

test("工作台静态资源和实际监听端口", async t => {
  const { url, preparedDir, request } = await fixture(t);
  for (const [path, token] of [["/","内容生产工作台"],["/app.js","/api/studio"],["/styles.css","body"]]) {
    const response = await fetch(url + path);
    assert.equal(response.status,200);
    assert.ok((await response.text()).includes(token));
  }
  const health = await request("/health");
  assert.equal(health.preparedDir,preparedDir);
  assert.equal(health.port,Number(new URL(url).port));
  assert.equal(health.ok,true);
});

test("自动发现、关联发布目录并仅初始化缺失的存量计划", async t => {
  const { request, preparedDir, contentRoot, plan } = await fixture(t);
  writeJson(join(contentRoot,"catalog.json"), { series:[{ seriesKey:"demo", seriesId:plan.seriesId }] });
  writeJson(join(preparedDir,"03-peppa/peppa-s2-manifest.json"), { episodes:[{ episodeId:"peppa_s02e01" }] });
  const list = await request("/series");
  assert.equal(list.series[0].published,true);
  assert.equal(list.series[0].pendingFallbacks,3);
  assert.equal(list.canInitLegacy,true);
  assert.equal((await request(board)).publishedEntry.seriesKey,"demo");
  assert.equal((await request("/series/init-legacy","POST")).created[0].seriesKey,"peppa_s2");
  assert.equal((await request("/series")).canInitLegacy,false);
  assert.deepEqual((await request("/series/init-legacy","POST")).created,[]);
});

test("按层排序，结合真实库存预规划，拦截红黄任务及依赖阻断", async t => {
  const { request, plan } = await fixture(t);
  const data = await request(board);
  const layers = data.board.tasks.map((t: TargetTaskItem) => t.layer);
  assert.deepEqual(layers,[...layers].sort((a,b) => a-b));
  assert.equal(layers.at(-1),6);
  assert.equal(task(data,"confirm_structure").status,"ready");
  assert.equal(task(data,"extract_lesson_plans").status,"fallback_available");
  assert.deepEqual(task(data,"extract_reader_pages").plannedSteps.map(s => s.capabilityId),["pdf_page_render","ocr_page_text"]);
  for (const id of ["extract_lesson_plans","step0_materialize"])
    await request(run,"POST",{ taskIds:[id], force:true },400);
  await request(save,"PUT",{ ...plan, unknown:1 },400);
  await request(save,"PUT",{ ...plan, materialSlots:{}, reviewFlags:[{ severity:"block", message:"目录冲突" }] });
  assert.equal(task(await request(board),"extract_reader_pages").status,"missing_required");
  for (const id of ["confirm_structure","extract_reader_pages"]) await request(run,"POST",{ taskIds:[id] },400);
});

test("确认与跳过补全、结构核对落盘、前置执行器挂接和下游解锁", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { request, plan, dir, wait } = await fixture(t, { intakeTaskRunner: () => gate });
  plan.fallbackSelections = { extract_lesson_plans:"accept", extract_reader_quizzes:"skip" };
  const data = await request(save,"PUT",plan);
  assert.equal(task(data,"extract_lesson_plans").status,"ready");
  assert.equal(task(data,"extract_reader_quizzes").status,"skipped");
  const job = await request(run,"POST",{ taskIds:["extract_reader_pages","confirm_structure"] },202);
  assert.equal(job.taskIds[0],"confirm_structure");
  await request(run,"POST",{ mode:"all_ready" },409);
  await request("/series/demo/clean-cache", "POST", {}, 409);
  release();
  assert.equal((await wait(job.jobId)).status,"completed");
  const state = readJson<Record<string,{status:string}>>(join(dir,"task-state.json"));
  assert.equal(state.confirm_structure.status,"completed");
  assert.equal(task(await request(board),"step0_materialize").status,"blocked_by_dep");
  plan.fallbackSelections.extract_lesson_plans = "skip";
  assert.equal(task(await request(save,"PUT",plan),"step0_materialize").status,"ready");
});

test("未挂接的 Phase 2 能力明确报错，不能伪造抽取成功", async t => {
  const { request, wait } = await fixture(t);
  await request("/intake/scan-and-plan","POST",{},400);
  await request("/intake/scan-and-plan","POST",{ seriesKey:"new", subjectId:"english", sourceRoots:["raw"] },501);
  const job = await request(run,"POST",{ mode:"all_ready" },202);
  const result = await wait(job.jobId);
  assert.equal(result.status,"failed");
  assert.match(result.logs.join(" "),/Phase 2/);
  assert.equal(task(await request(board),"extract_reader_pages").status,"failed");
});

test("单系列分步构图、桥接、增量发布保留用户数据", async t => {
  const { request, plan, preparedDir, contentRoot, dir, wait } = await fixture(t);
  const userFile = join(contentRoot, "user-data/settings.json");
  writeJson(userFile, { keep: true });
  writeJson(join(preparedDir, "01-inventory/resource-assets.json"), { assets: [{
    assetId:"pdf", collection:"books", mediaKind:"pdf", localRelPath:"book.pdf", trustStatus:"human_verified",
  }] });
  writeSeriesPlan(preparedDir, { ...plan, genre:"structured_textbook",
    materialSlots:{ student_book:{ status:"present", assetIds:["pdf"] } },
    works:[{ workId:"demo_u1", title:"Unit", order:1, assets:[{ role:"student_book", assetIds:["pdf"], pageRange:[1,2] }] }],
    fallbackSelections:{ extract_core_books:"accept", extract_guides:"skip", extract_assessments:"skip",
      prepare_videos:"skip", digitize_assessments:"skip" } });
  writeJson(join(dir,"task-state.json"), { confirm_structure:{ status:"completed" }, extract_core_books:{ status:"completed" } });
  for (const id of ["step0_materialize","step1_pedagogy","step2_series_graph","step3_shelf_bridge","publish_incremental"]) {
    const job = await request(run,"POST",{ taskIds:[id] },202);
    const result = await wait(job.jobId);
    assert.equal(result.status,"completed",result.logs.join("\n"));
  }
  const result = await request(board);
  assert.equal(result.publishedEntry.seriesKey,"demo");
  assert.ok(Array.isArray(result.qualityReport.cycleDowngrades));
  assert.deepEqual(readJson(userFile),{ keep:true });
});

test("模型与语音密钥脱敏、保留及真实 /models 探测", async t => {
  const { request, runtimeDir } = await fixture(t);
  const baseUrl = await listen(t,createServer((req,res) => {
    assert.equal(req.url,"/v1/models");
    assert.equal(req.headers.authorization,"Bearer secret");
    res.end(JSON.stringify({ data:[{ id:"gpt-6-luna" }] }));
  }));
  const initial = await request("/config");
  assert.equal(initial.llm.model,"gpt-6-luna");
  assert.equal(initial.llm.reasoningEffort,"high");
  const saved = await request("/config","PUT",{ semanticMode:"llm", concurrency:2,
    llm:{ baseUrl:baseUrl+"/v1", apiKey:"secret" }, tts:{ apiKey:"secret2" }, asr:{ apiKey:"secret3" } });
  assert.equal(JSON.stringify(saved).includes("secret"),false);
  await request("/config","PUT",saved);
  const view = await request("/config");
  for (const name of ["llm","tts","asr"]) {
    assert.equal(view[name].hasInlineApiKey,true);
    assert.equal(view[name].hasApiKey,true);
    assert.ok(!("apiKey" in view[name]));
  }
  assert.equal(readJson<{llm:{apiKey:string}}>(join(runtimeDir,"pipeline-config.json")).llm.apiKey,"secret");
  assert.deepEqual((await request("/config/test","POST")).models,["gpt-6-luna"]);
});
