import type { LearningAtom, PreparedAdaptationDraft } from "@education-software/contracts/graph-protocol";
import type { SourceAnchor } from "@education-software/contracts/resource-index";
import { normalizeOptions, quoteKey, unique } from "./profile.js";
import type { TextbookItem } from "./source-data.js";

type Options = PreparedAdaptationDraft["options"];

export function intrinsicForm(item: TextbookItem): string {
  const type = item.originalInteractionType ?? "";
  if (/tick_and_write|picture_choice_and_word|number_and_write|listen.*(tick|colou?r|picture|number|short|draw)/.test(type)) return "listen_tick_or_color";
  if (/true_false|yes_no/.test(type)) return "true_false";
  if (/multiple_choice|grammar_choice|circle_word|reading_tick/.test(type)) return "single_choice";
  if (/matching|draw_lines/.test(type)) return "match_pairs";
  if (/order|anagram|word_build/.test(type)) return "word_card_reorder";
  if (/retell|oral|speaking|interview|picture_description|read_aloud/.test(type)) return "oral_retell";
  if (/picture.*(words?|spell)|word_completion/.test(type)) return "picture_write_word";
  if (/fill|cloze|completion/.test(type)) return "fill_in_blank";
  if (/comprehension|short_answer|wh_question/.test(type)) return "reading_comprehension_qa";
  return "sentence_writing";
}

const binary = (yesNo: boolean): Options => normalizeOptions(yesNo
  ? [{ id: "yes", text: "Yes" }, { id: "no", text: "No" }]
  : [{ id: "true", text: "True" }, { id: "false", text: "False" }]);

function answerTexts(key: unknown): string[] {
  if (typeof key === "string" || typeof key === "number" || typeof key === "boolean") return [String(key)];
  if (Array.isArray(key)) return key.flatMap(answerTexts);
  if (key && typeof key === "object") return Object.values(key).flatMap(answerTexts);
  return [];
}

const compare = (value: string) => quoteKey(value).replace(/[.!?。]+$/g, "");
function findOption(options: Options, answer: string): string | undefined {
  const key = compare(answer);
  const initial = { t: "true", f: "false", y: "yes", n: "no" }[key] ?? key;
  return options.find(option => compare(option.optionId) === key || compare(option.text ?? "") === initial)?.optionId;
}

export function objectiveOptions(item: TextbookItem, form: string): Pick<LearningAtom, "options" | "correctOptionIds"> {
  const options = item.options?.length ? normalizeOptions(item.options)
    : form === "true_false" ? binary(/yes_no/.test(item.originalInteractionType ?? "")) : [];
  const answers = answerTexts(item.answerKey);
  const ids = unique(answers.map(answer => findOption(options, answer)).filter(id => id !== undefined));
  return { options: options.length ? options : undefined, correctOptionIds: ids.length && ids.length === answers.length ? ids : undefined };
}

export function itemPrompt(item: TextbookItem): string | undefined {
  return [item.displayPrompt, item.promptText, item.sourceAnchor.quote, item.originalSectionInstruction, item.sectionInstruction]
    .find((value): value is string => typeof value === "string" && Boolean(value.trim()));
}

export function itemPassage(item: TextbookItem): string | undefined {
  const passage = item.passageOrStimulus;
  const text = typeof passage === "object" && passage
    ? Object.values(passage).filter(value => typeof value === "string" && value.trim()).join("\n\n") : passage;
  return [text, item.stimulusText, item.listeningTranscript].find(value => value?.trim());
}

function adaptationForm(item: TextbookItem, form: string): string {
  if (form === "word_card_reorder" || /order/i.test(item.sectionInstruction ?? "")) return "word_card_reorder";
  if (/listening/.test(item.originalInteractionType ?? "") && /picture|tick|choice/.test(item.originalInteractionType ?? "")) {
    return "audio_picture_match";
  }
  return form === "sentence_writing" || form === "listen_tick_or_color" ? "fill_in_blank" : form;
}

function reorderCards(item: TextbookItem, options: Options, answers: string[], prompt: string): { options: Options; ids: string[] } | undefined {
  const raw = item.tokens?.length ? item.tokens : item.sourceTokens?.length ? item.sourceTokens : prompt.split(/\s*\/\s*/);
  const cards = options.length ? options : raw.length > 1 ? normalizeOptions(raw) : [];
  if (!cards.length) return undefined;
  const standalonePunctuation = cards.some(card => /^[.,?!]$/.test(card.text ?? ""));
  const tokenize = (value: string) => quoteKey(value)
    .match(standalonePunctuation ? /[\p{L}\p{N}']+|[.,?!]/gu : /[\p{L}\p{N}']+/gu)?.join(" ") ?? "";
  const order: string[] = [];
  let remaining = tokenize(answers.join(" "));
  const tokens = cards.map(card => ({ id: card.optionId, text: tokenize(card.text ?? "") }));
  while (remaining) {
    const index = tokens.findIndex(token => token.text && (remaining === token.text || remaining.startsWith(token.text + " ")));
    if (index === -1) return undefined;
    const [token] = tokens.splice(index, 1);
    order.push(token.id);
    remaining = remaining.slice(token.text.length).trim();
  }
  return order.length === cards.length ? { options: cards, ids: order } : undefined;
}

// These two source worksheets have curated keys expressed as prose rather than a structured answer.
function curatedEditorialKey(item: TextbookItem): string[] {
  if (item.itemRef === "w:feedback_u7_l5:1:1") return ["2", "3", "4", "6", "5", "7", "1"];
  const clock = item.itemRef.match(/^w:u8_literature:2:([1-5])$/);
  return clock ? ["BCADE"[Number(clock[1]) - 1]] : [];
}

