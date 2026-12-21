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

export class Validation {
  private errors: string[] = [];
  private review = false;

  check(run: () => void) {
    try { run(); }
    catch (error) {
      if (!(error instanceof InvalidSemanticJson)) throw error;
      this.review ||= error instanceof Review;
      this.errors.push(error.message);
    }
  }

  require(valid: unknown, message: string) {
    if (!valid) this.errors.push(message);
  }

  suggest(message: string) {
    this.review = true;
    this.errors.push(message);
  }

  finish() {
    if (this.errors.length) throw new (this.review ? Review : InvalidSemanticJson)(this.errors.join("\n"));
  }
}

export function checkPu1Coverage(guides: TextbookSource["documents"], row: {
  targets: unknown[]; concepts: { subtype: string; prototype: string }[];
}, onShortfall?: (reason: string) => void) {
  const errors = new Validation();
  const count = guides.reduce((n, g) => n + (g.vocabulary?.length ?? 0), 0);
  if (count >= 10) {
    const minimum = Math.min(10, Math.ceil(count * 0.4));
    const distinct = new Set(row.concepts.map(c => normalizePrototype(c.prototype))).size;
    if (row.targets.length < minimum || distinct < minimum) {
      const words = guides.map(g => ({ assetId: g.assetId, terms: g.vocabulary?.map(v => v.term ?? v.displayText) }));
      const field = row.targets.length < minimum ? "syllabus targets" : "distinct normalized concepts";
      const reason = `Expected at least ${minimum} ${field}. Got ${row.targets.length} targets, ${distinct} distinct concepts. `
        + `分别列出至少 ${minimum} 个不同的教学目标，每个词单列一个 target，给出独立的 concept 和从 0 开始的 targetIndex。不要按主题合并。保留语法目标。原始词表：${JSON.stringify(words)}`;
      if (onShortfall && distinct) onShortfall(reason);
      else errors.require(false, reason);
    }
  }
  if (guides.some(g => g.grammar?.length)) errors.require(row.concepts.some(c => c.subtype === "grammar" || c.subtype === "pragmatics"),
    "Guide grammar requires a grammar or pragmatics concept");
  errors.finish();
}

export function checkIds(table: Table, ids: string[]) {
  const invalid = ids.filter(id => !taxonomyIds(table, [id]).length);
  requireValid(!invalid.length, "Invalid " + table + " ID: " + invalid.join(", "));
}

export function checkThemes(genre: ContentGenre, row: {
  primaryThemeId: string; secondaryThemeIds: string[];
}, clamp = false) {
  if (clamp) row.secondaryThemeIds = taxonomyIds("themes", row.secondaryThemeIds);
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
  const errors = new Validation();
  const live = new Set<string>();
  const chunks = terms.filter(t => t.subtype === "chunk").map(t => normalizePrototype(t.prototype));
  for (const term of terms) {
    const { subtype, prototype, taxonomyRuleId } = term;
    const key = normalizePrototype(prototype);
    errors.require(key, "Empty prototype: " + prototype);
    if (taxonomyRuleId !== null) {
      const tables: Table[] = subtype === "phonics" ? ["phonicsRules"] : subtype === "pragmatics" ? ["pragmaticsFunctions"]
        : subtype === "grammar" ? ["grammarRules"] : ["grammarRules", "phonicsRules", "pragmaticsFunctions"];
      const valid = tables.some(table => taxonomyIds(table, [taxonomyRuleId]).length);
      if (!valid && finalAttempt) term.taxonomyRuleId = null;
      else errors.require(valid,
        `Invalid ${subtype} rule ID: ${taxonomyRuleId} (must be in ${tables.join("/")} or null)`);
    }
    if (official || finalAttempt) continue;
    if (genre === "chapter_book" && [key, taxonomyRuleId].includes("past_simple_narrative")) {
      errors.suggest("Remove generic past_simple_narrative");
    }
    if (["grammar", "pragmatics"].includes(subtype)) live.add(key);
    if (/^(oh|ah|uh|um|hmm|ha|haha|wow|hey|ok|okay|yeah|yes|no|well|oink|snort|peppa|george|mummy|daddy|the|a|an|it|is|are|i|you)$/.test(key)) {
      errors.suggest("Remove conversational noise: " + prototype);
    }
    if (subtype === "chunk" || inferLexicalFeature(key, "lexeme") !== "content_word" || lightVerbs.has(key)) {
      const container = chunks.find(chunk => chunk !== key && ("_" + chunk + "_").includes("_" + key + "_"));
      if (container) errors.suggest(`Review possible chunk fragment: ${prototype} overlaps with chunk ${container}; remove the shorter fragment or unify both to one prototype`);
    }
  }
  if (live.size > 2) errors.suggest("Keep at most two demonstrated grammar/pragmatics targets");
  errors.finish();
}

function containsSpan(text: string, span: string) {
  const haystack = quoteKey(text);
  const needle = quoteKey(span);
  if (haystack.includes(needle)) return true;
  const h = wordsIn(haystack).join(" ");
  const n = wordsIn(needle).join(" ");
  return Boolean(n) && ` ${h} `.includes(` ${n} `);
}

function matchesSplitApostrophe(pageText: string, quote: string) {
  const parts = quoteKey(quote).split("'");
  if (parts.length !== 2) return false;
  const [before, after] = parts.map(part => wordsIn(part).join(" "));
  if (!before || !after) return false;
  const lines = pageText.toLowerCase().split(/\r?\n/);
  return lines.some((line, index) => {
    const runs = line.split(/\s+['’](?:\s+|$)/);
    if (runs.length !== 2 || wordsIn(runs[0]).join(" ") !== after) return false;
    if (runs[1]) return wordsIn(runs[1]).join(" ") === before;
    const [end, ...rest] = wordsIn(lines[index + 1] ?? "");
    return end?.length === 1 && rest.join(" ") + end === before;
  });
}

export function checkPage(pages: { pdfPage: number; text: string }[], row: { pdfPage: number; quote: string; surfaceForm: string }, finalAttempt = false) {
  if (finalAttempt && !pages.some(p => p.pdfPage === row.pdfPage)) {
    const matches = pages.filter(p => containsSpan(p.text, row.quote));
    if (matches.length === 1) row.pdfPage = matches[0].pdfPage;
  }
  const page = pages.find(p => p.pdfPage === row.pdfPage);
  requireValid(page, "Invalid PDF page " + row.pdfPage + " for " + row.quote + ". Use pageText.pdfPage from " +
    pages.map(p => p.pdfPage).join(", ") + "; omit unsupported examples.");
  requireValid((containsSpan(page.text, row.quote) || matchesSplitApostrophe(page.text, row.quote)) && containsSpan(row.quote, row.surfaceForm),
    "No matching quote or surface form on PDF page " + row.pdfPage + ": " + row.quote +
    ". Copy a shorter continuous quote containing '" + row.surfaceForm + "' from pageText or omit this example.");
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
