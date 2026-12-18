import { interactionForm } from "./canonical-key.js";
export const wordsIn = (text) => text.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? [];
export const unique = (values) => [...new Set(values)];
export const quoteKey = (text) => text.toLowerCase()
    .replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ")
    .replace(/(\p{L}) '(\p{L})/gu, "$1'$2").replace(/\s+([.,!?;:])/g, "$1").trim();
export function detectNames(text, names) {
    return names.filter(name => new RegExp(`\\b${name}\\b`, "i").test(text));
}
export function normalizeOptions(options = []) {
    return options.map((option, i) => {
        if (typeof option !== "string")
            return { optionId: option.optionId ?? option.id ?? String(i + 1), text: option.text };
        const labeled = option.match(/^([A-Z]|\d+)[.)]\s+(.+)$/s);
        return { optionId: labeled?.[1] ?? String(i + 1), text: labeled?.[2] ?? option };
    });
}
export function profileBuilder(bundle) {
    const workId = bundle.work.workId;
    const profile = {
        work: { ...bundle.work, themeIds: [], skillDimensionIds: [], strategyIds: [] },
        resourceAssets: bundle.resourceAssets, textChunks: [], atoms: [], concepts: [], appearances: [], traps: [],
    };
    const concepts = new Map();
    const seen = new Set();
    const assets = new Map(bundle.resourceAssets.map(asset => [asset.assetId, asset]));
    return {
        profile,
        asset(id) {
            const asset = assets.get(id);
            if (!asset)
                throw new Error(`${workId}: missing asset ${id}`);
            return asset;
        },
        atom(suffix, atomType, form, sourceAnchor, fields) {
            const atom = {
                atomId: `${workId}:${suffix}`, workId, order: profile.atoms.length, atomType,
                interactionFormId: form && interactionForm(form) || undefined, sourceAnchor,
                origin: "native", trustStatus: sourceAnchor.trustStatus ?? assets.get(sourceAnchor.assetId)?.trustStatus ?? "ai_extracted",
                ...fields,
            };
            profile.atoms.push(atom);
            const chunk = (locator, text, pdfPage = sourceAnchor.pdfPage) => profile.textChunks.push({
                chunkId: `${atom.atomId}:${locator.replace(" ", ":")}`, atomId: atom.atomId, workId,
                seriesId: bundle.work.seriesId, locator, pdfPage, text,
            });
            if (atomType === "chapter_reading" || atomType === "reader_text" || atomType === "home_booklet") {
                const pages = atomType === "reader_text" ? bundle.metadata.uniqueStoryPages
                    : atomType === "home_booklet" ? bundle.metadata.homePages
                        : bundle.metadata.pageText.filter(page => page.pdfPage >= sourceAnchor.pdfPage && page.pdfPage <= sourceAnchor.endPdfPage);
                for (const { pdfPage, text } of pages ?? [])
                    if (text)
                        chunk(`page ${pdfPage}`, text, pdfPage);
            }
            else if (atom.origin === "native" || atom.preparedAdaptationDraft) {
                if (atom.prompt)
                    chunk("prompt", atom.prompt);
                if (atom.passage)
                    chunk("passage", atom.passage);
            }
            return atom;
        },
        learn(concept, atom, sourceAnchor, pedagogicalRole, clarity = 0.9, instance = {}) {
            const id = concept.conceptId;
            const existing = concepts.get(id);
            if (!existing) {
                concepts.set(id, concept);
                profile.concepts.push(concept);
            }
            else {
                existing.meaningBrief ??= concept.meaningBrief;
                if (concept.examples?.length)
                    existing.examples = unique([...(existing.examples ?? []), ...concept.examples]);
            }
            const evidenceOrigin = instance.evidenceOrigin ?? (pedagogicalRole === "systematic_teach"
                ? bundle.genre === "graded_reader" ? "official_syllabus" : "institution_guide" : "source_text");
            const key = JSON.stringify([id, atom.atomId, sourceAnchor, pedagogicalRole, evidenceOrigin, instance.surfaceForm ?? concept.displayText]);
            if (!seen.has(key)) {
                seen.add(key);
                profile.appearances.push({ conceptId: id, atomId: atom.atomId, sourceAnchor, pedagogicalRole, clarity,
                    surfaceForm: concept.displayText, ...instance, evidenceOrigin });
            }
            return id;
        },
    };
}
