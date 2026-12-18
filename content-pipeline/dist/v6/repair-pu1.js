import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { assembleKnowledgeGraphPackage, DEFAULT_ENGLISH_TAXONOMIES, exportKnowledgeGraphPackage, writeKnowledgeGraphSqlite } from "@education-software/knowledge-graph";
import { outputPath } from "../output-path.js";
import { curatePu1, extractTextbook, primaryTextbookAtom } from "./extract-textbook.js";
import { optionalJson, readJson, writeJson } from "./io.js";
import { profileBuilder, unique } from "./profile.js";
import { inventoryAssets } from "./step0-clean.js";
import { pipeline } from "./step1-pipeline.js";
import { mapPu1 } from "./step1-pu1.js";
import { buildSeriesGraph, conceptPairKey } from "./step2-series-graph.js";
import { createTaskScheduler, DEFAULT_PIPELINE_CONCURRENCY } from "./task-scheduler.js";
import { itemKeys, loadTextbookBundles } from "./textbook-source.js";
function supplement(profile, curated) {
    const known = new Set(profile.concepts.map(c => c.conceptId));
    profile.concepts.push(...curated.concepts.filter(c => !known.has(c.conceptId)));
    profile.appearances.push(...curated.appearances.filter(a => !known.has(a.conceptId)));
    const traps = new Set(profile.traps.map(t => t.trapId));
    profile.traps.push(...curated.traps.filter(t => !traps.has(t.trapId)));
    profile.resourceAssets = curated.resourceAssets;
}
function restoreDigitized(pkg, old, repairedWorkIds) {
    const idsByAtom = new Map();
    for (const { atomId, conceptId } of pkg.appearances) {
        if (!idsByAtom.has(atomId))
            idsByAtom.set(atomId, new Set());
        idsByAtom.get(atomId).add(conceptId);
    }
    const valid = new Set(pkg.concepts.map(c => c.conceptId));
    const aliases = new Map(pkg.conceptAliases.map(a => [a.aliasKey, a.canonicalKey]));
    const works = new Set(pkg.works.filter(w => w.seriesId === "series:pu1" && !repairedWorkIds.includes(w.workId)).map(w => w.workId));
    const videos = new Set(pkg.atoms.filter(a => works.has(a.workId)
        && (a.atomType === "lecture_segment" || a.atomType === "workbook_walkthrough")).map(a => a.atomId));
    for (const a of old.appearances) {
        if (!videos.has(a.atomId))
            continue;
        const conceptId = aliases.get(a.conceptId) ?? a.conceptId;
        if (!valid.has(conceptId) || idsByAtom.get(a.atomId)?.has(conceptId))
            continue;
        pkg.appearances.push({ ...a, conceptId });
        if (!idsByAtom.has(a.atomId))
            idsByAtom.set(a.atomId, new Set());
        idsByAtom.get(a.atomId).add(conceptId);
    }
    const refresh = (atomId, previous) => unique(idsByAtom.get(atomId)
        ?? previous.map(id => aliases.get(id) ?? id).filter(id => valid.has(id)));
    pkg.lessons = old.lessons;
    pkg.exerciseSets = old.exerciseSets;
    for (const lesson of pkg.lessons ?? []) {
        if (lesson.seriesId === "series:pu1")
            lesson.conceptIds = refresh(lesson.primaryAtomId, lesson.conceptIds);
    }
    for (const set of pkg.exerciseSets ?? []) {
        if (set.seriesId !== "series:pu1")
            continue;
        const items = set.sections.flatMap(section => section.items);
        for (const item of items)
            item.conceptIds = refresh(item.atomId, item.conceptIds);
        set.conceptIds = unique(items.flatMap(item => item.conceptIds));
    }
}
export async function repairPu1({ runtimeDir, preparedDir, mediaRoot, workIds = ["pu1_u2", "pu1_u3"], llmConfig, concurrency }) {
    const root = outputPath(runtimeDir, [preparedDir, mediaRoot]);
    const cacheDir = join(root, "llm-cache");
    const step1 = join(root, "step1/work-profiles.json");
    const prep = join(root, "prep-media/work-profiles.json");
    const profiles = readJson(step1);
    const prepared = optionalJson(prep) ?? profiles;
    const media = new Map(prepared.flatMap(p => p.atoms.map(a => [a.atomId, a])));
    const bundles = loadTextbookBundles(preparedDir, inventoryAssets(preparedDir), () => true, true);
    const byWork = new Map(bundles.map(b => [b.work.workId, b]));
    for (const id of workIds) {
        if (!byWork.has(id) || !profiles.some(p => p.work.workId === id))
            throw new Error("Unknown PU1 work " + id);
        const path = join(cacheDir, "step1", id);
        if (existsSync(path))
            for (const file of readdirSync(path)) {
                if (/^pu1_(t1_requirements|t2_normalize|t2b_video_map)/.test(file))
                    unlinkSync(join(path, file));
            }
    }
    const scheduler = createTaskScheduler(concurrency ?? DEFAULT_PIPELINE_CONCURRENCY);
    const pu1 = profiles.filter(p => p.work.seriesId === "series:pu1");
    for (const profile of pu1) {
        const { workId } = profile.work;
        const bundle = byWork.get(workId);
        const source = bundle.metadata;
        const assets = new Map(bundle.resourceAssets.map(a => [a.assetId, a]));
        for (const asset of profile.resourceAssets)
            assets.set(asset.assetId, asset);
        bundle.resourceAssets = [...assets.values()];
        const atomIds = new Set(profile.atoms.map(a => a.atomId));
        for (const item of source.items) {
            const ref = itemKeys(item.itemRef, item.sourceAnchor.assetId).find(key => atomIds.has(workId + ":" + key));
            if (ref && ref !== item.itemRef) {
                if (source.conflicts[item.itemRef])
                    source.conflicts[ref] = source.conflicts[item.itemRef];
                item.itemRef = ref;
            }
        }
        const builder = profileBuilder(bundle);
        builder.profile.work.primaryThemeId = profile.work.primaryThemeId;
        extractTextbook(builder, source, true);
        const next = builder.profile;
        for (const atom of next.atoms) {
            if (atomIds.has(atom.atomId) || !["textbook_pages", "home_booklet", "feedback", "worksheet", "unit_assessment", "source_reference"].includes(atom.atomType))
                continue;
            profile.atoms.push(atom);
            atomIds.add(atom.atomId);
        }
        next.atoms = profile.atoms;
        next.textChunks = next.textChunks.filter(c => atomIds.has(c.atomId));
        const primary = primaryTextbookAtom(profile.atoms);
        for (const appearance of next.appearances) {
            if (atomIds.has(appearance.atomId))
                continue;
            appearance.atomId = primary.atomId;
            appearance.sourceAnchor = primary.sourceAnchor;
        }
        if (workIds.includes(workId)) {
            source.items = source.items.filter(item => atomIds.has(workId + ":" + item.itemRef));
            next.work = profile.work;
            const chunkIds = new Set(next.textChunks.map(c => c.chunkId));
            for (const chunk of profile.textChunks ?? []) {
                if (!atomIds.has(chunk.atomId) || chunkIds.has(chunk.chunkId))
                    continue;
                next.textChunks.push(chunk);
                chunkIds.add(chunk.chunkId);
            }
            if (llmConfig)
                await mapPu1(builder, source, pipeline(bundle, { semanticMode: "llm", llmConfig, cacheDir, mediaRoot,
                    runLimited: scheduler.llmLimit, runMedia: scheduler.mediaLimit }));
            Object.assign(profile, next);
        }
        else {
            curatePu1(profile, source);
            supplement(profile, next);
        }
        for (const atom of profile.atoms) {
            const old = media.get(atom.atomId);
            if (old?.preparedMediaSlices)
                atom.preparedMediaSlices = old.preparedMediaSlices;
            if (old?.preparedAdaptationDraft)
                atom.preparedAdaptationDraft = old.preparedAdaptationDraft;
            if (old?.mediaStatus)
                atom.mediaStatus = old.mediaStatus;
        }
    }
    const dir = join(root, "step2/series-graphs");
    const path = join(dir, "pu1.json");
    const prior = readJson(path);
    const rebuilt = buildSeriesGraph(prior.series, pu1, DEFAULT_ENGLISH_TAXONOMIES, {
        refineSeriesGraph(graph) {
            const ids = new Set(graph.concepts.map(c => c.conceptId));
            const edges = new Map(graph.edges.map(e => [conceptPairKey(e), e]));
            for (const e of prior.edges)
                if (ids.has(e.fromId) && ids.has(e.toId))
                    edges.set(conceptPairKey(e), e);
            graph.edges = [...edges.values()];
            return graph;
        },
    });
    const db = join(root, "knowledge-graph.sqlite");
    const old = exportKnowledgeGraphPackage(db);
    const shelfBridge = readJson(join(root, "step3/shelf-bridge.json"));
    const seriesGraphs = shelfBridge.seriesIds.map(id => id === "series:pu1" ? rebuilt
        : readJson(join(dir, id.slice("series:".length) + ".json")));
    const reader = seriesGraphs.find(g => g.series.seriesId === "series:raz_f");
    if (reader) {
        const existing = new Set(reader.atoms.map(a => a.atomId));
        const works = new Set(reader.works.map(w => w.workId));
        const quizzes = old.atoms.filter(a => works.has(a.workId) && a.atomType === "reader_quiz_item" && !existing.has(a.atomId));
        const ids = new Set(quizzes.map(a => a.atomId));
        reader.atoms.push(...quizzes);
        reader.appearances.push(...old.appearances.filter(a => ids.has(a.atomId)));
    }
    const pkg = assembleKnowledgeGraphPackage({ seriesGraphs, shelfBridge, taxonomies: DEFAULT_ENGLISH_TAXONOMIES });
    restoreDigitized(pkg, old, workIds);
    const meta = join(root, "build-meta.json");
    const summary = { ...optionalJson(meta), builtAt: pkg.generatedAt, seriesIds: shelfBridge.seriesIds,
        workCount: pkg.works.length, atomCount: pkg.atoms.length, conceptCount: pkg.concepts.length };
    writeKnowledgeGraphSqlite(db, pkg);
    writeJson(step1, profiles);
    writeJson(prep, profiles);
    writeJson(path, rebuilt);
    writeJson(meta, summary);
    return summary;
}
