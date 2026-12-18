import { isTeacherMetaConcept } from "@education-software/knowledge-graph";
import { extractReader, planVocabulary, storyAnchor } from "./extract-readers.js";
import { quoteKey } from "./profile.js";
import { lockAnchor } from "./source-data.js";
import { readerTargets, readerStory, readerContext, readerAttribution } from "./pipeline/capabilities/pedagogy.js";
import { node, occurrence, setStory } from "./step1-pipeline.js";
import { checkIds, checkPage, checkTerms, checkThemes, requireValid } from "./step1-validator.js";
function stringValues(value) {
    if (typeof value === "string")
        return [value];
    return value && typeof value === "object" ? Object.values(value).flatMap(stringValues) : [];
}
export async function raz(builder, source, { bundle, quality, pdf, genre }) {
    extractReader(builder, source, false);
    const { work, atoms, concepts } = builder.profile;
    const [reading, ...items] = atoms;
    const { lessonPlan, uniqueStoryPages: pageText = [], book } = source;
    const planInput = { ...lessonPlan, readingStrategy: lessonPlan.readingStrategy?.split(/\s+Explain that\b/)[0] };
    const vocabulary = planVocabulary(lessonPlan.vocabulary);
    const plan = await bundle([readerTargets], planInput, row => {
        checkIds("strategies", row.strategyIds);
        checkTerms(genre, row.targets, true);
        for (const [words, subtype] of vocabulary)
            for (const word of words) {
                const phrase = subtype === "lexeme" && /\s/.test(word);
                requireValid(row.targets.some(t => quoteKey(t.sourceText) === quoteKey(word) &&
                    (phrase ? ["lexeme", "chunk", "pragmatics"].includes(t.subtype) : t.subtype === subtype)), "Missing official " + subtype + ": " + word);
            }
        const original = quoteKey(stringValues(planInput).join(" "));
        for (const target of row.targets)
            requireValid(original.includes(quoteKey(target.sourceText)), "Unknown plan quotation: " + target.sourceText);
    });
    for (const displayText of plan.unmappedStrategies)
        quality.unmappedTaxonomyQueue.push({
            workId: work.workId, subtype: "strategy", displayText,
        });
    reading.strategyIds = work.strategyIds = [...new Set(plan.strategyIds)];
    const vocabWords = new Set(vocabulary.flatMap(([words]) => words.map(quoteKey)));
    for (const target of plan.targets) {
        const heading = vocabWords.has(quoteKey(target.sourceText)) || ["lexeme", "sight_word"].includes(target.subtype)
            ? "Vocabulary" : "Build Skills";
        const concept = node(target);
        if (isTeacherMetaConcept(concept))
            continue;
        builder.learn(concept, reading, storyAnchor(source, work.workId, target.sourceText, target.sourceText, heading), "systematic_teach", 1, { surfaceForm: target.sourceText, evidenceOrigin: "official_syllabus" });
    }
    const byId = new Map(concepts.map(c => [c.conceptId, c]));
    const result = await bundle([readerStory, readerContext, readerAttribution], {
        pageText, targets: concepts, ...(items.length && { items, worksheet: source.worksheet, quizFlags: source.quizFlags }),
    }, (row, finalAttempt) => {
        checkThemes(genre, row, finalAttempt);
        checkTerms(genre, row.chunks, false, finalAttempt);
        for (const use of [...row.instances, ...row.chunks])
            checkPage(pageText, use);
        for (const use of row.instances)
            requireValid(byId.has(use.conceptId), "Unknown target " + use.conceptId);
        for (const link of row.attributions ?? []) {
            checkIds("strategies", link.strategyIds);
            requireValid(items.some(a => a.atomId === link.atomId), "Unknown item " + link.atomId);
            for (const id of link.conceptIds)
                requireValid(byId.has(id), "Unknown target " + id);
        }
        for (const item of items)
            requireValid(row.attributions.some(a => a.atomId === item.atomId), "Missing " + item.atomId);
    }, pdf(book, pageText.map(p => p.pdfPage), Object.fromEntries(pageText.map(p => [p.pdfPage, p.rotationDegrees]))));
    setStory(work, result);
    const d = result.discourseProfile;
    work.discourseProfile = d.kind === "story" ? { ...d, problem: d.problem ?? undefined, resolution: d.resolution ?? undefined } : d;
    for (const use of [...result.instances, ...result.chunks]) {
        const concept = "conceptId" in use ? byId.get(use.conceptId) : node(use, use.quote);
        if (isTeacherMetaConcept(concept))
            continue;
        builder.learn(concept, reading, lockAnchor(book, work.workId, { pdfPage: use.pdfPage, quote: use.quote }), "clear_authentic_context", 0.9, occurrence(use));
    }
    for (const link of result.attributions ?? []) {
        const item = items.find(a => a.atomId === link.atomId);
        item.strategyIds = [...new Set(link.strategyIds)];
        for (const id of link.conceptIds)
            builder.learn(byId.get(id), item, item.sourceAnchor, item.atomType === "worksheet" ? "deliberate_practice" : "unit_assessment", 0.9, { evidenceOrigin: "llm_inferred" });
    }
}
