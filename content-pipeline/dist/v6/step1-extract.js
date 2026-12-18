import { checkContract } from "../contract.js";
import { extractChapters, extractReader } from "./extract-readers.js";
import { extractTextbook } from "./extract-textbook.js";
import { extractVideo } from "./extract-video.js";
import { profileBuilder } from "./profile.js";
import { flyGuy } from "./step1-flyguy.js";
import { peppa } from "./step1-peppa.js";
import { pu1 } from "./step1-pu1.js";
import { raz } from "./step1-raz.js";
import { pipeline } from "./step1-pipeline.js";
function finish(bundle, profile, quality) {
    const { work } = profile;
    work.themeIds = work.themeIds.slice(0, bundle.genre === "structured_textbook" ? 3 : 2);
    if (!work.themeIds.length)
        work.themeIds.push("daily_routines");
    work.primaryThemeId = work.themeIds[0];
    work.secondaryThemeIds = work.themeIds.slice(1);
    checkContract("workProfile", profile, work.workId);
    quality?.collect(profile);
    return profile;
}
function dispatch(bundle, builder, tasks) {
    const source = bundle.metadata;
    switch (bundle.genre) {
        case "structured_textbook": return tasks ? pu1(builder, source, tasks) : extractTextbook(builder, source);
        case "authentic_video": return tasks ? peppa(builder, source, tasks) : extractVideo(builder, source);
        case "graded_reader": return tasks ? raz(builder, source, tasks) : extractReader(builder, source);
        case "chapter_book": return tasks ? flyGuy(builder, source, tasks) : extractChapters(builder, source);
    }
}
export function extractWorkProfile(bundle, quality) {
    const builder = profileBuilder(bundle);
    dispatch(bundle, builder);
    return finish(bundle, builder.profile, quality);
}
export async function extractLlmWorkProfile(bundle, options) {
    const builder = profileBuilder(bundle);
    const tasks = pipeline(bundle, options);
    await dispatch(bundle, builder, tasks);
    return finish(bundle, builder.profile, tasks.quality);
}
export async function extractWorkProfileAsync(bundle, options) {
    return options.semanticMode === "rule" ? extractWorkProfile(bundle, options.quality) : extractLlmWorkProfile(bundle, options);
}
