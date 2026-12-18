import type { LearningAtom } from "@education-software/contracts/graph-protocol";
import { baseLexeme, concept, normalizePrototype, taxonomyIds, themesFor } from "./canonical-key.js";
import { detectNames, type ProfileBuilder, quoteKey, wordsIn } from "./profile.js";
import { lockAnchor, type Cue, type EpisodeSource } from "./source-data.js";

const characters = ["Peppa", "George", "Mummy Pig", "Daddy Pig", "Granny Pig", "Grandpa Pig", "Suzy Sheep", "Rebecca Rabbit",
  "Miss Rabbit", "Danny Dog", "Pedro Pony", "Candy Cat", "Zoe Zebra", "Emily Elephant", "Freddy Fox", "Madame Gazelle",
  "Granddad Dog", "Mr Bull", "Mr Potato", "Ginger", "Richard Rabbit", "Edmond Elephant", "Chloe", "Polly Parrot"];
const actionChunks = [
  /\b(?:watch(?:ing)? (?:TV|television)|rid(?:e|ing) a (?:bike|bicycle)|play(?:ing)? (?:soccer|football))\b/gi,
  /\b(?:jump(?:ing)? (?:up and down|in (?:the )?muddy puddles)|look(?:ing)? for|look after|look at (?:this|that)|go(?:ing)? to bed)\b/gi,
  /\b(?:put on|put away|pick(?:ing)? up|turn(?:ing)? (?:on|off)|tak(?:e|ing) (?:off|turns)|come (?:on|here|back|along)|get (?:up|dressed))\b/gi,
  /\b(?:wait a minute|just a moment|here we go|here you are|there you are|well done|of course|good idea|don't worry|that's right|thank you(?: very much)?|excuse me)\b/gi,
  /\b(?:hav(?:e|ing) a (?:go|look|rest)|hav(?:e|ing) fun|ready to go|time for bed|time to go|make friends|make a mess|tell a story|take a deep breath|go for a walk)\b/gi,
  /\b(?:can i have|would you like|do you (?:want|like)|what are you doing|are you all right|how about that|let me see|let's go)\b/gi,
  /\b(?:up and down|over and over|all the way|at the moment|in front of|on the way|in a minute|for a while|a little bit|as long as|at the same time|all by yourself)\b/gi,
];
const stopWords = new Set(`about above across after again all also always am an and any are around as at away back be because been before being
below both but by can cannot could did do does done down during each either else enough even ever every far few first for from further get go
going good got had has have having he her here hers him himself his how i if in into is it its itself just last let like little lot many may me
might more most much must my myself neither never next no nor not now of off often okay on once one only or other our ours ourselves out over
own quite really right same say said says see she should so some still such take tell than that the their theirs them themselves then there these
they thing things this those through time to together too under until up upon us very want was way we well went were what when where which
while who whom why will with without won't would yes yet you your yours yourself two three four five six seven eight nine ten today hello goodbye
thank sorry please mr mrs miss mummy daddy granny grandpa narrator oink snort`.split(/\s+/));
const firstNames = new Set(characters.map(name => wordsIn(name).find(word => !/^(mr|miss|madame)$/i.test(word))!.toLowerCase()));

type Window = { startMs: number; endMs: number; quote: string; focus?: string };
type Span = Pick<Window, "startMs" | "endMs">;
const overlap = (a: Span, b: Span) => a.startMs < b.endMs && b.startMs < a.endMs;
const terminal = /[.!?][”"'’)]*$/;
const honorific = /\b(?:Mr|Mrs|Ms|Dr|St)\.$/i;
const complete = (text: string) => terminal.test(text.trim()) && !honorific.test(text.trim());
const badEnd = /(?:[,;:–—-]|\b(?:and|or|the|a|to|with|but|because|of))$/i;

function goldenWindows(cues: readonly Cue[], duration: number, curated: EpisodeSource["goldenAudioClips"] = []): Window[] {
  const candidates: Array<Window & { score: number }> = [];
  for (let first = 0; first < cues.length; first++) {
    const start = cues[first];
    if (start.startMs < 0 || /^\s*[[♪(]/.test(start.text)) continue;
    if (first > 0 && !complete(cues[first - 1].text)
      && (honorific.test(cues[first - 1].text.trim()) || start.startMs - cues[first - 1].endMs <= 450
        || !/^[A-Z“"‘']/.test(start.text.trim()))) continue;
    for (let last = first; last < cues.length; last++) {
      const end = cues[last];
      const length = end.endMs - start.startMs;
      if (length > 8000 || end.endMs > duration || last > first && end.startMs - cues[last - 1].endMs > 1000) break;
      if (length < 3000 || badEnd.test(end.text.trim()) || honorific.test(end.text.trim())) continue;
      const quote = cues.slice(first, last + 1).map(cue => cue.text).join("\n");
      const count = wordsIn(quote).length;
      const endsUtterance = complete(end.text) || !cues[last + 1]
        || cues[last + 1].startMs - end.endMs > 450 && /^[A-Z“"‘']/.test(cues[last + 1].text.trim());
      if (count < 5 || !endsUtterance || length / 1000 / count > 1.3) continue;
      const rich = actionChunks.reduce((score, rule) => score + [...quote.matchAll(rule)].length, 0);
      candidates.push({
        startMs: start.startMs, endMs: end.endMs, quote,
        score: Math.min(count, 18) + 4 * rich + (quote.includes("?") ? 4 : 0) + (complete(end.text) ? 3 : 0)
          - (last - first) - Math.abs(length - 5200) / 1000,
      });
    }
  }
  const chosen: Window[] = [];
  const priority = curated.filter(({ startMs, endMs, verbatimQuote }) =>
    startMs >= 0 && endMs <= duration && endMs - startMs >= 3000 && endMs - startMs <= 8000 && verbatimQuote.trim())
    .map(({ startMs, endMs, verbatimQuote, listeningComprehensionFocusZh }) =>
      ({ startMs, endMs, quote: verbatimQuote, focus: listeningComprehensionFocusZh }));
  for (const candidate of [...priority, ...candidates.sort((a, b) => b.score - a.score || a.startMs - b.startMs)]) {
    if (chosen.length === 5) break;
    if (!chosen.some(window => overlap(window, candidate) || normalizePrototype(window.quote) === normalizePrototype(candidate.quote))) chosen.push(candidate);
  }
  if (chosen.length < 3) throw new Error(`Only ${chosen.length} complete 3–8 second utterances were found`);
  return chosen.sort((a, b) => a.startMs - b.startMs);
}

function chunkPrototype(surface: string): string {
  return surface.replace(/^watching /i, "watch ").replace(/^riding /i, "ride ").replace(/^playing /i, "play ")
    .replace(/^jumping /i, "jump ").replace(/^looking /i, "look ").replace(/^going /i, "go ");
}

function episodeSynopsis(source: EpisodeSource): string | undefined {
  if (source.synopsis) return source.synopsis;
  const body = source.cleanedCues.filter(cue => !cue.isIntro);
  const action = body.find(cue => /^(?:peppa|george|mummy pig|daddy pig|granny pig|grandpa pig|today|it is)\b/i.test(cue.text)
    && wordsIn(cue.text).length >= 5 && terminal.test(cue.text.trim()));
  return action?.text ?? body.find(cue => wordsIn(cue.text).length >= 6 && terminal.test(cue.text.trim()))?.text;
}

export function addEpisodeAtom(builder: ProfileBuilder, source: EpisodeSource): LearningAtom {
  const { profile: { work }, atom, asset } = builder;
  const duration = asset(source.video.assetId).durationMs;
  if (!duration) throw new Error(`Missing video duration: ${work.workId}`);
  work.durationMs = duration;
  work.wordCount = source.wordCount ?? wordsIn(source.fullText ?? source.cleanedCues.map(cue => cue.text).join("\n")).length;
  work.mediaStatus = "ready";
  work.skillDimensionIds = taxonomyIds("skillDimensions", ["listening_comprehension", "oral_expression"]);
  const episode = atom("episode_full", "episode_full", "video_lesson_watch", lockAnchor(source.video, work.workId,
    { startMs: 0, endMs: duration }), { title: work.title, wordCount: work.wordCount, durationMs: duration, mediaStatus: "ready" });
  builder.profile.textChunks = source.cleanedCues.map(({ index, startMs, endMs, text, isIntro }) => ({
    chunkId: `${episode.atomId}:cue:${index}`, atomId: episode.atomId, workId: work.workId, seriesId: work.seriesId,
    locator: `cue ${index}`, startMs, endMs, text, isIntro: Boolean(isIntro),
  }));
  return episode;
}

export function addGoldenClip(
  builder: ProfileBuilder, source: EpisodeSource, window: Window, locator: string, index: number,
): LearningAtom {
  const { work } = builder.profile;
  const clipId = `${work.workId}_golden_${index + 1}`;
  const folder = `prepared-media/peppa/${work.seriesId.replace(/^series:/, "")}/${clipId}`;
  const sliceAnchor = lockAnchor(source.video, work.workId,
    { startMs: window.startMs, endMs: window.endMs, originalItemNo: locator });
  return builder.atom(clipId, "golden_audio_clip", "audio_scene_choice", { ...sliceAnchor, quote: window.quote }, {
    audioFeatureStatus: "text_inferred", listeningSkillId: "audio_visual_mapping",
    listeningFocusNote: window.focus ?? "Match the utterance to the scene.", sceneSummary: window.quote,
    title: window.focus || `Original audio ${index + 1}`, prompt: "Listen to the clip and choose the matching scene.",
    skillDimensionIds: ["listening_comprehension"], origin: "ai_derived", durationMs: window.endMs - window.startMs,
    wordCount: wordsIn(window.quote).length, mediaStatus: "unverified",
    preparedMediaSlices: [{ sourceAnchor: sliceAnchor, startMs: window.startMs, endMs: window.endMs,
      audioRelPath: `${folder}.mp3`, keyframeRelPath: `${folder}.webp`, audioSyncStatus: source.audioSyncStatus }],
  });
}

export function extractVideo(builder: ProfileBuilder, source: EpisodeSource): void {
  const { profile: { work }, learn } = builder;
  const cues = source.cleanedCues.filter(cue => !cue.isIntro);
  const text = cues.map(cue => cue.text).join("\n");
  const episode = addEpisodeAtom(builder, source);
  const duration = episode.durationMs!;
  work.storyUniverse = "Peppa Pig";
  work.characters = detectNames(text, characters);
  work.synopsis = episodeSynopsis(source);
  work.themeIds = themesFor(work.title, work.synopsis, text).filter(id => id !== "family_friends" || /family|friend/i.test(work.title));
  const clips: Array<{ window: Window; atom: LearningAtom }> = [];
  for (const [index, window] of goldenWindows(cues, duration, source.goldenAudioClips).entries()) {
    const covered = cues.filter(cue => overlap(cue, window));
    const locator = covered.length ? `cue ${covered[0].index}–${covered.at(-1)!.index}` : "curated clip";
    clips.push({ window, atom: addGoldenClip(builder, source, window, locator, index) });
  }
  work.discourseProfile = { kind: "video_episode", coreEvent: work.synopsis, scenes: clips.map(c => c.window.quote) };
  setSceneOptions(clips.map(c => c.atom));

  const clipAt = (startMs: number, endMs: number) => clips.find(({ window }) =>
    (startMs + endMs) / 2 >= window.startMs && (startMs + endMs) / 2 < window.endMs)?.atom ?? episode;
  const episodeContext = `${work.title} ${source.synopsis ?? ""}`;
  const cueAnchor = (cue: Cue) => lockAnchor(source.transcript, work.workId,
    { startMs: cue.startMs, endMs: cue.endMs, quote: cue.text, originalItemNo: `cue ${cue.index}` });
  const use = (subtype: string, display: string, cue: Cue, prototype?: string, ruleId?: string) => {
    const context = clipAt(cue.startMs, cue.endMs);
    learn(concept(subtype, display, { prototype, ruleId, evidence: cue.text, examples: [cue.text],
      fallbackEvidence: context === episode ? episodeContext : undefined }), context, cueAnchor(cue), "clear_authentic_context");
  };

  const body = cues.filter(cue => cue.endMs <= duration);
  const chunkKeys = new Set<string>();
  for (const chunk of source.extractedTier2Chunks ?? []) {
    const anchor = lockAnchor(chunk.sourceAnchor, work.workId);
    const prototype = chunkPrototype(chunk.displayText);
    if (!normalizePrototype(prototype)) continue;
    const found = concept("chunk", chunk.displayText, { prototype, meaningBrief: chunk.meaningZh,
      examples: anchor.quote ? [anchor.quote] : undefined });
    chunkKeys.add(normalizePrototype(prototype));
    learn(found, clipAt(anchor.startMs ?? 0, anchor.endMs ?? anchor.startMs ?? 0), anchor, "clear_authentic_context", 0.9, { evidenceOrigin: "legacy_curated" });
  }
  for (const cue of body) {
    for (const rule of actionChunks) for (const [display] of quoteKey(cue.text).matchAll(rule)) {
      const prototype = chunkPrototype(display);
      const key = normalizePrototype(prototype);
      if (chunkKeys.size >= 12 || chunkKeys.has(key)) continue;
      chunkKeys.add(key);
      use("chunk", display, cue, prototype);
    }
  }

  const titleWords = new Set(wordsIn(work.title).map(word => baseLexeme(normalizePrototype(word))));
  type LexemeEvidence = { display: string; cue: Cue; prototype: string };
  const vocabulary = new Map<string, { uses: Map<LearningAtom, LexemeEvidence>; score: number }>();
  for (const cue of body) {
    const context = clipAt(cue.startMs, cue.endMs);
    for (const [index, word] of wordsIn(cue.text).entries()) {
      const display = word.replace(/['’]s$/i, "");
      const token = display.toLowerCase();
      const prototype = baseLexeme(token);
      if (!/^[a-z]{3,}$/.test(token) || stopWords.has(token) || stopWords.has(prototype) || firstNames.has(token)
        || index > 0 && /^[A-Z]/.test(display) && !titleWords.has(prototype)) continue;
      const found = concept("lexeme", display, { prototype, evidence: cue.text,
        fallbackEvidence: context === episode ? episodeContext : undefined });
      const previous = vocabulary.get(found.conceptId);
      const evidence = previous ?? { uses: new Map<LearningAtom, LexemeEvidence>(), score: titleWords.has(prototype) ? 5 : 0 };
      if (!evidence.uses.has(context)) evidence.uses.set(context, { display, cue, prototype });
      evidence.score++;
      if (!previous) vocabulary.set(found.conceptId, evidence);
    }
  }
  const ranked = [...vocabulary.values()].sort((a, b) => b.score - a.score);
  const selected = new Set(clips.flatMap(({ atom }) => ranked.find(entry => entry.uses.has(atom)) ?? []));
  for (const entry of ranked) {
    if (selected.size >= 12) break;
    selected.add(entry);
  }
  for (const { uses } of selected) for (const { display, cue, prototype } of uses.values()) {
    use("lexeme", display, cue, prototype);
  }

  const live = new Set<string>();
  const grammar = [
    ["pragmatics", "can_permission", "permission", /\bcan (?:i|we)\b(?! have\b)[^?.!]*\?/i],
    ["grammar", "can_ability", "can_ability", /\b(?:can you|(?:he|she|they|i|we) can(?:not|['’]t)?)\s+(?:swim|fly|sing|see|do|hear|ride|run|jump)\b/i],
    ["grammar", "present_continuous_statement", "present_continuous_statement", /(?:\b(?:am|is|are)|['’](?:m|s|re))\s+\w+ing\b/i],
    ["grammar", "there_is_are", "there_is_are", /\bthere (?:is|are)\b|\bthere['’]s\b/i],
    ["grammar", "past_simple_narrative", "past_simple_narrative", /\b(?:went|had|saw|said|found|made|thought|took|was|were)\b/i],
    ["pragmatics", "lets_suggestion", "suggestions", /\blet['’]s\s+\w+/i],
    ["pragmatics", "can_i_have", "requests", /\bcan i have\b/i],
    ["pragmatics", "would_you_like", "offers", /\bwould you like\b/i],
    ["pragmatics", "thank_you", "thanking", /\bthank you\b/i],
  ] as const;
  for (const cue of body) {
    for (const [subtype, prototype, ruleId, rule] of grammar) {
      const hit = cue.text.match(rule)?.[0];
      if (hit && live.size < 2 && !live.has(prototype) && body.filter(c => rule.test(c.text)).length >= 2) {
        live.add(prototype);
        use(subtype, hit, cue, prototype, ruleId);
      }
    }
  }
}

export function setSceneOptions(clips: LearningAtom[]) {
  const sceneOptions = clips.map((atom, index) => ({
    optionId: `scene-${index + 1}`,
    text: `Scene ${index + 1}`,
    imageRelPath: atom.preparedMediaSlices![0].keyframeRelPath,
  }));
  for (const [index, atom] of clips.entries()) {
    // Use up to four scenes. Cycling the selection gives every clip its own correct option.
    atom.options = sceneOptions.filter((_option, other) => clips.length <= 4 || other !== (index + 1) % clips.length);
    atom.correctOptionIds = [sceneOptions[index].optionId];
  }
}
