import type { ContentGenre } from "@education-software/contracts";
import { englishBlueprints } from "./english.js";
import type { SubjectGenreBlueprint } from "./types.js";

const registry = new Map<string, SubjectGenreBlueprint>();

export function registerBlueprint(blueprint: SubjectGenreBlueprint): void {
  registry.set(`${blueprint.subjectId}:${blueprint.genre}`, blueprint);
}

export function getBlueprint(subjectId: string, genre: ContentGenre): SubjectGenreBlueprint {
  const blueprint = registry.get(`${subjectId}:${genre}`);
  if (!blueprint) throw new Error(`Unknown blueprint: ${subjectId}/${genre}`);
  return blueprint;
}

export function listBlueprints(subjectId?: string): SubjectGenreBlueprint[] {
  return [...registry.values()].filter(item => subjectId === undefined || item.subjectId === subjectId);
}

englishBlueprints.forEach(registerBlueprint);
