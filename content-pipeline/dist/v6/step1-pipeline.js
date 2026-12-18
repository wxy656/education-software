import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_ENGLISH_TAXONOMIES as tables } from "@education-software/knowledge-graph";
import { canonicalConcept, canonicalSense, normalizePrototype } from "./canonical-key.js";
import { mediaFingerprint, renderPdfContactSheets, renderVideoStoryboard } from "./media-render.js";
import { QualityReportCollector } from "./step1-validator.js";
import { runBundledLlmStep } from "./pipeline/assembler.js";
import { inspectMaterial } from "./pipeline/inspect.js";
import { planLlmSteps } from "./pipeline/planner.js";
export function node(row, quote) {
    const { subtype, displayText, meaningBrief } = row;
    return canonicalConcept(subtype, normalizePrototype(row.prototype), displayText, canonicalSense(subtype, row.sense ?? ""), row.taxonomyRuleId, meaningBrief, quote ? [quote] : undefined);
}
export function occurrence({ surfaceForm, contextBrief, collocationTarget }) {
    return { surfaceForm, contextBrief, collocationTarget: collocationTarget ?? undefined };
}
export function setStory(work, row) {
    work.themeIds = [row.primaryThemeId, ...row.secondaryThemeIds];
    work.characters = [...new Set(row.characters)];
    work.synopsis = row.synopsis;
    work.storyUniverse = row.storyUniverse ?? undefined;
    work.storyArcNote = row.storyArcNote ?? undefined;
}
export function pipeline(bundle, options) {
    const { mediaRoot, cacheDir, renderImages, quality = new QualityReportCollector() } = options;
    const readonlyRoots = [...(options.readonlyRoots ?? []), ...(mediaRoot ? [mediaRoot] : [])];
    const direct = fn => fn();
    const { runMedia = direct } = options;
    const { workId, title } = bundle.work;
    function path(ref) {
        if (!mediaRoot)
            return;
        const file = bundle.resourceAssets.find(a => a.assetId === ref.assetId)?.localRelPath ?? ref.localRelPath;
        if (!file)
            return;
        const absolute = resolve(mediaRoot, file);
        const inside = relative(mediaRoot, absolute);
        if (isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep))
            throw new Error("Invalid media path: " + file);
        return absolute;
    }
    function pdf(ref, pages, rotations) {
        const pdfPath = path(ref)?.replace(/\.docx$/i, ".pdf");
        return pdfPath && /\.pdf$/i.test(pdfPath) && pages.length
            ? [{ kind: "pdf", assetId: ref.assetId, pdfPath, pages, rotations, foldedSpreads: bundle.genre === "graded_reader" }] : [];
    }
    async function execute(atoms, input, validate, visuals = []) {
        const inspection = await inspectMaterial({ ...bundle.work, genre: bundle.genre,
            hasVideo: "videos" in input || "dialogue" in input, hasAssessments: "items" in input });
        const [capabilities] = planLlmSteps(inspection, atoms);
        const sources = [];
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
            validate: (row, final) => validate(row, final),
            renderImages: async () => {
                const outDir = cacheDir && join(cacheDir, "visuals");
                if (sources.length && !outDir && !renderImages)
                    throw new Error("Step 1 needs cacheDir to render local visual evidence.");
                return !sources.length ? [] : runMedia(async () => renderImages ? renderImages(sources, outDir)
                    : (await Promise.all(sources.map(media => media.kind === "pdf"
                        ? renderPdfContactSheets({ ...media, outDir: outDir, readonlyRoots })
                        : renderVideoStoryboard({ ...media, outDir: outDir, readonlyRoots })))).flat());
            },
        });
        return Object.assign({}, ...Object.values(slices));
    }
    return { bundle: execute, pdf, path, quality, genre: bundle.genre };
}
