import { curatePu1, extractTextbook, primaryTextbookAtom } from "./extract-textbook.js";
import { unique } from "./profile.js";
import { textbookGuideIds } from "./source-data.js";
import { courseSyllabus, courseConcepts, courseVideos, courseItems } from "./pipeline/capabilities/pedagogy.js";
import { node, setStory } from "./step1-pipeline.js";
import { checkIds, checkPu1Coverage, checkTerms, checkThemes, requireValid } from "./step1-validator.js";
function groupBy(rows, key) {
    const groups = new Map();
    for (const row of rows) {
        const id = key(row);
        if (!groups.has(id))
            groups.set(id, []);
        groups.get(id).push(row);
    }
    return groups.values();
}
export async function pu1(builder, source, tasks) {
    const { bundle, genre, pdf } = tasks;
    extractTextbook(builder, source, false);
    const { work, atoms } = builder.profile;
    const guides = source.documents.filter(d => d.kind === "guide" || d.kind === "feedback");
    const sources = new Map(atoms.filter(a => ["feedback", "home_booklet"].includes(a.atomType)
        || a.atomId === work.workId + ":student_book").map(a => [a.sourceAnchor.assetId, a]));
    const primary = primaryTextbookAtom(atoms);
    const guideIds = textbookGuideIds(source);
    if (primary)
        for (const id of guideIds)
            sources.set(id, primary);
    const sb = source.books.find(book => book.role === "student_book")?.sourceAnchor;
    const pages = sb?.pdfPage ? Array.from({ length: (sb.endPdfPage ?? sb.pdfPage) - sb.pdfPage + 1 }, (_, i) => sb.pdfPage + i) : [];
    const plan = await bundle([courseSyllabus, courseConcepts], { guides, books: source.books.filter(b => sources.has(b.sourceAnchor.assetId)), homePages: source.homePages }, (row, finalAttempt) => {
        checkPu1Coverage(guides, row);
        for (const target of row.targets)
            requireValid(sources.has(target.assetId), "Unknown syllabus asset " + target.assetId);
        checkThemes(genre, row, finalAttempt);
        checkTerms(genre, row.concepts, true);
        for (const c of row.concepts)
            requireValid(row.targets[c.targetIndex], "Invalid targetIndex " + c.targetIndex);
    }, sb ? pdf(sb, pages) : []);
    setStory(work, plan);
    work.discourseProfile = plan.discourseProfile;
    work.storyArcNote ??= plan.storyline ?? undefined;
    for (const c of plan.concepts) {
        const target = plan.targets[c.targetIndex];
        const atom = sources.get(target.assetId);
        builder.learn({ ...node(c), examples: target.examples }, atom, atom.sourceAnchor, "systematic_teach", 1, { evidenceOrigin: guideIds.has(target.assetId) || atom.atomType === "feedback" ? "institution_guide" : "official_syllabus" });
    }
    curatePu1(builder.profile, source);
    await mapPu1(builder, source, tasks);
}
export async function mapPu1(builder, source, { bundle, pdf }) {
    const { work, atoms, concepts, traps } = builder.profile;
    const byId = new Map(concepts.map(c => [c.conceptId, c]));
    const byAtom = new Map(atoms.map(a => [a.atomId, a]));
    const videos = atoms.filter(a => a.atomType === "lecture_segment" || a.atomType === "workbook_walkthrough");
    const videoMap = videos.length && concepts.length ? await bundle([courseVideos], {
        videos: videos.map(({ atomId, atomType, title, sourceAnchor: { printedPage }, durationMs }) => ({ atomId, atomType, title, printedPage, durationMs })),
        concepts: concepts.map(({ conceptId, subtype, displayText, meaningBrief }) => ({ conceptId, subtype, displayText, meaningBrief })),
    }, row => {
        for (const { atomId, conceptIds } of row.bindings) {
            requireValid(videos.some(a => a.atomId === atomId), "Unknown video atomId " + atomId);
            for (const id of conceptIds)
                requireValid(byId.has(id), "Unknown conceptId " + id);
        }
    }) : undefined;
    const groups = groupBy(source.items, item => item.itemRef.split(":").slice(0, 2).join(":"));
    const batches = [];
    for (const group of groups)
        for (let i = 0; i < group.length; i += courseItems.batchSize) {
            const items = group.slice(i, i + courseItems.batchSize).map(({ linkedUnitKeys, linkedTrapIds, ...item }) => item);
            const refs = new Map(items.map(item => [item.itemRef, item]));
            const visual = items.filter(item => item.hasVisualRequired).map(item => {
                const ref = item.originalVisualSource ?? item.stimulusAsset ?? item.sourceAnchor;
                return { ...ref, pdfPage: ref.pdfPage ?? (ref.assetId === item.sourceAnchor.assetId ? item.sourceAnchor.pdfPage : undefined) };
            });
            const images = [...groupBy(visual, a => a.assetId)].flatMap(rows => pdf(rows[0], unique(rows.map(a => a.pdfPage ?? 1))));
            batches.push({ items, refs, images });
        }
    const results = await Promise.all(batches.map(({ items, refs, images }) => bundle([courseItems], { items, concepts }, row => {
        for (const link of row.links) {
            requireValid(refs.has(link.itemRef), "Unknown itemRef " + link.itemRef);
            checkIds("skillDimensions", link.skillDimensionIds);
        }
        for (const item of items)
            requireValid(row.links.some(l => l.itemRef === item.itemRef), "Missing " + item.itemRef);
        for (const trap of row.traps) {
            requireValid(trap.itemRefs.length && trap.itemRefs.every(ref => refs.has(ref)), "Unknown or empty trap itemRefs: " + trap.itemRefs);
            requireValid(trap.conceptIds.length > 0, "Trap must reference at least one supplied conceptId (omit trap if no concept matches): " + trap.description);
        }
        for (const link of [...row.links, ...row.traps])
            for (const id of link.conceptIds) {
                requireValid(byId.has(id), "Unknown conceptId " + id);
            }
    }, images)));
    if (videoMap)
        for (const { atomId, conceptIds } of videoMap.bindings) {
            const atom = byAtom.get(atomId);
            for (const id of conceptIds)
                builder.learn(byId.get(id), atom, atom.sourceAnchor, "systematic_teach", 0.9, { evidenceOrigin: "llm_inferred" });
        }
    for (const [index, result] of results.entries()) {
        const { refs } = batches[index];
        const itemAtom = (ref) => byAtom.get(work.workId + ":" + ref);
        for (const link of result.links) {
            const atom = itemAtom(link.itemRef);
            atom.skillDimensionIds = unique(link.skillDimensionIds);
            for (const id of link.conceptIds)
                builder.learn(byId.get(id), atom, atom.sourceAnchor, refs.get(link.itemRef).assessment ? "unit_assessment" : "deliberate_practice", 0.9, { evidenceOrigin: "llm_inferred", contextBrief: link.evidence, targetSkills: atom.skillDimensionIds });
        }
        for (const trap of result.traps)
            traps.push({
                trapId: work.workId + ":trap:" + (traps.length + 1), conceptIds: unique(trap.conceptIds), description: trap.description,
                exampleWrong: trap.exampleWrong ?? undefined, exampleRight: trap.exampleRight ?? undefined,
                remediationGuidance: trap.remediationGuidance ?? undefined, evidenceAnchors: unique(trap.itemRefs).map(ref => itemAtom(ref).sourceAnchor),
            });
    }
}
