import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { computeDigest, evaluateArtifact } from "../pipeline/artifacts.js";
import { checkContract } from "../contract.js";
import { extractChapters, extractReader } from "./extract-readers.js";
import { extractTextbook } from "./extract-textbook.js";
import { extractVideo } from "./extract-video.js";
import { profileBuilder, type ProfileBuilder } from "./profile.js";
import { flyGuy } from "./step1-flyguy.js";
import { peppa } from "./step1-peppa.js";
import { pu1 } from "./step1-pu1.js";
import { raz } from "./step1-raz.js";
import { diagnosticsOf, restoreDiagnostics, syncArtifact, pipeline, type Pipeline, type Step1Options } from "./step1-pipeline.js";
import { QualityReportCollector } from "./step1-validator.js";
import type { ChapterSource, EpisodeSource, ReaderSource, TextbookSource } from "./source-data.js";

export type { Step1Options, Step1VisualSource } from "./step1-pipeline.js";

function finish(bundle: CleanSourceBundle, profile: WorkProfile, quality?: QualityReportCollector, llm = false) {
  const { work } = profile;
  const meta = bundle.metadata?.pedagogyMeta as TextbookSource["pedagogyMeta"];
  if (meta) {
    if (!llm || meta.storyUniverse) work.storyUniverse = meta.storyUniverse;
    if (meta.recurringCharacters) work.characters = meta.recurringCharacters;
    if (bundle.genre !== "structured_textbook" && meta.themeHints?.length) work.themeIds = meta.themeHints;
    for (const { atomId, conflictFlag, conflictNote } of profile.atoms) {
      if (conflictFlag) quality?.reviewQueue.push({ workId: work.workId, atomId, conflictNote });
    }
  }
  work.themeIds = work.themeIds.slice(0, bundle.genre === "structured_textbook" ? 3 : 2);
  if (!work.themeIds.length) work.themeIds.push("daily_routines");
  work.primaryThemeId = work.themeIds[0];
  work.secondaryThemeIds = work.themeIds.slice(1);
  checkContract("workProfile", profile, work.workId);
  quality?.collect(profile);
  return profile;
}

function dispatch(bundle: CleanSourceBundle, builder: ProfileBuilder, tasks?: Pipeline) {
  const source = bundle.metadata as unknown;
  switch (bundle.genre) {
    case "structured_textbook": return tasks ? pu1(builder, source as TextbookSource, tasks) : extractTextbook(builder, source as TextbookSource);
    case "authentic_video": return tasks ? peppa(builder, source as EpisodeSource, tasks) : extractVideo(builder, source as EpisodeSource);
    case "graded_reader": return tasks ? raz(builder, source as ReaderSource, tasks) : extractReader(builder, source as ReaderSource);
    case "chapter_book": return tasks ? flyGuy(builder, source as ChapterSource, tasks) : extractChapters(builder, source as ChapterSource);
  }
}

export function extractWorkProfile(bundle: CleanSourceBundle, quality?: QualityReportCollector): WorkProfile {
  const builder = profileBuilder(bundle);
  dispatch(bundle, builder);
  return finish(bundle, builder.profile, quality);
}

export async function extractLlmWorkProfile(bundle: CleanSourceBundle, options: Step1Options): Promise<WorkProfile> {
  const builder = profileBuilder(bundle);
  const tasks = pipeline(bundle, options.artifactsDir ? { ...options, quality: new QualityReportCollector() } : options);
  const { quality } = tasks;
  let lockedDiagnostics;
  try {
    await dispatch(bundle, builder, tasks);
    const profile = finish(bundle, builder.profile, quality, true);
    if (!options.artifactsDir) return profile;
    const dependencies = tasks.digests;
    const inputDigest = computeDigest([bundle, dependencies]);
    const path = tasks.step1ArtifactPath("profiles");
    const { status, envelope } = evaluateArtifact<WorkProfile>(path, inputDigest, {
      force: options.force || options.forceArtifactTypes?.includes("profiles"), overrideLocked: options.overrideLocked,
    });
    const diagnostics = diagnosticsOf(quality);
    if (status === "locked") {
      syncArtifact(options.stateDb, path, envelope!);
      lockedDiagnostics = envelope!.diagnostics;
      return envelope!.data;
    }
    if (status === "ready" && computeDigest(envelope!.diagnostics) === computeDigest(diagnostics)) {
      syncArtifact(options.stateDb, path, envelope!);
    } else tasks.saveArtifact("profiles", "assemble_profile", inputDigest, dependencies, profile, diagnostics);
    return profile;
  } finally {
    if (options.artifactsDir && options.quality) restoreDiagnostics(options.quality, lockedDiagnostics ?? diagnosticsOf(quality));
  }
}

export async function extractWorkProfileAsync(bundle: CleanSourceBundle, options: Step1Options): Promise<WorkProfile> {
  return options.semanticMode === "rule" ? extractWorkProfile(bundle, options.quality) : extractLlmWorkProfile(bundle, options);
}
