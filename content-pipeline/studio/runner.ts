import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SeriesPlan, TargetTaskItem } from "@education-software/contracts";
import { readConfig } from "./config.js";

type Log = (line: string) => void;
export type StudioOptions = {
  automatic?: ReturnType<typeof import("./auto.js").createSupervisor>;
  preparedDir: string; mediaRoot: string; contentRoot: string; runtimeDir: string; configPath?: string;
  intakePlanner?: (input: { seriesKey: string; sourceRoots: string[]; subjectId: string }) => Promise<SeriesPlan>;
  intakeTaskRunner?: (input: { plan: SeriesPlan; taskId: string; force: boolean; log: Log }) => Promise<void>;
};

export async function runTask(options: StudioOptions & { configPath: string },
  plan: SeriesPlan, task: TargetTaskItem, force: boolean, log: Log) {
  const { taskId } = task;
  if (taskId === "confirm_structure") {
    const block = plan.reviewFlags.find(flag => flag.severity === "block");
    if (block) throw new Error(block.message);
    log("结构核对完成，无阻断项");
    return;
  }
  const { preparedDir, mediaRoot, contentRoot, runtimeDir: dir, configPath } = options;
  const graph = join(dir, "knowledge-graph.sqlite"), base = join(contentRoot, "global/knowledge-graph.sqlite");
  const graphDb = existsSync(graph) ? graph : base;
  if (task.layer === 0 && !plan.legacyAdapter) {
    if (!options.intakeTaskRunner) throw new Error("请先完成 Phase 2 前置抽取能力挂接：" + taskId);
    return options.intakeTaskRunner({ plan, taskId, force, log });
  }
  const config = readConfig(configPath);
  const { tts } = config;
  const env = { ...process.env };
  const speechKey = tts.apiKey || env[tts.apiKeyEnv];
  if (speechKey && taskId === "digitize_assessments") env.PIPELINE_TTS_API_KEY = speechKey;
  const secrets = [config.llm, tts, config.asr].map(s => s.apiKey || env[s.apiKeyEnv]).filter(Boolean);
  function launch(args: string[]) {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, args, { cwd: join(import.meta.dirname, ".."), env });
      let stderr = "", tail = "";
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => {
        for (const key of secrets) chunk = chunk.replaceAll(key!, "***");
        if (stream === child.stderr) stderr = (stderr + chunk).slice(0, 2000);
        else tail = chunk.trim().slice(-500);
        log(chunk.trimEnd());
      });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve() : reject(new Error(`子进程退出码 ${code} · ${stderr.trim() || tail}`)));
    });
  }
  function cli(command: string, ...args: string[]) {
    log("graph-cli " + [command, ...args].join(" "));
    return launch(["--import", "tsx", "src/v6/graph-cli.ts", command, ...args]);
  }
  const media = ["--media-root", mediaRoot], prepared = ["--prepared-dir", preparedDir];
  const series = ["--series", plan.seriesId], concurrency = ["--concurrency", String(config.concurrency)];
  const semantic = existsSync(configPath) ? ["--config", configPath] : [];
  const graphSemantic = config.llm.graphModel?.trim() ? [...semantic, "--llm-model", config.llm.graphModel.trim()] : semantic;
  const database = ["--graph-db", graphDb];
  const readers = join(dir, "reader-packs"), cache = join(dir, ".cache");
  const forceArgs = force ? ["--force"] : [];
  const workIds = ["--work-ids", plan.works.map(w => w.workId).join(",")];
  const step0 = join(dir, "step0"), step1 = join(dir, "step1"), prep = join(dir, "prep-media"), step2 = join(dir, "step2");
  switch (taskId) {
    case "step0_materialize":
      return cli("step0", ...series, ...prepared, ...media, "--slice", "full", "--semantic-mode", config.semanticMode, "--out-dir", step0);
    case "step1_pedagogy":
      return cli("step1", ...semantic, ...media, "--in-dir", step0, "--out-dir", step1);
    case "step2_series_graph":
      await cli("prep-media", ...concurrency, ...media, "--in-dir", step1, "--out-dir", prep);
      await cli("step2", ...graphSemantic, ...prepared, "--in-dir", prep, "--out-dir", step2);
      return cli("pack", ...series, "--step2-dir", step2, "--out-dir", dir);
    case "step3_shelf_bridge":
      return cli("step3", ...graphSemantic, ...series, ...prepared, "--in-dir", step2, "--out-dir", dir,
        ...existsSync(base) ? ["--base-graph", base] : []);
    case "digitize_assessments":
      return cli("digitize-v23", ...semantic, ...media, "--graph-db", graph, ...workIds, "--out-dir", dir,
        "--tts-provider", tts.provider === "auto" ? "doubao" : tts.provider!,
        ...tts.voice ? ["--tts-voice", tts.voice] : [], ...tts.baseUrl ? ["--tts-base-url", tts.baseUrl] : []);
    case "align_reader_audio":
    case "align_chapter_audio":
      return cli("extract-readers", ...semantic, ...database, ...media, ...prepared, ...series, ...concurrency, "--cache-dir", cache, "--out-dir", readers);
    case "enrich_reader_pack":
      return cli("enrich-readers", ...semantic, ...workIds, ...concurrency, "--reader-packs", readers, "--cache-dir", cache, ...forceArgs);
    case "prepare_videos":
      return cli("prepare-videos", ...database, ...media, ...series, ...concurrency, "--out-dir", join(dir, "video-cache"), ...forceArgs);
    case "publish_incremental":
      return launch(["publish/build-edu-content-graph.mjs", "--series", plan.seriesKey, "--content-root", contentRoot,
        "--runtime-dir", dir, ...prepared, ...media]);
    default:
      throw new Error("没有可用的执行器：" + taskId);
  }
}
