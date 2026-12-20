import type { ContentGenre, GraphTaxonomies } from "@education-software/contracts/graph-protocol";
import type { PipelineQualityReport, WorkProfile } from "@education-software/contracts/pipeline-protocols";
import { inferLexicalFeature, normalizePrototype, taxonomyIds } from "./canonical-key.js";
import { quoteKey, wordsIn } from "./profile.js";
import { InvalidSemanticJson } from "./semantic-cache.js";
import { TransientOpenAiError } from "./openai-llm.js";
import type { Cue, TextbookSource } from "./source-data.js";

export type Table = Exclude<keyof GraphTaxonomies, "versions">;

export class QualityReportCollector {
  readonly unmappedTaxonomyQueue: PipelineQualityReport["unmappedTaxonomyQueue"] = [];
  readonly stage2Retries: PipelineQualityReport["stage2Retries"] = [];
  readonly reviewQueue: PipelineQualityReport["reviewQueue"] = [];

  collect(profile: WorkProfile) {
    const { workId } = profile.work;
    for (const { atomId, audioFeatureStatus } of profile.atoms) {
      if (audioFeatureStatus === "text_inferred") this.reviewQueue.push({ workId, atomId, audioFeatureStatus });
    }
    for (const { subtype, displayText, taxonomyRuleId } of profile.concepts) {
      if (!taxonomyRuleId && ["grammar", "pragmatics", "phonics"].includes(subtype)) {
        this.unmappedTaxonomyQueue.push({ workId, subtype, displayText });
      }
    }
  }

  toReport(cycleDowngrades: PipelineQualityReport["cycleDowngrades"] = []): PipelineQualityReport {
    return { generatedAt: new Date().toISOString(), unmappedTaxonomyQueue: this.unmappedTaxonomyQueue,
      stage2Retries: this.stage2Retries, reviewQueue: this.reviewQueue, cycleDowngrades };
  }
}

class Review extends InvalidSemanticJson {}

export async function validatedTask<T>(workId: string, taskId: string, quality: QualityReportCollector,
  request: (feedback: string) => Promise<T>, validate: (result: T, finalAttempt: boolean) => void): Promise<T> {
  let feedback = "";
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await request(feedback);
      validate(result, attempt === 2);
      return result;
    } catch (error) {
      if (error instanceof TransientOpenAiError && attempt < 2) continue;
      if (!(error instanceof InvalidSemanticJson) || attempt === 2) throw error;
      const review = error instanceof Review;
      if (review) quality.stage2Retries.push({ workId, taskId, attempt: attempt + 1, reason: error.message });
      feedback = "\n" + (review ? "Review teaching constraints: " : "Correct invalid evidence: ") + error.message;
    }
  }
}

export function requireValid(value: unknown, message: string): asserts value {
  if (!value) throw new InvalidSemanticJson(message);
}

export function checkPu1Coverage(guides: TextbookSource["documents"], row: {
  targets: unknown[]; concepts: { subtype: string; prototype: string }[];
}) {
  const count = guides.reduce((n, g) => n + (g.vocabulary?.length ?? 0), 0);
  if (count >= 10) {
    const minimum = Math.min(10, Math.ceil(count * 0.4));
    requireValid(row.targets.length >= minimum, "Expected at least " + minimum + " syllabus targets");
    requireValid(new Set(row.concepts.map(c => normalizePrototype(c.prototype))).size >= minimum,
      "Expected at least " + minimum + " distinct normalized concepts");
  }
  if (guides.some(g => g.grammar?.length)) requireValid(row.concepts.some(c => c.subtype === "grammar" || c.subtype === "pragmatics"),
    "Guide grammar requires a grammar or pragmatics concept");
}

export function checkIds(table: Table, ids: string[]) {
  for (const id of ids) requireValid(taxonomyIds(table, [id]).length, "Invalid " + table + " ID: " + id);
}

export function checkThemes(genre: ContentGenre, row: {
  primaryThemeId: string; secondaryThemeIds: string[];
}, clamp = false) {
  const { primaryThemeId, secondaryThemeIds } = row;
  const ids = [primaryThemeId, ...secondaryThemeIds];
  checkIds("themes", ids);
  const maxSecondary = genre === "structured_textbook" ? 2 : 1;
  if (ids.length > maxSecondary + 1 || new Set(ids).size !== ids.length) {
    if (!clamp) throw new Review(`Choose one primary theme and at most ${maxSecondary} distinct secondary themes (got primary=${primaryThemeId}, secondary=${JSON.stringify(secondaryThemeIds)}; do not repeat primaryThemeId in secondaryThemeIds)`);
    row.secondaryThemeIds = [...new Set(secondaryThemeIds)].filter(id => id !== primaryThemeId).slice(0, maxSecondary);
  }
}

const lightVerbs = new Set(("look put get go come take make have give play turn pick find keep let run set sit stand stay "
  + "try use work wake hold bring call fall move open close").split(" "));

