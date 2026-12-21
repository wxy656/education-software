import type { ContentGenre, RawInventory, SeriesPlan, TargetTaskItem } from "@education-software/contracts";

export interface MaterialSlotDef {
  slot: string;
  label: string;
  required: boolean;
}

export interface BlueprintTaskDef {
  taskId: string;
  title: string;
  required: boolean;
  dependsOn: string[];
  slots: string[];
  fallbackOption?: { id: string; label: string };
  planSteps(plan: SeriesPlan, inventory?: RawInventory, context?: { fallbackAccepted: boolean }): TargetTaskItem["plannedSteps"];
}

export interface SubjectGenreBlueprint {
  subjectId: string;
  genre: ContentGenre;
  materialSlots: MaterialSlotDef[];
  tasks: BlueprintTaskDef[];
  resolveSlots?(plan: SeriesPlan, inventory?: RawInventory): SeriesPlan["materialSlots"];
}

export interface TaskRunState {
  status: "running" | "completed" | "failed" | "skipped";
  lastRun?: TargetTaskItem["lastRun"];
}

export interface TaskBoardBuildOptions {
  inventory?: RawInventory;
  runStates?: Record<string, TaskRunState>;
  existingOutputs?: Record<string, { copiedAt: number; issue?: string }>;
  generatedAt?: string;
}
