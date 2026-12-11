import type { GraphConcept, LearningAtom, PedagogicalRole, PreparedAdaptationDraft } from "@education-software/contracts/graph-protocol";
import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import type { SourceAnchor } from "@education-software/contracts/resource-index";
import { interactionForm } from "./canonical-key.js";
import type { SourceOption } from "./source-data.js";

export const wordsIn = (text: string) => text.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? [];
export const unique = <T>(values: Iterable<T>) => [...new Set(values)];
export const quoteKey = (text: string) => text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();

export function detectNames(text: string, names: readonly string[]): string[] {
  return names.filter(name => new RegExp(`\\b${name}\\b`, "i").test(text));
}

export function normalizeOptions(options: SourceOption[] = []): PreparedAdaptationDraft["options"] {
  return options.map((option, i) => {
    if (typeof option !== "string") return { optionId: option.optionId ?? option.id ?? String(i + 1), text: option.text };
    const labeled = option.match(/^([A-Z]|\d+)[.)]\s+(.+)$/s);
    return { optionId: labeled?.[1] ?? String(i + 1), text: labeled?.[2] ?? option };
  });
}

export function profileBuilder(bundle: CleanSourceBundle): {
  profile: WorkProfile;
  asset: (id: string) => CleanSourceBundle["resourceAssets"][number];
  atom: (suffix: string, type: string, form: string | undefined, anchor: SourceAnchor,
    fields?: Partial<Omit<LearningAtom, "atomId" | "workId" | "order" | "sourceAnchor" | "atomType" | "interactionFormId">>) => LearningAtom;
  learn: (concept: GraphConcept, atom: LearningAtom, sourceAnchor: SourceAnchor,
    pedagogicalRole: PedagogicalRole, clarity?: number) => string;
} {
  const workId = bundle.work.workId;
  const profile: WorkProfile = {
    work: { ...bundle.work, themeIds: [], skillDimensionIds: [], strategyIds: [] },
    resourceAssets: bundle.resourceAssets, atoms: [], concepts: [], appearances: [], traps: [],
  };
  const concepts = new Map<string, GraphConcept>();
  const seen = new Set<string>();
  const assets = new Map(bundle.resourceAssets.map(asset => [asset.assetId, asset]));
  return {
    profile,
    asset(id) {
      const asset = assets.get(id);
      if (!asset) throw new Error(`${workId}: missing asset ${id}`);
      return asset;
    },
    atom(suffix, atomType, form, sourceAnchor, fields) {
      const atom: LearningAtom = {
        atomId: `${workId}:${suffix}`, workId, order: profile.atoms.length, atomType,
        interactionFormId: form && interactionForm(form) || undefined, sourceAnchor,
        origin: "native", trustStatus: sourceAnchor.trustStatus ?? assets.get(sourceAnchor.assetId)?.trustStatus ?? "ai_extracted",
        ...fields,
      };
      profile.atoms.push(atom);
      return atom;
    },
    learn(concept, atom, sourceAnchor, pedagogicalRole, clarity = 0.9) {
      const id = concept.conceptId;
      const existing = concepts.get(id);
      if (!existing) {
        concepts.set(id, concept);
        profile.concepts.push(concept);
      } else {
        existing.meaningBrief ??= concept.meaningBrief;
        if (concept.examples?.length) existing.examples = unique([...(existing.examples ?? []), ...concept.examples]);
      }
      const key = JSON.stringify([id, atom.atomId, sourceAnchor, pedagogicalRole, concept.displayText]);
      if (!seen.has(key)) {
        seen.add(key);
        profile.appearances.push({ conceptId: id, atomId: atom.atomId, sourceAnchor, pedagogicalRole, clarity,
          surfaceForm: concept.displayText });
      }
      return id;
    },
  };
}
export type ProfileBuilder = ReturnType<typeof profileBuilder>;
