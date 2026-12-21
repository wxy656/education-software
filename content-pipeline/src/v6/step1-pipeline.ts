import { artifactIdOf, computeDigest, evaluateArtifact, writeArtifact, type ArtifactDiagnostic, type ArtifactEnvelope } from "../pipeline/artifacts.js";
import type { PipelineStateDb } from "../pipeline/state-db.js";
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
import { runBundledLlmStep, splitBundleOutput } from "./pipeline/assembler.js";
import type { TeachingCapability } from "./pipeline/capabilities/pedagogy.js";
import { inspectMaterial } from "./pipeline/inspect.js";
import { planLlmSteps } from "./pipeline/planner.js";

export type BundleRow<C extends TeachingCapability> = UnionToIntersect<C extends TeachingCapability ? Static<TObject<C["schemaFields"]>> : never>;

export type Step1VisualSource =
  | ({ kind: "pdf"; assetId: string } & Omit<PdfRenderOptions, "outDir">)
  | ({ kind: "video"; assetId: string } & Omit<VideoStoryboardOptions, "outDir">);

export interface Step1Options extends SemanticStageOptions {
  artifactsDir?: string;
  force?: boolean;
  forceArtifactTypes?: readonly string[];
  overrideLocked?: boolean;
  stateDb?: PipelineStateDb;
  runMedia?: TaskLimiter;
  mediaRoot?: string;
  renderImages?: (sources: readonly Step1VisualSource[], outDir: string | undefined) => Promise<readonly string[]> | readonly string[];
  quality?: QualityReportCollector;
  taxonomyVersions?: Record<string, string>;
}

