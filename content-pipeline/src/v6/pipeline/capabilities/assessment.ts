import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type { AtomicCapability, MaterialInspection } from "../types.js";

const closed = { additionalProperties: false };
const text = Type.String({ minLength: 1 });
const texts = Type.Array(text);
const nullable = <Schema extends TSchema>(schema: Schema) => Type.Union([schema, Type.Null()]);
const fields = {
  prompt: nullable(text), instruction: nullable(text), audioScript: nullable(text),
  options: nullable(Type.Array(Type.Object({ optionId: text, text }, closed))),
  correctOptionIds: nullable(texts),
  matchingPairs: nullable(Type.Array(Type.Object({ leftId: text, leftText: text, rightId: text, rightText: text }, closed), { minItems: 2 })),
  wordCards: nullable(Type.Array(text, { minItems: 2 })), expectedSpeechTexts: nullable(Type.Array(text, { minItems: 1 })),
  oralRubric: nullable(Type.Object({ targetKeywords: texts, targetPatterns: texts, referencePoints: Type.Array(text, { minItems: 1 }),
    sampleResponse: nullable(text) }, closed)), acceptedAnswers: nullable(Type.Array(text, { minItems: 1 })),
};
const itemSchema = Type.Object({ atomId: text, ...fields }, closed);
export type DigitizedItems = { items: Static<typeof itemSchema>[] };

export const ITEM_BATCH_SIZE = 15;
const item = {
  goal: "assessment_pack", granularity: "item_batch", inputKey: "assessment_items", batchSize: ITEM_BATCH_SIZE,
  mergeMode: "record_array", arrayKey: "items", recordKey: "atomId",
  applicable: (i: MaterialInspection) => i.hasAssessments,
  resolveExecutor: (i: MaterialInspection) => i.hasVisualItems ? "llm_vision" : "llm_text",
} as const;
export const assessmentCapabilities: AtomicCapability[] = [
  { ...item, id: "digitize_assessment_items", requires: [], produces: ["assessmentsDigitized"],
    isSatisfied: i => i.assessmentsDigitized, schemaFields: fields,
    promptFragment: "Restore the original electronic questions using source prompts, page images and keys. Return one entry per atomId. "
      + "Replace provisional options and answers together. Supply spoken listening scripts, matching pairs, ordered speech targets, "
      + "oral scoring points or accepted writing answers as appropriate. Use null for unchanged fields. Never invent missing evidence." },
  { ...item, id: "tag_assessment_concepts", requires: ["assessmentsDigitized"], produces: ["assessmentConceptsTagged"],
    canCoGenerateWith: ["digitize_assessment_items"], isSatisfied: i => i.assessmentConceptsTagged,
    promptFragment: "For each atomId list the supplied concept IDs directly tested by the question. Exclude incidental vocabulary.",
    schemaFields: { conceptIds: texts } },
];
