import type { TaskLimiter } from "./task-scheduler.js";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Static, TObject, UnionToIntersect } from "@sinclair/typebox";
import type { GraphConcept, GraphWork } from "@education-software/contracts/graph-protocol";
import type { CleanSourceBundle } from "@education-software/contracts/pipeline-protocols";
import { DEFAULT_ENGLISH_TAXONOMIES as tables } from "@education-software/knowledge-graph";
import { canonicalConcept, canonicalSense, normalizePrototype } from "./canonical-key.js";
import { mediaFingerprint, renderPdfContactSheets, renderVideoStoryboard, type PdfRenderOptions, type VideoStoryboardOptions } from "./media-render.js";
import type { SemanticStageOptions } from "./semantic-cache.js";
import type { RawAnchor } from "./source-data.js";
import { QualityReportCollector } from "./step1-validator.js";
import type { Term } from "./step1-schema.js";
import { runBundledLlmStep } from "./pipeline/assembler.js";
import type { TeachingCapability } from "./pipeline/capabilities/pedagogy.js";
import { inspectMaterial } from "./pipeline/inspect.js";
import { planLlmSteps } from "./pipeline/planner.js";

type BundleRow<C extends TeachingCapability> = UnionToIntersect<C extends TeachingCapability ? Static<TObject<C["schemaFields"]>> : never>;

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
  const direct: TaskLimiter = fn => fn();
  const { runMedia = direct } = options;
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
  async function execute<C extends TeachingCapability>(atoms: C[], input: object,
    validate: (row: BundleRow<C>, final: boolean) => void, visuals: Step1VisualSource[] = []): Promise<BundleRow<C>> {
    const inspection = await inspectMaterial({ ...bundle.work, genre: bundle.genre,
      hasVideo: "videos" in input || "dialogue" in input, hasAssessments: "items" in input });
    const [capabilities] = planLlmSteps(inspection, atoms);
    const sources: Step1VisualSource[] = [];
    const fingerprints = [];
    for (const media of visuals) {
      const fingerprint = await mediaFingerprint(media.kind === "pdf" ? media.pdfPath : media.videoPath);
      if (fingerprint) {
        sources.push(media);
        fingerprints.push(fingerprint);
      }
    }
    const taxonomyVersions = { ...tables.versions, ...options.taxonomyVersions };
    const systemPrompt = "依据给定原文和图片做少儿英语教研。仅用给定标尺 ID，未收录的规则保留 displayText，taxonomyRuleId 填 null。"
      + "释义用中文。无依据的可选集合返回 []，不凑数。";
    const slices = await runBundledLlmStep({
      capabilities, quality, stage: { ...options, readonlyRoots }, stageName: "step1", scope: workId,
      baseSystemPrompt: systemPrompt, taxonomyVersions, cacheContext: [sources, fingerprints],
      inputFor: (missing, cached) => {
        const keys = new Set(missing.flatMap(c => c.taxonomies ?? []));
        const taxonomy = Object.fromEntries([...keys].map(key => [key, tables[key]]));
        const prerequisites = missing.flatMap(c => c.canCoGenerateWith ?? []);
        return { title, taxonomy, input: Object.assign({}, input, ...prerequisites.map(id => cached[id])) };
      },
      validate: (row, final) => validate(row as BundleRow<C>, final),
      renderImages: async () => {
        const outDir = cacheDir && join(cacheDir, "visuals");
        if (sources.length && !outDir && !renderImages) throw new Error("Step 1 needs cacheDir to render local visual evidence.");
        return !sources.length ? [] : runMedia(async () => renderImages ? renderImages(sources, outDir)
          : (await Promise.all(sources.map(media => media.kind === "pdf"
            ? renderPdfContactSheets({ ...media, outDir: outDir!, readonlyRoots })
            : renderVideoStoryboard({ ...media, outDir: outDir!, readonlyRoots })))).flat());
      },
    });
    return Object.assign({}, ...Object.values(slices));
  }
  return { bundle: execute, pdf, path, quality, genre: bundle.genre };
}
export type Pipeline = ReturnType<typeof pipeline>;