type Term = { subtype: string; prototype: string; taxonomyRuleId: string | null };
export function checkTerms(genre: ContentGenre, terms: Term[], official = false, finalAttempt = false) {
  const live = new Set<string>();
  const chunks = terms.filter(t => t.subtype === "chunk").map(t => normalizePrototype(t.prototype));
  for (const { subtype, prototype, taxonomyRuleId } of terms) {
    const key = normalizePrototype(prototype);
    requireValid(key, "Empty prototype: " + prototype);
    if (taxonomyRuleId !== null) {
      const tables: Table[] = subtype === "phonics" ? ["phonicsRules"] : subtype === "pragmatics" ? ["pragmaticsFunctions"]
        : subtype === "grammar" ? ["grammarRules"] : ["grammarRules", "phonicsRules", "pragmaticsFunctions"];
      requireValid(tables.some(table => taxonomyIds(table, [taxonomyRuleId]).length),
        `Invalid ${subtype} rule ID: ${taxonomyRuleId} (must be in ${tables.join("/")} or null)`);
    }
    if (official || finalAttempt) continue;
    if (genre === "chapter_book" && [key, taxonomyRuleId].includes("past_simple_narrative")) {
      throw new Review("Remove generic past_simple_narrative");
    }
    if (["grammar", "pragmatics"].includes(subtype)) live.add(key);
    if (/^(oh|ah|uh|um|hmm|ha|haha|wow|hey|ok|okay|yeah|yes|no|well|oink|snort|peppa|george|mummy|daddy|the|a|an|it|is|are|i|you)$/.test(key)) {
      throw new Review("Remove conversational noise: " + prototype);
    }
    if (subtype === "chunk" || inferLexicalFeature(key, "lexeme") !== "content_word" || lightVerbs.has(key)) {
      const container = chunks.find(chunk => chunk !== key && ("_" + chunk + "_").includes("_" + key + "_"));
      if (container) throw new Review(`Review possible chunk fragment: ${prototype} overlaps with chunk ${container}; remove the shorter fragment or unify both to one prototype`);
    }
  }
  if (live.size > 2) throw new Review("Keep at most two demonstrated grammar/pragmatics targets");
}

function containsSpan(text: string, span: string) {
  const haystack = quoteKey(text);
  const needle = quoteKey(span);
  if (haystack.includes(needle)) return true;
  const h = wordsIn(haystack).join(" ");
  const n = wordsIn(needle).join(" ");
  return Boolean(n) && ` ${h} `.includes(` ${n} `);
}

function hasReorderedLine(pageText: string, quote: string): boolean {
  const lower = quote.toLowerCase();
  const tokens = lower.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (tokens.length < 2) return false;
  const words = lower.match(/\p{L}{3,}/gu) ?? [];
  const needed = new Map<string, number>();
  for (const char of tokens.join("")) needed.set(char, (needed.get(char) ?? 0) + 1);

  const lines = pageText.toLowerCase().split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  return lines.some((line, i) => {
    const window = lines[i + 1] ? line + " " + lines[i + 1] : line;
    if (words.filter(word => !window.includes(word)).length > 1) return false;
    const remaining = new Map(needed);
    for (const char of window) {
      const count = remaining.get(char);
      if (count === 1) remaining.delete(char);
      else if (count) remaining.set(char, count - 1);
    }
    return remaining.size === 0;
  });
}

export function checkPage(pages: { pdfPage: number; text: string }[], row: { pdfPage: number; quote: string; surfaceForm: string }) {
  const page = pages.find(p => p.pdfPage === row.pdfPage);
  requireValid(page, "Invalid PDF page " + row.pdfPage);
  requireValid((containsSpan(page.text, row.quote) || hasReorderedLine(page.text, row.quote)) && containsSpan(row.quote, row.surfaceForm),
    "No matching quote or surface form on PDF page " + row.pdfPage + ": " + row.quote);
}

export function checkClips(cues: Cue[], duration: number, clips: {
  startCueIndex: number; endCueIndex: number; listeningSkillId: string;
}[], finalAttempt = false) {
  checkIds("listeningSkills", clips.map(c => c.listeningSkillId));
  const spans = clips.map(({ startCueIndex, endCueIndex }) => {
    const startIdx = cues.findIndex(c => c.index === startCueIndex);
    const endIdx = cues.findIndex(c => c.index === endCueIndex);
    const start = cues[startIdx];
    const end = cues[endIdx];
    requireValid(startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx && start.startMs <= end.startMs, "Invalid cueIndex range " + startCueIndex + "-" + endCueIndex);
    const length = end.endMs - start.startMs;
    requireValid(start.startMs >= 0 && end.endMs <= duration && (finalAttempt || (length >= 3000 && length <= 8000)),
      `Clip cues ${startCueIndex}–${endCueIndex} is ${length}ms (${start.startMs}–${end.endMs}ms, episode ${duration}ms); must be 3000–8000ms within episode`);
    return { start: start.startMs, end: end.endMs, length, range: `${startCueIndex}–${endCueIndex}` };
  });
  if (finalAttempt) {
    for (let i = spans.length - 1; i >= 0; i--) {
      if (spans[i].length < 3000 || spans[i].length > 8000) {
        spans.splice(i, 1);
        clips.splice(i, 1);
      }
    }
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) requireValid(spans[i].start >= spans[i-1].end, `Clip overlap between cues ${spans[i-1].range} and ${spans[i].range}`);
  if (finalAttempt) {
    requireValid(clips.length >= 1, "Select at least one valid clip");
    clips.splice(5);
    return;
  }
  if (clips.length < 3 || clips.length > 5) throw new Review("Select 3–5 complete clips");
}
