import { mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const watch = process.argv.includes("--watch");
const ports = [...new Set([4283, 4282, Number(process.env.PIPELINE_PORT || 4283)])];
const report = resolve(import.meta.dirname, "../../runtime-data/pipeline-status.md");
const time = date => date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });

async function get(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}/api/studio/${path}`, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

async function snapshot() {
  const lines = ["# 素材管道运行状态", "", "北京时间 " + time(new Date()), ""];
  const servers = await Promise.all(ports.map(async port => {
    try {
      const health = await get(port, "health");
      return { port, health, jobs: (await get(port, "jobs")).jobs };
    } catch {
      lines.push(`端口 ${port} 无法连接，以下信息可能不完整。`, "");
    }
  }));
  const auto = servers.find(s => s?.health.automatic);
  const jobs = servers.filter(s => s && (!auto || s.health.preparedDir === auto.health.preparedDir))
    .flatMap(s => s.jobs.map(job => ({ ...job, port: s.port, root: s.health.runtimeDir })))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const states = auto?.health.automatic;
  const keys = states ? Object.keys(states) : [...new Set(jobs.map(j => j.seriesKey))];
  lines.push("| 系列 | 状态 | 完成数 | 最近完成的作品 | 最近缓存写入 | 端口 |", "|---|---|---|---|---|---|");
  for (const key of keys.sort()) {
    const job = jobs.find(j => j.seriesKey === key);
    let status = states?.[key] || "无记录", progress = "-", work = "-", updated = "-";
    if (job?.status === "running" || job?.status === "failed") {
      const detail = await get(job.port, "jobs/" + job.jobId).catch(() => null);
      const match = detail?.logs.join("\n").matchAll(/\[W\d+ · (\d+\/\d+)\] (\S+)/g).toArray().at(-1);
      progress = match?.[1] || "-";
      work = match?.[2] || "-";
      const task = job.currentTask || job.taskIds.at(-1);
      if (job.status === "running") {
        status = task === "step1_pedagogy" ? "L1 知识抽取中" : "运行中 " + task;
        if (states?.[key]?.includes("无新日志")) status = states[key];
        if (task === "step1_pedagogy") {
          const dir = join(job.root, "studio", key, "step1/llm-cache/atomic");
          const dirs = await readdir(dir).catch(() => []);
          const latest = Math.max(...await Promise.all(dirs.map(d => stat(join(dir, d)).then(s => s.mtimeMs).catch(() => 0))));
          if (latest > 0) updated = time(new Date(latest)).split(" ").at(-1);
        }
      } else {
        const reason = job.error?.includes("Unknown item ") ? "题目编号不匹配" : task;
        const action = states?.[key];
        status = "失败 " + reason + (action && !action.includes("运行记录") ? " · " + action : "");
      }
    } else if (status === "等待 step3_shelf_bridge ready") status = "L2 完成，等待 L3";
    else if (!states && job?.status === "completed") status = "已完成 " + job.taskIds.at(-1);
    lines.push("| " + [key, status, progress, work, updated, job?.port || "-"].join(" | ") + " |");
  }
  return lines.join("\n") + "\n";
}

do {
  const text = await snapshot();
  if (watch && process.stdout.isTTY) console.clear();
  if (!watch || process.stdout.isTTY) console.log(text);
  if (!watch) break;
  await mkdir(resolve(report, ".."), { recursive: true });
  const temp = report + "." + process.pid;
  await writeFile(temp, text);
  await rename(temp, report);
  await delay(30_000);
} while (watch);
