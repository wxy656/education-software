import { baseLexeme, coarseSense, normalizePrototype, POLYSEMY } from "./canonical-key.js";
const particles = new Set("up down on off in out away back over".split(" "));
const pair = (row) => JSON.stringify([row.atomId, row.conceptId]);
export function scanText(graph, llm) {
    const atoms = new Map(graph.atoms.map(atom => [atom.atomId, atom]));
    const seen = new Set(graph.appearances.map(pair));
    const counts = new Map();
    const index = new Map();
    for (const concept of graph.concepts) {
        if (concept.subtype === "lexeme")
            counts.set(concept.prototype, (counts.get(concept.prototype) ?? 0) + 1);
        if (!["lexeme", "sight_word", "chunk"].includes(concept.subtype))
            continue;
        const first = concept.prototype.split("_")[0];
        const list = index.get(first) ?? [];
        list.push(concept);
        index.set(first, list);
    }
    const hits = [];
    for (const chunk of graph.textChunks ?? []) {
        if (chunk.isIntro)
            continue;
        const tokens = [...chunk.text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)];
        const words = tokens.map(token => normalizePrototype(token[0]));
        for (const [i, word] of words.entries()) {
            const base = baseLexeme(word);
            for (const first of new Set([word, base]))
                for (const concept of index.get(first) ?? []) {
                    const { prototype, subtype, conceptId, sense } = concept;
                    const key = pair({ atomId: chunk.atomId, conceptId });
                    if (seen.has(key))
                        continue;
                    const parts = prototype.split("_");
                    if (subtype !== "chunk" && first !== (subtype === "lexeme" && parts.length === 1 ? base : word))
                        continue;
                    let end = i + parts.length - 1;
                    let separated = false;
                    if (!parts.slice(1).every((part, j) => words[i + j + 1] === part)) {
                        if (subtype !== "chunk" || parts.length !== 2 || !particles.has(parts[1]))
                            continue;
                        const offset = words.slice(i + 2, i + 5).indexOf(parts[1]);
                        if (offset < 0)
                            continue;
                        end = i + 2 + offset;
                        separated = true;
                    }
                    if (!llm && sense && coarseSense(prototype, chunk.text) !== sense)
                        continue;
                    const ambiguous = llm && Boolean(separated || sense || POLYSEMY[baseLexeme(prototype)] ||
                        (subtype === "lexeme" && (counts.get(prototype) ?? 0) > 1));
                    const surfaceForm = chunk.text.slice(tokens[i].index, tokens[end].index + tokens[end][0].length);
                    hits.push({ hitId: String(hits.length), concept, chunk, surfaceForm, ambiguous });
                    if (!ambiguous)
                        seen.add(key);
                }
        }
    }
    return {
        pending: hits.filter(hit => hit.ambiguous).map(({ hitId, concept, chunk, surfaceForm }) => ({ hitId, prototype: concept.prototype, sense: concept.sense, subtype: concept.subtype, meaningBrief: concept.meaningBrief,
            surfaceForm, text: chunk.text })),
        apply(confirmed = new Set()) {
            const emitted = new Set();
            for (const { hitId, concept, chunk, surfaceForm, ambiguous } of hits) {
                if (ambiguous && !confirmed.has(hitId))
                    continue;
                const { atomId, text, pdfPage, startMs, endMs } = chunk;
                const ids = { atomId, conceptId: concept.conceptId };
                if (emitted.has(pair(ids)))
                    continue;
                emitted.add(pair(ids));
                const sourceAnchor = { ...atoms.get(atomId).sourceAnchor, quote: text };
                if (pdfPage !== undefined)
                    sourceAnchor.pdfPage = pdfPage;
                if (startMs !== undefined)
                    sourceAnchor.startMs = startMs;
                if (endMs !== undefined)
                    sourceAnchor.endMs = endMs;
                graph.appearances.push({ ...ids, sourceAnchor, surfaceForm, pedagogicalRole: "incidental", clarity: 0.65, evidenceOrigin: "source_text" });
            }
        },
    };
}
