import type { TaskLimiter } from "./task-scheduler.js";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { ENGLISH_KNOWLEDGE_SUBTYPES, type GraphConcept, type GraphWork } from "@education-software/contracts/graph-protocol";
import type { CleanSourceBundle } from "@education-software/contracts/pipeline-protocols";
import { DEFAULT_ENGLISH_TAXONOMIES as tables } from "@education-software/knowledge-graph";
import { canonicalConcept, canonicalSense, normalizePrototype } from "./canonical-key.js";
import { mediaFingerprint, renderPdfContactSheets, renderVideoStoryboard, type PdfRenderOptions, type VideoStoryboardOptions } from "./media-render.js";
import { cachedTask, stageRequest, validateSemanticJson, type SemanticStageOptions } from "./semantic-cache.js";
import type { RawAnchor } from "./source-data.js";
import { QualityReportCollector, validatedTask, type Table } from "./step1-validator.js";

export type Step1VisualSource =
  | ({ kind: "pdf"; assetId: string } & Omit<PdfRenderOptions, "outDir">)
  | ({ kind: "video"; assetId: string } & Omit<VideoStoryboardOptions, "outDir">);

export interface Step1Options extends SemanticStageOptions {
  runMedia?: TaskLimiter;
  mediaRoot?: string;
  renderImages?: (sources: readonly Step1VisualSource[], outDir: string | undefined) => Promise<readonly string[]> | readonly string[];
  quality?: QualityReportCollector;
  taxonomyVersions?: Record<string, string>;
}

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

export function node(row: Term, quote?: string): GraphConcept {
  const { subtype, displayText, meaningBrief } = row;
  return canonicalConcept(subtype, normalizePrototype(row.prototype), displayText, canonicalSense(subtype, row.sense ?? ""),
    row.taxonomyRuleId, meaningBrief, quote ? [quote] : undefined);
}

export function occurrence({ surfaceForm, contextBrief, collocationTarget }: {
  surfaceForm: string; contextBrief: string; collocationTarget: string | null;
}) {
  return { surfaceForm, contextBrief, collocationTarget: collocationTarget ?? undefined };
}

export function setStory(work: GraphWork, row: {
  primaryThemeId: string; secondaryThemeIds: string[]; characters: string[]; synopsis: string;
  storyUniverse: string | null; storyArcNote: string | null;
}) {
  work.themeIds = [row.primaryThemeId, ...row.secondaryThemeIds];
  work.characters = [...new Set(row.characters)];
  work.synopsis = row.synopsis;
  work.storyUniverse = row.storyUniverse ?? undefined;
  work.storyArcNote = row.storyArcNote ?? undefined;
}

export function pipeline(bundle: CleanSourceBundle, options: Step1Options) {
  const { mediaRoot, cacheDir, renderImages, quality = new QualityReportCollector() } = options;
  const readonlyRoots = [...(options.readonlyRoots ?? []), ...(mediaRoot ? [mediaRoot] : [])];
  const ask = stageRequest(options);
  const direct: TaskLimiter = fn => fn();
  const { runLimited = direct, runMedia = direct } = options;
  const { workId, title } = bundle.work;
  function path(ref: RawAnchor) {
    if (!mediaRoot) return;
    const file = bundle.resourceAssets.find(a => a.assetId === ref.assetId)?.localRelPath ?? ref.localRelPath;
    if (!file) return;
    const absolute = resolve(mediaRoot, file);
    const inside = relative(mediaRoot, absolute);
    if (isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep)) throw new Error("Invalid media path: " + file);
    return absolute;
  }
  function pdf(ref: RawAnchor, pages: number[], rotations?: Record<number, number>): Step1VisualSource[] {
    const pdfPath = path(ref)?.replace(/\.docx$/i, ".pdf");
    return pdfPath && /\.pdf$/i.test(pdfPath) && pages.length
      ? [{ kind: "pdf", assetId: ref.assetId, pdfPath, pages, rotations, foldedSpreads: bundle.genre === "graded_reader" }] : [];
  }
  async function task<S extends TSchema>(taskId: string, prompt: string, schema: S, dependencies: Table[],
    input: unknown, validate: (result: Static<S>, finalAttempt: boolean) => void, visuals: Step1VisualSource[] = []): Promise<Static<S>> {
    const sources: Step1VisualSource[] = [];
    const fingerprints = [];
    for (const media of visuals) {
      const fingerprint = await mediaFingerprint(media.kind === "pdf" ? media.pdfPath : media.videoPath);
      if (fingerprint) {
        sources.push(media);
        fingerprints.push(fingerprint);
      }
    }
    const taxonomy = Object.fromEntries(dependencies.map(key => [key, tables[key]]));
    const versions = Object.fromEntries(dependencies.map(key => [key, options.taxonomyVersions?.[key] ?? tables.versions[key]]));
    const hasTerms = JSON.stringify(schema).includes('"prototype"');
    const systemPrompt = "依据给定原文和图片做少儿英语教研。"
      + (dependencies.length > 0 ? "仅用给定标尺 ID，未收录的规则保留 displayText，taxonomyRuleId 填 null。" : "")
      + (hasTerms ? "prototype 用简短英文规范键，lexeme 用词典原形，chunk 用简短短语，grammar / pragmatics / phonics 用简短规则键，映射时与 taxonomyRuleId 一致，不写中文说明。"
        + "sense 仅为多义 lexeme 填有依据的英文粗义项键（如 sport_game、food、animal），其余填 null，不写中文。" : "")
      + "释义用中文。无依据的可选集合返回 []，不凑数。" + prompt;
    const userPrompt = JSON.stringify({ title, taxonomy, input });
    return cachedTask({ ...options, readonlyRoots }, "step1", workId, taskId, "1", versions,
      [systemPrompt, schema, userPrompt, sources, fingerprints], value => validateSemanticJson(schema, value, taskId), async () => {
        const outDir = cacheDir && join(cacheDir, "visuals");
        if (sources.length && !outDir && !renderImages) throw new Error("Step 1 needs cacheDir to render local visual evidence.");
        const images = !sources.length ? [] : await runMedia(async () => renderImages ? renderImages(sources, outDir)
          : (await Promise.all(sources.map(media => media.kind === "pdf"
            ? renderPdfContactSheets({ ...media, outDir: outDir!, readonlyRoots })
            : renderVideoStoryboard({ ...media, outDir: outDir!, readonlyRoots })))).flat());
        return runLimited(() => validatedTask(workId, taskId, quality, feedback => ask({
          schemaName: taskId, schema, systemPrompt, userPrompt: userPrompt + feedback, images,
        }), validate));
      });
  }
  return { task, pdf, path, quality, runLimited, genre: bundle.genre };
}
export type Pipeline = ReturnType<typeof pipeline>;
