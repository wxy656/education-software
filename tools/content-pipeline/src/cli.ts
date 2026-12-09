import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import type { CadenceConfig, WeeklyPlan } from "@education-software/contracts";

import { buildPreparedExerciseInputs, loadPreparedEnglish, type PreparedEnglishData } from "./adapters/prepared-english.js";
import { bankIdPattern, bankVersionPattern, materializeBankMedia, packPracticeBankZip, verifyPracticeBankZip } from "./atoms/bank-packer.js";
import { resolveFfmpegBinary } from "./atoms/media-ffmpeg.js";
import { readLearnerSignalsFromSqlite, writeKnowledgeBundleToSqlite } from "./atoms/sqlite-bundle.js";
import { checkContract } from "./contract.js";
import { scheduleWeeklyPlan } from "./engines/curriculum-scheduler.js";
import { generatePlannedExercises } from "./engines/exercise-generator.js";
import { buildKnowledgeGraph } from "./engines/knowledge-graph-builder.js";
import { renderQuickReviewHtml } from "./engines/review-page.js";

const usage = `Usage: npm --workspace=tools/content-pipeline run cli -- <command>

  build-plan --prepared-dir <dir> [--units pu1_u7,pu1_u8] [--cadence <path>]
             [--week-label <label>] [--plan-status draft|active] [--db <learner.sqlite>] [--out-dir <dir>]
  build-bank --prepared-dir <dir> [--units pu1_u7,pu1_u8] [--plan <weekly-plan.json>]
             [--cadence <path>] [--week-label <label>] [--media-root <dir>]
             [--media-mode auto|real|synthetic] [--bank-id <id>] [--version <version>] [--out-dir <dir>]
  verify-zip <zip-path>`;
const stringOption = { type: "string" } as const;
const commonOptions = {
  "prepared-dir": stringOption,
  units: stringOption,
  cadence: stringOption,
  "week-label": { ...stringOption, default: "Week 1" },
  "out-dir": stringOption,
};
const defaultCadence = new URL("../configs/english-pu1-cadence.v1.json", import.meta.url);
const protectedRoots = [
  "/data/英语资料",
  "/data/project-other/education_software/_local-data/english-prepared",
];

