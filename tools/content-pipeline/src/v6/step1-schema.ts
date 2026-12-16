import { Type, type Static } from "@sinclair/typebox";
import { ENGLISH_KNOWLEDGE_SUBTYPES } from "@education-software/contracts/graph-protocol";

export const closed = { additionalProperties: false } as const;
export const text = Type.String({ minLength: 1, pattern: "\\S" });
export const texts = Type.Array(text);
export const nullable = Type.Union([text, Type.Null()]);
export const themes = { primaryThemeId: text, secondaryThemeIds: texts };
export const story = { storyUniverse: nullable, characters: texts, synopsis: text, storyArcNote: nullable, ...themes };
export const narrative = Type.Object({ kind: Type.Literal("story"), setting: text, characters: texts,
  problem: nullable, events: texts, resolution: nullable }, closed);
export const term = {
  subtype: Type.String({ enum: [...ENGLISH_KNOWLEDGE_SUBTYPES] }), prototype: text, displayText: text,
  sense: nullable, meaningBrief: text, taxonomyRuleId: nullable,
};
export const instance = { surfaceForm: text, collocationTarget: nullable, contextBrief: text };
export const pageInstance = { ...instance, pdfPage: Type.Integer(), quote: text };
const termSchema = Type.Object(term, closed);
export type Term = Static<typeof termSchema>;

