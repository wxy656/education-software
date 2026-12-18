import { RawInventorySchema } from "@education-software/contracts";
import { Type, type TSchema } from "@sinclair/typebox";
import { DEFAULT_CAPABILITIES } from "../v6/pipeline/capabilities/index.js";
import { smartExtractors } from "./smart-extractors.js";
import { cleanSrtFile, extractDocxDocument, probeDirTree, probeDocxPreview, probePdfPreview, scanRawInventory } from "./intake-tools.js";

export interface RegisteredCapability<TInput = unknown, TOutput = unknown> {
  id: string;
  stage: "probe" | "materialize" | "media" | "pedagogy" | "graph";
  kind: "deterministic_tool" | "smart_module";
  inputSchema: TSchema;
  outputSchema: TSchema;
  cacheable: boolean;
  execute(input: TInput, ctx?: { cacheDir?: string }): Promise<TOutput>;
}

const str = Type.String(), num = Type.Integer(), strings = Type.Array(str);
const limit = Type.Optional(Type.Integer({ minimum: 1 }));
function tool<T>(id: string, stage: RegisteredCapability["stage"], inputSchema: TSchema, outputSchema: TSchema,
  execute: (input: T) => unknown): RegisteredCapability<T> {
  return { id, stage, inputSchema, outputSchema, kind: "deterministic_tool", cacheable: id !== "fs_scan_inventory",
    execute: async input => execute(input) };
}

const tools: RegisteredCapability[] = [
  ...smartExtractors,
  tool("fs_scan_inventory", "probe", Type.Pick(RawInventorySchema, ["mediaRoot", "sourceRoots"]), RawInventorySchema, scanRawInventory),
  tool("probe_dir_tree", "probe", RawInventorySchema, Type.Array(Type.Object({
    dir: str, count: num, kinds: Type.Record(str, num),
    samples: Type.Array(Type.Object({ name: str, assetId: str, pageCount: Type.Optional(num) }), { maxItems: 4 }),
  })), probeDirTree),
  tool("probe_pdf_preview", "probe", Type.Object({ pdfPath: str, pages: Type.Optional(Type.Array(num, { maxItems: 10 })),
    maxPages: limit, maxCharsPerPage: limit, renderDir: Type.Optional(str) }), Type.Object({ pageCount: num,
    outline: Type.Array(Type.Object({ title: str, pageNumber: Type.Union([num, Type.Null()]) })),
    pages: Type.Array(Type.Object({ pageNumber: num, text: str, imagePath: Type.Optional(str) })) }), probePdfPreview),
  tool("probe_docx_preview", "probe", Type.Object({ docxPath: str, maxParagraphs: limit }),
    Type.Object({ title: str, paragraphs: strings, tableCount: num, tableHeaders: Type.Array(strings) }), probeDocxPreview),
  tool("docx_extract", "materialize", Type.Object({ docxPath: str }), Type.Object({
    kind: Type.Literal("docx"), paragraphs: strings, embeddedImageCount: num,
    tables: Type.Array(Type.Object({ tableIndex: num, rows: Type.Array(strings) })),
  }), extractDocxDocument),
  tool("srt_clean", "materialize", Type.Object({ srtPath: str }), Type.Object({
    cues: Type.Array(Type.Object({ index: num, startMs: num, endMs: num, text: str })), fullText: str, wordCount: num,
  }), cleanSrtFile),
];

export const getCapability = (id: string) => tools.find(tool => tool.id === id);
export const listCapabilities = () => [...tools];
export const hasCapability = (id: string) => !!getCapability(id) || DEFAULT_CAPABILITIES.some(cap => cap.id === id);