function resolvedForWrite(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Output path is a dangling symlink: ${path}`);
  }
  return join(resolvedForWrite(dirname(path)), basename(path));
}

function outputPath(path: string): string {
  const resolved = resolvedForWrite(resolve(path));
  for (const root of protectedRoots) {
    const rel = relative(resolvedForWrite(root), resolved);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
      throw new Error(`Output path is inside a read-only input directory: ${path}`);
    }
  }
  return resolved;
}

function writeOutput(path: string, content: string | Uint8Array) {
  const target = outputPath(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const readJson = <T>(path: string | URL) => JSON.parse(readFileSync(path, "utf8")) as T;

function loadInputs(preparedDir: string | undefined, units: string | undefined) {
  if (!preparedDir) throw new Error("--prepared-dir is required");
  const unitIds = units?.split(",").map((unitId) => unitId.trim()).filter(Boolean);
  const prepared = loadPreparedEnglish({ preparedDir, unitIds });
  if (!prepared.backboneUnits.length) throw new Error("No prepared knowledge units matched the requested units");
  return { prepared, graph: buildKnowledgeGraph(prepared) };
}

function buildPlan(
  prepared: PreparedEnglishData,
  graph: ReturnType<typeof buildKnowledgeGraph>,
  { cadencePath, weekLabel, includeAllUnits, status = "draft", dbPath }: {
    cadencePath?: string; weekLabel: string; includeAllUnits: boolean; status?: "draft" | "active"; dbPath?: string;
  },
): WeeklyPlan {
  const cadence = readJson<CadenceConfig>(cadencePath ?? defaultCadence);
  checkContract("cadenceConfig", cadence, "Cadence config");
  const firstUnitId = prepared.backboneUnits[0].unitId;
  const currentBackboneUnitKeys = prepared.backboneUnits
    .filter(({ unitId }) => includeAllUnits || unitId === firstUnitId)
    .map(({ unitKey }) => unitKey);
  const signals = dbPath ? readLearnerSignalsFromSqlite(dbPath) : undefined;
  const { plan } = scheduleWeeklyPlan({
    planId: `${cadence.cadenceId}:${weekLabel}`, weekLabel, cadence, ...graph,
    currentBackboneUnitKeys, ...signals,
  });
  return { ...plan, status };
}

async function main([command, ...args]: string[]) {
  if (!command || ["--help", "-h"].includes(command) || args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return;
  }
  if (command === "verify-zip") {
    if (args.length !== 1) throw new Error("Usage: verify-zip <zip-path>");
    const { ok, manifest, qa, errors } = verifyPracticeBankZip(readFileSync(args[0]));
    console.log(json({ ok, manifest, stats: qa?.stats, warnings: qa?.warnings, errors }).trimEnd());
    if (!ok) process.exitCode = 1;
    return;
  }
  if (command === "build-plan") {
    const { values } = parseArgs({ args, options: { ...commonOptions, "plan-status": stringOption, db: stringOption } });
    const status = values["plan-status"] ?? "draft";
    if (status !== "draft" && status !== "active") throw new Error("--plan-status must be draft or active");
    const dbPath = values.db && outputPath(values.db);
    const { prepared, graph } = loadInputs(values["prepared-dir"], values.units);
    const plan = buildPlan(prepared, graph, {
      cadencePath: values.cadence, weekLabel: values["week-label"], includeAllUnits: values.units !== undefined, status, dbPath,
    });
    const bundle = {
      resourceAssets: prepared.resourceAssets, knowledgeUnits: graph.knowledgeUnits, materialCards: graph.materialCards,
      weeklyPlans: [plan],
    };
    if (dbPath) {
      mkdirSync(dirname(dbPath), { recursive: true });
      writeKnowledgeBundleToSqlite(dbPath, bundle);
    }
    if (values["out-dir"] || !dbPath) checkContract("weeklyPlan", plan, "Weekly plan");
    if (values["out-dir"]) {
      writeOutput(join(values["out-dir"], "knowledge-bundle.json"), json(bundle));
      writeOutput(join(values["out-dir"], "weekly-plan.json"), json(plan));
    }
    console.log(json({
      planId: plan.planId, status: plan.status, scheduledItemCount: plan.scheduledItems.length, ...graph.stats,
    }).trimEnd());
    return;
  }
  if (command !== "build-bank") throw new Error(`Unknown command: ${command}\n${usage}`);

  const { values } = parseArgs({
    args, options: {
      ...commonOptions, plan: stringOption, "media-root": stringOption, "media-mode": stringOption,
      "bank-id": { ...stringOption, default: "weekly-practice" }, version: { ...stringOption, default: "v1" },
    },
  });
  const mediaMode = values["media-mode"] ?? "auto";
  if (mediaMode !== "auto" && mediaMode !== "real" && mediaMode !== "synthetic") {
    throw new Error("--media-mode must be auto, real, or synthetic");
  }
  const bankId = values["bank-id"];
  const version = values.version;
  if (!bankIdPattern.test(bankId) || !bankVersionPattern.test(version)) throw new Error("Invalid bank ID or version");
  const outDir = outputPath(values["out-dir"] ?? "content-pipeline-out");
  const { prepared, graph } = loadInputs(values["prepared-dir"], values.units);
  const plan = values.plan ? readJson<WeeklyPlan>(values.plan) : buildPlan(prepared, graph, {
    cadencePath: values.cadence, weekLabel: values["week-label"], includeAllUnits: values.units !== undefined,
  });
  if (values.plan) checkContract("weeklyPlan", plan, values.plan);
  const inputs = buildPreparedExerciseInputs({ prepared, plan, knowledgeUnits: graph.knowledgeUnits });
  const { bankData, mediaTasks, paperAndOralTasks } = generatePlannedExercises({
    ...inputs, plan, knowledgeUnits: graph.knowledgeUnits, bankId, version, title: `${plan.weekLabel} · 每周练习`,
    audioLocale: "en-GB",
    meta: { curriculumId: plan.curriculumId, subjectId: prepared.backboneUnits[0].subjectId, language: "en-GB" },
    // Generated phonics uses source-free TTS slots. Real-only builds select recorded exercises.
    maxPhonicsQuestions: mediaMode === "real" ? 0 : undefined,
  });
  const mediaFiles = await materializeBankMedia({
    mediaTasks, mediaRoot: values["media-root"], mediaMode,
    ffmpegPath: mediaMode === "synthetic" ? undefined : resolveFfmpegBinary(),
    cacheDir: outputPath(join(outDir, "media-cache", mediaMode)),
  });
  const { zipBytes, qa } = packPracticeBankZip({ bankData, mediaFiles });
  const verification = verifyPracticeBankZip(zipBytes);
  if (!verification.ok) throw new Error(verification.errors.join("\n"));

  for (const [path, bytes] of mediaFiles) writeOutput(join(outDir, "review-media", path), bytes);
  const zipName = `${bankId}-${version}.zip`;
  writeOutput(join(outDir, `${bankId}.json`), json(bankData));
  writeOutput(join(outDir, zipName), zipBytes);
  writeOutput(join(outDir, "paper-tasks.json"), json(paperAndOralTasks));
  writeOutput(join(outDir, "review.html"), renderQuickReviewHtml({
    plan, bankData, qa, paperAndOralTasks, mediaDirPrefix: "review-media/",
  }));
  console.log(json({
    bankId, version, zipPath: join(outDir, zipName), paperTaskCount: paperAndOralTasks.length, ...qa.stats,
  }).trimEnd());
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
