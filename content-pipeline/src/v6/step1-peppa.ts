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
      const invalid = row.concepts.filter(use => {
        const cue = cues.find(c => c.index === use.cueIndex);
        return !cue || !quoteKey(use.surfaceForm) || !quoteKey(cue.text).includes(quoteKey(use.surfaceForm));
      });
      if (!invalid.length) return;
      const evidence = invalid.map(({ cueIndex, surfaceForm }) => ({
        cueIndex, surfaceForm, actualText: cues.find(c => c.index === cueIndex)?.text,
      }));
      requireValid(finalAttempt && invalid.length < row.concepts.length, "Invalid cueIndex or surfaceForm: " + JSON.stringify(evidence)
        + "。逐项核对 dialogue 的 cueIndex 和原文，改用该句中连续出现的原文，无法核实的概念请移除。");
      console.warn(work.workId, "排除无法核对字幕原文的概念", evidence);
      for (const use of invalid) row.concepts.splice(row.concepts.indexOf(use), 1);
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
