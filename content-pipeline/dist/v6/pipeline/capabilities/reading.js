import { Type } from "@sinclair/typebox";
import { runBundledLlmStep } from "../assembler.js";
export function readerWords(page) {
    return [...new Set(page.tokens.filter(t => t.isWord).map(t => (t.normalized ?? t.text).toLowerCase()))];
}
const glosses = Type.Record(Type.String(), Type.String());
const translation = { sentences: Type.Array(Type.Object({
        sentenceIndex: Type.Integer(), translationZh: Type.String(),
    }, { additionalProperties: false })) };
const vocabulary = { wordGlosses: glosses, phraseGlosses: Type.Optional(glosses) };
export const ReaderEnrichment = Type.Object({ pages: Type.Array(Type.Object({
        pageNumber: Type.Integer(), ...translation, ...vocabulary,
    })) });
const needsOcr = (i) => i.isScannedPdf && !i.pageTextReady;
export const READER_BATCH_SIZE = 12;
const page = {
    goal: "reader_pack", granularity: "page_batch", inputKey: "reading_pages", batchSize: READER_BATCH_SIZE,
    mergeMode: "record_array", arrayKey: "pages", recordKey: "pageNumber",
    applicable: (i) => i.genre === "graded_reader" || i.genre === "chapter_book",
    resolveExecutor: (i) => needsOcr(i) ? "llm_vision" : "llm_text",
};
export const readingCapabilities = [
    { ...page, id: "ocr_page_text", requires: [], produces: ["pageText"],
        applicable: i => page.applicable(i) && needsOcr(i), isSatisfied: i => i.pageTextReady,
        resolveExecutor: () => "llm_vision",
        promptFragment: "Transcribe the story text on each page verbatim in reading order, excluding printed page numbers. Return text.",
        schemaFields: { text: Type.String() } },
    { ...page, id: "translate_sentences", requires: ["pageText"], produces: ["sentencesTranslated"],
        canCoGenerateWith: ["ocr_page_text"], isSatisfied: i => i.sentencesTranslated,
        promptFragment: "Return sentences with sentenceIndex and translationZh. Keep indices or number from zero for scans. Translate each sentence into natural child-friendly Simplified Chinese in story context.",
        schemaFields: translation },
    { ...page, id: "extract_word_phrase_gloss", requires: ["pageText"], produces: ["wordGlosses", "phraseGlosses"],
        canCoGenerateWith: ["ocr_page_text", "translate_sentences"], isSatisfied: i => i.wordGlossesReady && i.phraseGlossesReady,
        promptFragment: "Return wordGlosses mapping EVERY listed word (or every word in the scan), including common words, to concise contextual Chinese glosses. Note base forms for inflections. Return phraseGlosses mapping 0–4 verbatim multi-word phrases to Chinese glosses, or {}.",
        schemaFields: vocabulary },
];
export async function runReadingEnrichmentBundle(options) {
    const { pages, capabilities = readingCapabilities.slice(1) } = options;
    const slices = await runBundledLlmStep({
        ...options, capabilities, stageName: "enrich-readers", input: { pages }, jsonObject: true,
        baseSystemPrompt: 'Return only JSON {"pages":[{"pageNumber":1,...}]} preserving all input numbers and indices.',
        complete: (id, slice) => pages.every(page => {
            const row = slice.pages.find(p => p.pageNumber === page.pageNumber);
            if (!row)
                return false;
            if (id === "ocr_page_text")
                return true;
            if (id === "translate_sentences")
                return page.sentences.every(s => row.sentences.some(r => r.sentenceIndex === s.sentenceIndex && r.translationZh.trim()));
            const words = new Set(Object.entries(row.wordGlosses).filter(([, v]) => v.trim()).map(([k]) => k.trim().toLowerCase()));
            return page.words.every(w => words.has(w));
        }),
    });
    const rows = Object.values(slices).flatMap(slice => slice.pages);
    return { pages: pages.map(({ pageNumber }) => Object.assign({ pageNumber, sentences: [], wordGlosses: {} }, ...rows.filter(row => row.pageNumber === pageNumber))) };
}
