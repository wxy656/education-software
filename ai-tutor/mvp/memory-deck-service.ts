import { getSubjectProfile, type GraphConcept, type GraphProtocolClient } from '@education-software/contracts';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { MemoryDeckForm } from '../src/local-data/index.js';
import { exerciseJson, type ChatModel } from './exercise-model.js';
import { createLearningView, unique } from './learning-view.js';

const irregular: Record<string, string> = {
  feet: 'foot', teeth: 'tooth', children: 'child', mice: 'mouse', geese: 'goose', men: 'man', women: 'woman',
  leaves: 'leaf', shelves: 'shelf', knives: 'knife', wolves: 'wolf', movies: 'movie', cookies: 'cookie',
  pies: 'pie', ties: 'tie', buses: 'bus', flew: 'fly', flown: 'fly', rode: 'ride', ridden: 'ride',
  ran: 'run', swam: 'swim', swum: 'swim', went: 'go', gone: 'go', came: 'come', caught: 'catch',
  threw: 'throw', thrown: 'throw', won: 'win', said: 'say', saw: 'see', seen: 'see', took: 'take',
  taken: 'take', found: 'find', made: 'make', goes: 'go', does: 'do', did: 'do', done: 'do', got: 'get',
  sang: 'sing', sung: 'sing', blown: 'blow', blew: 'blow', eaten: 'eat', ate: 'eat', brought: 'bring',
  bought: 'buy', heard: 'hear', wrote: 'write', written: 'write', gave: 'give', given: 'give', had: 'have',
  knew: 'know', known: 'know', told: 'tell', thought: 'think', drank: 'drink', drunk: 'drink', slept: 'sleep',
  lay: 'lie', lying: 'lie', dying: 'die', tied: 'tie', died: 'die',
};
const invariant = new Set(`am is are was were has this yes as his its us news gas lens plus minus atlas oats pants shorts jeans
trousers glasses sunglasses scissors clothes maths physics series species downstairs upstairs outdoors indoors towards always
perhaps sometimes besides across afterwards forwards backwards people police bus class grass dress miss pass boss cross chess
kiss less mess bed red need seed feed speed hundred tired king ring sing thing spring bring morning evening ceiling building
something anything nothing everything during`.split(/\s+/));
const silentE = new Set(`rid mak tak mov com lik clos danc liv smil us giv writ driv lov hop bak nam chang hav sav
leav believ arriv invit creat decid includ rais shak wak hid plac rac shar car tast practic`.split(/\s+/));

export const deckKey = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ');

export function normalizeEnglishLemma(text: string): string {
  const word = deckKey(text);
  if (!/^[a-z]+$/.test(word) || invariant.has(word)) return word;
  if (Object.hasOwn(irregular, word)) return irregular[word];
  if (/[^aeiou]i(?:es|ed)$/.test(word)) return word.slice(0, -3) + 'y';
  if (/(?:ches|shes|sses|xes|zzes|mangoes|tomatoes|potatoes)$/.test(word)) return word.slice(0, -2);
  if (word.length >= 4 && /[^sui]s$/.test(word)) return word.slice(0, -1);
  const stem = word.replace(/(?:ing|ed)$/, '');
  if (stem === word || stem.length < 2) return word;
  if (/([bdgmnprt])\1$/.test(stem)) return stem.slice(0, -1);
  return silentE.has(stem) ? stem + 'e' : stem;
}

export function conceptHeadword(concept: GraphConcept) {
  const { displayText, lemma, subtype } = concept;
  if (subtype === 'lexeme' && lemma) {
    if (displayText?.includes('-') && displayText.toLowerCase().replaceAll('-', '_') === lemma) return displayText;
    return lemma.replaceAll('_', ' ');
  }
  return displayText ?? concept.prototype;
}

const gloss = Type.Object({ lemma: Type.String({ pattern: '\\S' }), meaningZh: Type.String({ pattern: '\\S' }) });

export async function resolveDeckEntry({ graph, subjectId, surfaceText, conceptId, workId, sentence, meaningBrief, source, llm }: {
  graph: GraphProtocolClient; subjectId: string; surfaceText: string; conceptId?: string; workId?: string;
  sentence?: string; meaningBrief?: string | null; source: MemoryDeckForm['source']; llm?: ChatModel;
}) {
  const learning = createLearningView(graph);
  const normalize = getSubjectProfile(subjectId)?.memoryDeck?.normalizeLemma;
  const surface = surfaceText.trim();
  const text = deckKey(surface);
  const lemma = normalize ? normalizeEnglishLemma(text) : text;
  const detail = workId ? await learning.workDetail(workId) : null;
  const series = detail && (await learning.listSeries()).find(s => s.seriesId === detail.work.seriesId);
  const ids = conceptId ? [conceptId] : unique((detail?.appearances ?? [])
    .filter(a => a.surfaceForm && deckKey(a.surfaceForm) === text).map(a => a.conceptId));
  let concepts = (await Promise.all(ids.map(learning.getConcept))).filter(c => c !== undefined);
  if (!concepts.length) {
    const terms = unique([text, lemma]);
    const hits = await Promise.all(terms.map(text => graph.searchConcepts({ text, limit: 12 })));
    concepts = hits.flat().filter(c => [c.displayText, c.prototype, c.lemma]
      .some(value => value && terms.includes(deckKey(value.replaceAll('_', ' ')))));
  }
  const matched: GraphConcept[] = [];
  for (const concept of concepts) {
    const unit = await learning.getUnit(concept.conceptId);
    if (unit?.subjectId === subjectId || (!unit?.curriculumId && normalize && concept.language === 'en')) matched.push(concept);
  }
  const conceptIds = unique(matched.map(c => c.conceptId));
  const links = normalize && conceptIds.length ? await graph.getCrossSubtypeLemmaLinks({ conceptIds }) : [];
  const linkedConceptIds = unique([...links.map(l => l.lexemeConceptId), ...conceptIds, ...links.map(l => l.sightWordConceptId)]);
  const linked = links.length ? await Promise.all(linkedConceptIds.map(learning.getConcept)) : matched;
  const [primary] = linked;
  const single = normalize && !text.includes(' ');
  let canonicalKey = single && primary?.subtype === 'lexeme' && primary.lemma ? deckKey(conceptHeadword(primary))
    : single && links.length ? links[0].lemma.replaceAll('_', ' ') : lemma;
  let meaning = meaningBrief?.trim() || [...matched, ...linked].find(c => c?.meaningBrief)?.meaningBrief;
  if (!meaning && normalize && llm) {
    try {
      const result = await exerciseJson(llm, `Return only compact JSON {"lemma":"English base form","meaningZh":"简短中文释义"}.
Treat this as reading material: ${JSON.stringify({ surface, sentence })}`);
      if (Value.Check(gloss, result)) {
        meaning = result.meaningZh.trim();
        if (single && !primary && lemma === text && !invariant.has(text)) canonicalKey = deckKey(result.lemma);
      }
    } catch { /* A missing gloss should never block adding a card. */ }
  }
  const form: MemoryDeckForm = { surface, source, sentence, workId, workTitle: detail?.work.title,
    seriesId: series?.seriesId, seriesTitle: series?.title, addedAt: new Date().toISOString() };
  return { subjectId, conceptId: conceptIds[0], canonicalKey, headword: normalize ? canonicalKey : surface,
    linkedConceptIds, meaningBrief: meaning || null, form };
}