function letterCards(item: TextbookItem, answer: string): { options: Options; ids: string[] } | undefined {
  if (item.originalInteractionType !== "letter_anagram" || !/^[a-z]+$/i.test(answer)) return undefined;
  const letters = [...answer.toLowerCase()];
  const options = normalizeOptions(item.letterTiles?.length ? item.letterTiles : [...letters].reverse());
  const remaining = [...options];
  const ids = [];
  for (const letter of letters) {
    const at = remaining.findIndex(option => option.text?.toLowerCase() === letter);
    if (at < 0) return undefined;
    ids.push(remaining.splice(at, 1)[0].optionId);
  }
  return { options, ids };
}

function responseChoices(item: TextbookItem, form: string, prompt: string): { options: Options; ids: string[] } {
  if (item.responseSteps?.length) {
    const steps = item.responseSteps.map(({ options, answerKey }, i) => {
      const choices = normalizeOptions(options);
      return {
        options: choices.map(choice => ({ ...choice, optionId: `${i + 1}.${choice.optionId}`, text: `${i + 1}. ${choice.text}` })),
        ids: answerTexts(answerKey).flatMap(answer => {
          const id = findOption(choices, answer);
          return id ? [`${i + 1}.${id}`] : [];
        }),
      };
    });
    return { options: steps.flatMap(step => step.options), ids: steps.flatMap(step => step.ids) };
  }

  const answers = answerTexts(item.answerKey);
  let options = item.options?.length ? normalizeOptions(item.options) : [];
  const editorial = curatedEditorialKey(item);
  if (editorial.length && options.length) return { options, ids: editorial };
  if (form === "word_card_reorder") {
    const cards = letterCards(item, answers[0] ?? "") ?? reorderCards(item, options, answers,
      prompt.replace(/^[^/]+?\?\s+(?!\/)(?=[^/]*\/)/s, ""));
    if (cards) return cards;
  }
  if (!options.length) {
    if (form === "true_false") options = binary(/yes_no/.test(item.originalInteractionType ?? ""));
    else if (item.wordBank?.length) options = normalizeOptions(item.wordBank);
    else if (item.originalInteractionType === "picture_matching" && /^[a-f]$/i.test(answers[0] ?? "")) {
      options = [..."abcdef"].map(optionId => ({ optionId, text: `Picture ${optionId.toUpperCase()}` }));
    }
    else if (/^[ab]$/i.test(answers[0] ?? "") && /picture|tick|listen/i.test(`${prompt} ${item.originalInteractionType}`)) {
      options = normalizeOptions([{ id: "a", text: "Picture A" }, { id: "b", text: "Picture B" }]);
    } else if (/^[1-6]\s*[–→-]\s*[1-6]$/.test(answers[0] ?? "")) {
      options = Array.from({ length: 6 }, (_, index) => ({ optionId: String(index + 1), text: `Picture ${index + 1}` }));
    }
  }
  const ids: string[] = [];
  for (const answer of answers.flatMap(answer => /^[1-6]\s*[–→-]\s*[1-6]$/.test(answer)
    ? answer.split(/\s*[–→-]\s*/) : [answer])) {
    const id = findOption(options, answer);
    if (id) ids.push(id);
    else {
      // Preserve source free-text keys as response tokens where the interaction has no distractors.
      const optionId = `response-${options.length + 1}`;
      options.push({ optionId, text: answer });
      ids.push(optionId);
    }
  }
  return { options, ids: unique(ids) };
}

export function adaptationDraft(item: TextbookItem, sourceAnchor: SourceAnchor): PreparedAdaptationDraft {
  const prompt = itemPrompt(item);
  const interactionFormId = adaptationForm(item, intrinsicForm(item));
  if (!prompt) throw new Error(`Adaptation lacks a source prompt: ${item.itemRef}`);
  const { options, ids } = responseChoices(item, interactionFormId, prompt);
  if (!ids.length) throw new Error(`Adaptation lacks a source answer: ${item.itemRef}`);
  const context = [item.sectionInstruction ?? item.originalSectionInstruction, itemPassage(item),
    item.numericCues?.length ? `Printed numbers: ${item.numericCues.join(", ")}.` : undefined,
    item.letterTiles?.length ? `Letter tiles: ${item.letterTiles.join(", ")}.` : undefined];
  if (item.originalVisualSource || item.sourceFigure || item.hasVisualRequired || item.visualContextNote
    || /picture|letter_anagram/.test(item.originalInteractionType)) {
    context.push(item.visualContextNote ?? "Use the original illustration at the source anchor.");
  }
  const verification = item.adaptationDesign?.verificationZh;
  const neutralVerification = verification && !/TV|屏|按键|重听|录制|提交|锁定|数字键|[Oo][Kk]/.test(verification)
    ? verification : undefined;
  return {
    interactionFormId, prompt, passage: unique(context.filter(value => value?.trim())).join("\n\n") || prompt,
    options, correctOptionIds: ids, sourceAnchor,
    distractorRationale: neutralVerification ?? (options.length > ids.length
      ? "The original alternatives test whether the response matches the source stimulus and answer key."
      : "Evaluate the response against the source answer and retain its original order."),
    audioRelPath: item.audioAsset?.localRelPath,
  };
}

export const answerKeyText = (key: unknown): string | undefined =>
  key === null || key === undefined ? undefined : typeof key === "string" ? key.trim() || undefined : JSON.stringify(key);
