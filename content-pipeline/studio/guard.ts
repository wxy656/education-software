import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const args = process.argv.slice(2);
const base = "http://127.0.0.1:" + Number(process.env.PIPELINE_PORT || 4280) + "/api/studio/";
let stopping = false;

async function api(path: string) {
  const response = await fetch(base + path, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("工作台 HTTP " + response.status);
  return response.json();
}

const adopt = args[0]?.match(/^--adopt-pid=(\d+)$/);
if (adopt) {
  args.shift();
  const pid = Number(adopt[1]);
  const health = await api("health");
  if (!health.automatic || !args.includes("--series=" + Object.keys(health.automatic).join(",")) ||
    Number(readFileSync(join(health.preparedDir, ".studio-auto.pid"), "utf8")) !== pid) throw new Error("自动运维范围或进程不匹配");
  console.log("[自动运维] 接管存量工作台监控", pid);
  for (;;) {
    try { process.kill(pid, 0); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") break; throw e; }
    const jobs = await api("jobs").catch(() => null);
    const current = await api("health").catch(() => null);
    if (jobs && current?.automatic && !jobs.jobs.some((job: { status: string }) => job.status === "running") &&
      !Object.values(current.automatic).some(s => String(s).includes("正在隔离修复")) &&
      Number(readFileSync(join(health.preparedDir, ".studio-auto.pid"), "utf8")) === pid) {
      console.log("[自动运维] 存量任务已结束，切换新版调度器");
      process.kill(pid, "SIGTERM");
      await delay(3000);
      break;
    }
    await delay(60_000);
  }
}

let crashes = 0;
for (;;) {
  let started = false;
  const child = fork(join(import.meta.dirname, "server.ts"), ["--auto", ...args], { execArgv: ["--import", "tsx"] });
  const stop = () => { stopping = true; child.kill("SIGTERM"); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.on("message", () => { started = true; });
  const code = await new Promise<number | null>(resolve => child.once("exit", resolve));
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (stopping || code === 0) break;
  if (!started || ++crashes > 3) { process.exitCode = code || 1; break; }
  console.error("[自动运维] 工作台异常退出，准备重启", crashes);
  await delay(10_000 * crashes);
}
