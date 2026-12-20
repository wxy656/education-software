import type { SeriesPlan, SeriesTaskBoard, TargetTaskItem } from "@education-software/contracts";
import { checkContract } from "../contract.js";
import { getBlueprint } from "./registry.js";
import type { BlueprintTaskDef, TaskBoardBuildOptions } from "./types.js";

function orderedTasks(tasks: BlueprintTaskDef[]) {
  const definitions = new Map(tasks.map(task => [task.taskId, task]));
  if (definitions.size !== tasks.length) throw new Error("Duplicate blueprint taskId");
  const layers = new Map<string, number>();
  const visiting = new Set<string>();
  function depth(id: string): number {
    const known = layers.get(id);
    if (known !== undefined) return known;
    const task = definitions.get(id);
    if (!task) throw new Error(`Unknown dependency: ${id}`);
    if (visiting.has(id)) throw new Error(`Blueprint dependency cycle: ${id}`);
    visiting.add(id);
    const layer = 1 + Math.max(-1, ...task.dependsOn.map(depth));
    visiting.delete(id);
    layers.set(id, layer);
    return layer;
  }
  return tasks.map(task => ({ ...task, layer: depth(task.taskId) }))
    .sort((a, b) => a.layer - b.layer || Number(b.required) - Number(a.required));
}

function satisfied(task: TargetTaskItem): boolean {
  return task.status === "completed" || (!task.required && task.status === "skipped");
}

export function buildSeriesTaskBoard(plan: SeriesPlan, options: TaskBoardBuildOptions = {}): SeriesTaskBoard {
  const { seriesId, seriesKey, subjectId, title, genre } = plan;
  const blueprint = getBlueprint(subjectId, genre);
  const sources = blueprint.resolveSlots?.(plan, options.inventory) ?? plan.materialSlots;
  const materialSlots: SeriesTaskBoard["materialSlots"] = blueprint.materialSlots.map(def => {
    const source = sources[def.slot];
    return { ...def, status: source?.status ?? "missing", assetCount: source?.assetIds.length ?? 0,
      ...(source?.note && { note: source.note }) };
  });
  const block = plan.reviewFlags.find(flag => flag.severity === "block");
  const byId = new Map<string, TargetTaskItem>();
  for (const def of orderedTasks(blueprint.tasks)) {
    const { taskId, title, layer, required, dependsOn } = def;
    const run = options.runStates?.[taskId];
    const output = options.existingOutputs?.[taskId];
    const legacy = plan.legacyAdapter && layer === 0 && !run;
    const missingMaterials: TargetTaskItem["missingMaterials"] = legacy ? [] : materialSlots
      .filter(item => def.slots.includes(item.slot) && item.status !== "present")
      .map(({ slot, label, required }) => ({ slot, label, severity: required ? "required" : "optional" }));
    const item: TargetTaskItem = {
      taskId, title, layer, required, dependsOn, missingMaterials, status: "ready", plannedSteps: [],
      ...(run?.lastRun && { lastRun: run.lastRun }),
    };
    const selection = plan.fallbackSelections?.[taskId];
    if (missingMaterials.length && def.fallbackOption && !missingMaterials.some(m => m.severity === "required")) {
      item.fallbackOption = { ...def.fallbackOption,
        decision: selection === "accept" ? "accepted" : selection === "skip" && !required ? "skipped" : "pending" };
    }
    const decision = item.fallbackOption?.decision;
    if (taskId === "confirm_structure" && block) item.status = "missing_required";
    else if (block && layer > 0) item.status = "blocked_by_dep";
    else if (legacy) item.status = "completed";
    else if (run && (run.status !== "skipped" || !required)) item.status = run.status;
    else if (output && !output.issue && dependsOn.every(id => {
      const dependency = byId.get(id)!;
      const finished = dependency.lastRun?.finishedAt;
      return satisfied(dependency) && (!finished || Date.parse(finished) <= output.copiedAt);
    })) item.status = "completed";
    else if (decision === "pending") item.status = "fallback_available";
    else if (decision === "skipped") item.status = "skipped";
    else if (missingMaterials.length && !decision) item.status = "missing_required";
    else if (dependsOn.some(id => !satisfied(byId.get(id)!))) item.status = "blocked_by_dep";
    if (!legacy && item.status !== "skipped" && item.status !== "missing_required") {
      item.plannedSteps = def.planSteps(plan, options.inventory, { fallbackAccepted: decision === "accepted" });
    }
    byId.set(taskId, item);
  }
  const tasks = [...byId.values()];
  const pending = tasks.find(task => task.taskId !== "publish_incremental" && !satisfied(task));
  const blockingReason = block?.message ?? (pending && `等待完成：${pending.title}`);
  const board: SeriesTaskBoard = {
    seriesId, seriesKey, subjectId, title, genre, materialSlots, tasks,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    publishReady: !blockingReason,
    ...(blockingReason && { blockingReason }),
  };
  checkContract("seriesTaskBoard", board, seriesKey);
  return board;
}
