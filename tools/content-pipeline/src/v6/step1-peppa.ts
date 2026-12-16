import { addEpisodeAtom, addGoldenClip, setSceneOptions } from "./extract-video.js";
import { quoteKey, type ProfileBuilder } from "./profile.js";
import { lockAnchor, type EpisodeSource } from "./source-data.js";
import { videoScenes, videoLanguage } from "./pipeline/capabilities/pedagogy.js";
import { node, occurrence, setStory, type Pipeline } from "./step1-pipeline.js";
import { checkClips, checkTerms, checkThemes, requireValid } from "./step1-validator.js";

export async function peppa(builder: ProfileBuilder, source: EpisodeSource, { bundle, path, genre }: Pipeline) {
  const episode = addEpisodeAtom(builder, source);
  const { work } = builder.profile;
  const durationMs = episode.durationMs!;
  const cues = source.cleanedCues.filter(c => !c.isIntro);
  const dialogue = cues.map(({ index, startMs, endMs, text }) => ({ cueIndex: index, startMs, endMs, text }));
  const videoPath = path(source.video);
  const result = await bundle([videoScenes, videoLanguage],
    { dialogue, wordsPerMinute: source.wordsPerMinute }, (row, finalAttempt) => {
      checkThemes(genre, row, finalAttempt);
      checkClips(cues, durationMs, row.goldenClips, finalAttempt);
      checkTerms(genre, row.concepts, false, finalAttempt);
      for (const use of row.concepts) {
        const cue = cues.find(c => c.index === use.cueIndex);
        requireValid(cue && quoteKey(cue.text).includes(quoteKey(use.surfaceForm)), "Invalid cueIndex or surfaceForm: " + use.cueIndex);
      }
    }, videoPath ? [{ kind: "video", assetId: source.video.assetId, videoPath, durationMs, cues }] : []);
  setStory(work, result);
  work.discourseProfile = { ...result.discourseProfile, punchline: result.discourseProfile.punchline ?? undefined };
  const clips = result.goldenClips.map((clip, i) => {
    const start = cues.findIndex(c => c.index === clip.startCueIndex);
    const end = cues.findIndex(c => c.index === clip.endCueIndex);
    const atom = addGoldenClip(builder, source, { startMs: cues[start].startMs, endMs: cues[end].endMs,
      quote: cues.slice(start, end + 1).map(c => c.text).join("\n"), focus: clip.listeningFocusNote },
    `cue ${clip.startCueIndex}–${clip.endCueIndex}`, i);
    atom.listeningSkillId = clip.listeningSkillId;
    atom.listeningFocusNote = clip.listeningFocusNote;
    atom.sceneSummary = clip.sceneSummary;
    return atom;
  });
  setSceneOptions(clips);
  for (const use of result.concepts) {
    const cue = cues.find(c => c.index === use.cueIndex)!;
    const context = clips.find(({ sourceAnchor: a }) => a.startMs! <= cue.startMs && a.endMs! >= cue.endMs) ?? episode;
    builder.learn(node(use, cue.text), context, lockAnchor(source.transcript, work.workId,
      { startMs: cue.startMs, endMs: cue.endMs, quote: cue.text, originalItemNo: "cue " + cue.index }),
    "clear_authentic_context", 0.9, occurrence(use));
  }
}
