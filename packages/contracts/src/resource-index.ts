import { Type, type Static } from "@sinclair/typebox";

export const RelativePosixPathSchema = Type.String({
  pattern: String.raw`^(?![/~]|[Ff][Ii][Ll][Ee]:|[A-Za-z]:)(?!(?:[^/]*/)*\.\.(?:/|$))[^\\\u0000\r\n]+$`,
});

export const VerificationStatusSchema = Type.Union([
  Type.Literal("inferred"),
  Type.Literal("ai_extracted"),
  Type.Literal("human_verified"),
]);
export type VerificationStatus = Static<typeof VerificationStatusSchema>;

export const MediaKindSchema = Type.Union([
  Type.Literal("video"),
  Type.Literal("audio"),
  Type.Literal("pdf"),
  Type.Literal("docx"),
  Type.Literal("subtitle"),
  Type.Literal("image"),
  Type.Literal("other"),
]);
export type MediaKind = Static<typeof MediaKindSchema>;

const Text = Type.String({ minLength: 1 });
const NonNegativeInteger = Type.Integer({ minimum: 0 });

export const ResourceAssetSchema = Type.Object({
  assetId: Text,
  archivedOffline: Type.Optional(Type.Boolean()),
  sha256: Type.Optional(Type.Union([Type.String({ pattern: "^[0-9a-fA-F]{64}$" }), Type.Null()])),
  hashScope: Type.Optional(Text),
  collection: Text,
  mediaKind: MediaKindSchema,
  localRelPath: RelativePosixPathSchema,
  sizeBytes: Type.Optional(NonNegativeInteger),
  versionTag: Type.Optional(Text),
  durationMs: Type.Optional(NonNegativeInteger),
  pageCount: Type.Optional(Type.Integer({ minimum: 1 })),
  duplicateOfAssetId: Type.Optional(Text),
  trustStatus: VerificationStatusSchema,
});
export type ResourceAsset = Static<typeof ResourceAssetSchema>;

export const SourceAnchorSchema = Type.Object({
  assetId: Text,
  localRelPath: Type.Optional(RelativePosixPathSchema),
  unitOrBookId: Type.Optional(Text),
  printedPage: Type.Optional(Text),
  pdfPage: Type.Optional(Type.Integer({ minimum: 1 })),
  endPdfPage: Type.Optional(Type.Integer({ minimum: 1 })),
  startMs: Type.Optional(NonNegativeInteger),
  endMs: Type.Optional(NonNegativeInteger),
  originalItemNo: Type.Optional(Text),
  quote: Type.Optional(Text),
  trustStatus: Type.Optional(VerificationStatusSchema),
});
export type SourceAnchor = Static<typeof SourceAnchorSchema>;
