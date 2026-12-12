import type { CleanSourceBundle, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { checkContract } from "../contract.js";
import { extractChapters, extractReader } from "./extract-readers.js";
import { extractTextbook } from "./extract-textbook.js";
import { extractVideo } from "./extract-video.js";
import { profileBuilder } from "./profile.js";
import { extractLlmWorkProfile, type Step1Options } from "./step1-llm.js";
import type { ChapterSource, EpisodeSource, ReaderSource, TextbookSource } from "./source-data.js";

export function extractWorkProfile(bundle: CleanSourceBundle): WorkProfile {
  const builder = profileBuilder(bundle);
  switch (bundle.genre) {
    case "structured_textbook": extractTextbook(builder, bundle.metadata as unknown as TextbookSource); break;
    case "authentic_video": extractVideo(builder, bundle.metadata as unknown as EpisodeSource); break;
    case "graded_reader": extractReader(builder, bundle.metadata as unknown as ReaderSource); break;
    case "chapter_book": extractChapters(builder, bundle.metadata as unknown as ChapterSource); break;
  }
  checkContract("workProfile", builder.profile, bundle.work.workId);
  return builder.profile;
}

export async function extractWorkProfileAsync(bundle: CleanSourceBundle, options: Step1Options): Promise<WorkProfile> {
  return options.semanticMode === "rule" ? extractWorkProfile(bundle) : extractLlmWorkProfile(bundle, options);
}