export function shortConcepts(concepts: GraphConcept[]) {
  const ids = new Map<string, string>();
  const targets = concepts.map(({ conceptId, displayText, meaningBrief }, i) => {
    const alias = "C" + (i + 1);
    ids.set(alias, conceptId);
    return { conceptId: alias, displayText, meaningBrief };
  });
  return { targets, resolve: (id: string) => ids.get(id) ?? id };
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

export function diagnosticsOf(quality: Pick<QualityReportCollector, "reviewQueue" | "unmappedTaxonomyQueue" | "stage2Retries">) {
  return (["reviewQueue", "unmappedTaxonomyQueue", "stage2Retries"] as const)
    .flatMap(queue => quality[queue].map(entry => ({ queue, entry })));
}

export function restoreDiagnostics(quality: QualityReportCollector, diagnostics: ArtifactDiagnostic[]) {
  for (const { queue, entry } of diagnostics) quality[queue].push(entry);
}

export function syncArtifact(db: PipelineStateDb | undefined, filePath: string, envelope: ArtifactEnvelope, partial = false) {
  const manualLocked = !!envelope.manualLock?.locked;
  db?.upsertArtifact({ ...envelope, filePath, manualLocked, status: manualLocked ? "locked" : partial ? "stale" : "ready",
    updatedAt: envelope.generatedAt });
}

export function fulfilled<T>(result: PromiseSettledResult<T>) {
  if (result.status === "rejected") throw result.reason;
  return result.value;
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
  const { artifactsDir, stateDb } = options;
  const taxonomyVersions = { ...tables.versions, ...options.taxonomyVersions };
  const digests: Record<string, string> = {};
  const step1ArtifactPath = (type: string, id = workId) => join(artifactsDir!, type, encodeURIComponent(id) + ".json");
  const fingerprints = new Map<string, Promise<unknown>>();
  function fingerprint(file: string) {
    if (!fingerprints.has(file)) fingerprints.set(file, mediaFingerprint(file));
    return fingerprints.get(file)!;
  }
  function itemDigest(type: string, input: unknown, capability: TeachingCapability) {
    return computeDigest([title, input, digests[type], capability.taxonomies?.map(key => taxonomyVersions[key])]);
  }
  function saveArtifact(artifactType: string, producerNode: string, inputDigest: string, dependencies: Record<string, string>,
    data: unknown, diagnostics: ArtifactDiagnostic[], partial = false) {
    const file = step1ArtifactPath(artifactType);
    const envelope = writeArtifact(file, {
      stage: "step1", artifactId: artifactIdOf("step1", artifactType, workId), artifactType, workId,
      seriesKey: bundle.work.seriesId.replace(/^series:/, ""), producerNode, producerVersion: "1",
      inputDigest, dependencies, diagnostics, data,
    }, readonlyRoots);
    syncArtifact(stateDb, file, envelope, partial);
    return envelope;
  }
  async function runArtifactNode<T extends object>(producerNode: string, outputs: Record<string, TeachingCapability>,
    input: unknown, fn: (nodeQuality: QualityReportCollector, previous: ArtifactEnvelope<T> | undefined,
      save: (data: T, completed: string[]) => void) => Promise<T>,
    upstream: string[] = [], visuals: Step1VisualSource[] = []): Promise<T> {
    if (!artifactsDir) return fn(quality, undefined, () => {});
    const nodeQuality = new QualityReportCollector();
    const types = Object.keys(outputs);
    const dependencies = Object.fromEntries(upstream.map(type => [type, digests[type]]));
    const media = await Promise.all(visuals.map(v => fingerprint(v.kind === "pdf" ? v.pdfPath : v.videoPath)));
    const capabilities = Object.values(outputs);
    const versions = capabilities.flatMap(cap => cap.taxonomies?.map(key => taxonomyVersions[key]) ?? []);
    const inputDigest = computeDigest([title, input, dependencies, visuals, media, versions]);
    const force = options.force || types.some(type => options.forceArtifactTypes?.includes(type));
    const existing = types.map(type => evaluateArtifact<T>(step1ArtifactPath(type), inputDigest,
      { force, overrideLocked: options.overrideLocked }));
    const hit = existing.every(value => value.status === "ready" || value.status === "locked");
    const previous = existing[0].reason === "input_changed" ? existing[0].envelope : undefined;
    const data = hit ? undefined : await fn(nodeQuality, previous, (partial, completed) => {
      saveArtifact(types[0], producerNode, computeDigest([inputDigest, completed.sort()]), dependencies, partial, diagnosticsOf(nodeQuality), true);
    });
    const slices = data && types.length > 1 ? splitBundleOutput(capabilities, data) : undefined;
    const diagnostics = diagnosticsOf(nodeQuality);
    const result = {} as T;
    for (const [i, type] of types.entries()) {
      const prior = existing[i];
      let envelope: ArtifactEnvelope;
      if (hit || prior.status === "locked") {
        envelope = prior.envelope!;
        syncArtifact(stateDb, step1ArtifactPath(type), envelope);
      } else {
        const entries = diagnostics.filter(({ entry }) => {
          const owner = capabilities.findIndex(cap => cap.id === entry.taskId);
          return i === Math.max(0, owner);
        });
        envelope = saveArtifact(type, producerNode, inputDigest, dependencies, slices ? slices[outputs[type].id] : data, entries);
      }
      digests[type] = envelope.contentDigest;
      Object.assign(result, envelope.data);
      restoreDiagnostics(quality, envelope.diagnostics);
    }
    return result;
  }
  async function execute<C extends TeachingCapability>(atoms: C[], input: object,
    validate: (row: BundleRow<C>, final: boolean, batch?: number) => void, visuals: Step1VisualSource[] = [], constraints?: string,
    requestInput = input, batches?: { inputs: object[]; arrayKey: string }, nodeQuality = quality): Promise<BundleRow<C>> {
    const inspection = await inspectMaterial({ ...bundle.work, genre: bundle.genre,
      hasVideo: "videos" in input || "dialogue" in input, hasAssessments: "items" in input });
    const [capabilities] = planLlmSteps(inspection, atoms);
    const sources: Step1VisualSource[] = [];
    const fingerprints = [];
    for (const media of visuals) {
      const stamp = await fingerprint(media.kind === "pdf" ? media.pdfPath : media.videoPath);
      if (stamp) {
        sources.push(media);
        fingerprints.push(stamp);
      }
    }
    const systemPrompt = "依据给定原文和图片做少儿英语教研。仅用给定标尺 ID，未收录的规则保留 displayText，taxonomyRuleId 填 null。"
      + "释义用中文。无依据的可选集合返回 []，不凑数。";
    const slices = await runBundledLlmStep({
      capabilities, quality: nodeQuality, force: Boolean(options.force || options.forceArtifactTypes?.length),
      stage: { ...options, readonlyRoots }, stageName: "step1", scope: workId,
      baseSystemPrompt: systemPrompt, taxonomyVersions, cacheContext: [sources, fingerprints], constraints, batches,
      inputFor: (missing, cached, forRequest) => {
        const keys = new Set(missing.flatMap(c => c.taxonomies ?? []));
        const taxonomy = Object.fromEntries([...keys].map(key => [key, tables[key]]));
        const prerequisites = missing.flatMap(c => c.canCoGenerateWith ?? []);
        return { title, taxonomy, input: Object.assign({}, forRequest ? requestInput : input, ...prerequisites.map(id => cached[id])) };
      },
      validate: (row, final, batch) => validate(row as BundleRow<C>, final, batch),
      renderImages: async () => {
        if (batches) return [];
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
  return { bundle: execute, runArtifactNode, saveArtifact, step1ArtifactPath, artifactsDir, digests, itemDigest, fingerprint, pdf, path, quality, genre: bundle.genre };
}
export type Pipeline = ReturnType<typeof pipeline>;
