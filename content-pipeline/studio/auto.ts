import { join } from "node:path";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { TargetTaskItem as Task } from "@education-software/contracts";
import { readSeriesPlan } from "../src/intake/series-registry.js";
import { readConfig } from "./config.js";
import type { ResourcePoolId } from "../src/pipeline/scheduler.js";

type Running = { jobId: string; logs: string[]; currentTask?: string };
type Inspect = (key: string) => { tasks: Task[]; running?: Running };
type Launch = (key: string, task: Task) => Running | undefined;
const done = (task: Task) => task.status === "completed" || (!task.required && task.status === "skipped");
const quotaError = /usage[_ ]limit|insufficient_quota|quota[_ ]exceeded|out of credits|额度(?:已)?(?:用尽|用完|耗尽)/i;

export function createSupervisor(args: string[], preparedDir: string, configPath: string) {
  const { values } = parseArgs({ args, options: { series: { type: "string" } } });
  const keys = [...new Set(values.series?.split(",").map(k => k.trim()).filter(Boolean))];
  if (!keys.length) throw new Error("自动运维须指定系列，例如 --series=pu2,raz_g");
  for (const key of keys) readSeriesPlan(preparedDir, key);
  const lock = join(preparedDir, ".studio-auto.pid");
  const status: Record<string, string> = Object.create(null);
  const retries = new Map<string, { jobId: string; count: number }>();
  const progress = new Map<string, { count: number; time: number }>();
  const controller = new AbortController();
  const checked = new Set<string>();
  let nextProbe = 0;
  let timer: NodeJS.Timeout | undefined;
  let inspect: Inspect, launch: Launch;
  let isPoolTripped: ((id: ResourcePoolId) => boolean) | undefined;
  function report(key: string, message: string) {
    if (status[key] !== message) console.log("[自动运维]", key, message);
    status[key] = message;
  }

  async function tick() {
    const rows = keys.map(key => ({ key, ...inspect(key) }));
    const graph = "step2_series_graph", bridge = "step3_shelf_bridge";
    let graphBusy = rows.some(r => r.running?.currentTask === graph || r.tasks.some(t => t.taskId === graph && t.status === "running"));
    const pending = rows.flatMap(r => r.tasks.filter(t => !done(t) && t.taskId !== "publish_incremental"));
    const { llm, semanticMode } = readConfig(configPath);
    let paused = false;
    if (semanticMode === "llm" && /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(llm.baseUrl)) {
      const response = await fetch(llm.baseUrl.replace(/\/$/, "") + "/quota", { signal: AbortSignal.timeout(4000), redirect: "error" }).catch(() => null);
      paused = response?.ok ? !!(await response.json()).paused : response?.status !== 404;
      if (response?.status === 404 && llm.model === "gpt-6-luna") {
        const failures = pending.filter(t => t.status === "failed" && t.lastRun &&
          !checked.has(t.lastRun.jobId) && /HTTP (429|502)/.test(t.lastRun.error ?? ""));
        if (nextProbe ? Date.now() >= nextProbe : failures.length > 0) {
          const probe = await fetch(llm.baseUrl.replace(/\/$/, "") + "/chat/completions", {
            method: "POST", redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(480_000)]),
            headers: { "Content-Type": "application/json", Authorization: "Bearer " + (llm.apiKey || process.env[llm.apiKeyEnv]) },
            body: JSON.stringify({ model: llm.model, messages: [{ role: "user", content: "Reply with OK only." }] }),
          }).catch(() => null);
          if (probe?.ok) {
            if (/^ok[.!]?$/i.test((await probe.json()).choices?.[0]?.message?.content?.trim())) nextProbe = 0;
            else nextProbe = Date.now() + 900_000;
          } else if (nextProbe || !probe || probe.status === 429 || quotaError.test(await probe.text())) {
            nextProbe = Date.now() + 900_000;
          }
        }
        for (const task of failures) checked.add(task.lastRun!.jobId);
        paused = !!nextProbe;
      }
    }
    const local = new Set(["confirm_structure", "step0_materialize", "prepare_videos", "prepare_subtitles",
      "align_reader_audio", "align_chapter_audio", "step3_reference_track_align", "prep_media_work",
      "post_prepare_videos", "post_reader_align", "post_reader_pack_assemble", "step1_assemble", "step2_assemble_graph"]);
    function available({ taskId, plannedSteps }: Task) {
      if (local.has(taskId)) return true;
      const needs = plannedSteps.filter(s => s.executor === "llm_vision" || s.executor === "llm_text");
      if (!needs.length && taskId !== bridge && taskId !== graph) return true;
      return !paused && !isPoolTripped?.("llm_total") && (needs.length
        ? needs.every(s => !isPoolTripped?.(s.executor as ResourcePoolId)) : !isPoolTripped?.("llm_text"));
    }
    if (process.connected) process.send?.({ paused });
    for (const { key, tasks, running } of rows) {
      if (controller.signal.aborted) return;
      if (running) {
        const last = progress.get(running.jobId);
        if (!last || last.count !== running.logs.length) progress.set(running.jobId, { count: running.logs.length, time: Date.now() });
        const stale = last && last.count === running.logs.length && Date.now() - last.time > 2 * 3600_000;
        report(key, (stale ? "超过两小时无新日志，请检查 " : "运行中 ") + running.currentTask);
        continue;
      }
      if (tasks.some(t => t.status === "running")) { report(key, "已有运行记录，未重复启动"); continue; }
      const task = tasks.find(t => ["ready", "failed"].includes(t.status) && t.taskId !== "publish_incremental" && available(t) &&
        t.dependsOn.every(id => tasks.some(d => d.taskId === id && done(d))) &&
        (t.taskId !== graph || !graphBusy) && (t.taskId !== bridge || !pending.some(p => p.taskId !== bridge)));
      if (!task) {
        const wait = tasks.find(t => !done(t) && t.taskId !== "publish_incremental");
        report(key, wait ? "等待 " + wait.taskId + " " + wait.status : "处理完成，未自动发布");
        continue;
      }
      const id = key + "/" + task.taskId;
      if (task.status === "failed") {
        const prior = retries.get(id);
        const error = task.lastRun?.error ?? "";
        const count = (prior?.count ?? 0) + 1;
        const transient = /HTTP (408|429|5\d\d)|timeout|timed out|fetch failed|unreachable|ECONN|aborted/i.test(error);
        if (!transient || count > 3 || !task.lastRun) {
          report(key, "需人工处理 " + task.taskId + "，请查看任务日志");
          continue;
        }
        if (prior?.jobId === task.lastRun.jobId) continue;
        if (Date.now() - Date.parse(task.lastRun.finishedAt!) < count * 60_000) { report(key, "等待重试 " + task.taskId); continue; }
        retries.set(id, { jobId: task.lastRun.jobId, count });
      }
      if (launch(key, task)) {
        report(key, "已调度 " + task.taskId);
        if (task.taskId === graph) graphBusy = true;
      }
    }
  }

  function unlock() {
    if (existsSync(lock) && readFileSync(lock, "utf8") === String(process.pid)) rmSync(lock);
  }
  return {
    status,
    connect(read: Inspect, run: Launch, tripped?: (id: ResourcePoolId) => boolean) {
      inspect = read; launch = run; isPoolTripped = tripped;
    },
    start() {
      if (existsSync(lock)) {
        const pid = Number(readFileSync(lock, "utf8"));
        try { process.kill(pid, 0); throw new Error("自动运维正在运行，PID " + pid); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
          rmSync(lock);
        }
      }
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      process.once("exit", unlock);
      console.log("自动运维已启用，仅处理", keys.join(", "));
      async function poll() {
        try { await tick(); }
        catch (error) { console.error("自动运维检查失败", error); }
        if (!controller.signal.aborted) timer = setTimeout(poll, 60_000);
      }
      void poll();
    },
    stop() {
      controller.abort();
      clearTimeout(timer);
      unlock();
    },
  };
}
