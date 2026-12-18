import { isTeacherOnlyAsset } from "@education-software/knowledge-graph";
export function lockAnchor(raw, workId, evidence = {}) {
    const { assetId, localRelPath, pdfPage, endPdfPage, printedPage, startMs, endMs, originalItemNo, quote, trustStatus } = raw;
    return {
        assetId, unitOrBookId: workId, localRelPath: localRelPath ?? undefined, pdfPage: pdfPage ?? undefined,
        endPdfPage: endPdfPage ?? undefined, printedPage: printedPage ?? undefined, startMs: startMs ?? undefined,
        endMs: endMs ?? undefined, originalItemNo: originalItemNo ?? undefined, quote: quote ?? undefined,
        trustStatus: trustStatus ?? undefined, ...evidence,
    };
}
export function textbookGuideIds({ books, documents, legacyKnowledge = [] }) {
    return new Set([
        ...books.filter(b => b.role === "teacher_book").map(b => b.sourceAnchor.assetId),
        ...documents.filter(d => d.kind === "guide").map(d => d.assetId),
        // Curated knowledge may cite another unit's guide.
        ...legacyKnowledge.flatMap(row => row.sourceAnchors.filter(isTeacherOnlyAsset).map(a => a.assetId)),
    ]);
}
