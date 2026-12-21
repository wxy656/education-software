import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { optionalJson, readJson, writeJson } from "../v6/io.js";
import { semanticHash } from "../v6/semantic-cache.js";

const stages = ["layer0", "step0", "step1", "prep_media", "step2", "post", "step3"] as const;
const queues = ["reviewQueue", "unmappedTaxonomyQueue", "stage2Retries"] as const;
export type StageId = typeof stages[number];

const text = Type.String();
const diagnostic = Type.Object({
  queue: Type.Union(queues.map(queue => Type.Literal(queue))),
  entry: Type.Record(text, Type.Unknown()),
});
const manualLock = Type.Object({ locked: Type.Boolean(), editedAt: Type.Optional(text), note: Type.Optional(text) });
const envelopeSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  artifactId: text,
  stage: Type.Union(stages.map(stage => Type.Literal(stage))),
  artifactType: text,
  seriesKey: text,
  workId: Type.Optional(text),
  producerNode: text,
  producerVersion: text,
  inputDigest: text,
  contentDigest: text,
  dependencies: Type.Record(text, text),
  diagnostics: Type.Array(diagnostic),
  manualLock: Type.Optional(manualLock),
  generatedAt: text,
  data: Type.Unknown(),
});

export type ArtifactDiagnostic = Static<typeof diagnostic>;
export type ArtifactManualLock = Static<typeof manualLock>;
export type ArtifactEnvelope<T = unknown> = Omit<Static<typeof envelopeSchema>, "data"> & { data: T };

export function artifactIdOf(stage: StageId, artifactType: string, scopeKey: string) {
  return `${stage}:${artifactType}:${scopeKey}`;
}

export function artifactFilePath(baseDir: string, stage: StageId, artifactType: string, scopeKey: string) {
  return join(baseDir, stage === "prep_media" ? "prep-media" : stage, artifactType, encodeURIComponent(scopeKey) + ".json");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([key, item]) => [key, canonical(item)]));
}

export function computeDigest(value: unknown) {
  return semanticHash(canonical(value));
}

export function readArtifact<T = unknown>(filePath: string) {
  return optionalJson<ArtifactEnvelope<T>>(filePath);
}

export function writeArtifact<T>(filePath: string,
  input: Omit<ArtifactEnvelope<T>, "schemaVersion" | "contentDigest" | "generatedAt">, readonlyRoots?: readonly string[]) {
  const manualLock = input.manualLock ?? readArtifact(filePath)?.manualLock;
  const envelope: ArtifactEnvelope<T> = {
    ...input, schemaVersion: 1, contentDigest: computeDigest(input.data), generatedAt: new Date().toISOString(),
    ...(manualLock && { manualLock }),
  };
  writeJson(filePath, envelope, readonlyRoots);
  return envelope;
}

export function evaluateArtifact<T = unknown>(filePath: string, expectedInputDigest: string,
  options: { force?: boolean; overrideLocked?: boolean; validate?: (data: T) => boolean } = {},
): { status: "ready" | "stale" | "missing" | "locked"; envelope?: ArtifactEnvelope<T>; reason?: string } {
  const envelope = readArtifact<T>(filePath);
  if (!envelope) return { status: "missing" };
  if (envelope.manualLock?.locked && !options.overrideLocked) return { status: "locked", envelope };
  if (envelope.schemaVersion !== 1) return { status: "stale", envelope, reason: "schema_version" };
  if (options.validate && !options.validate(envelope.data)) return { status: "stale", envelope, reason: "invalid_data" };
  if (options.force) return { status: "stale", envelope, reason: "forced" };
  if (envelope.inputDigest !== expectedInputDigest) return { status: "stale", envelope, reason: "input_changed" };
  return { status: "ready", envelope };
}

export function setArtifactManualLock(filePath: string, lock: ArtifactManualLock, readonlyRoots?: readonly string[]) {
  const envelope = readJson<ArtifactEnvelope>(filePath);
  envelope.manualLock = lock;
  writeJson(filePath, envelope, readonlyRoots);
  return envelope;
}

export function collectDiagnostics(envelopes: readonly ArtifactEnvelope[]) {
  const result: Record<ArtifactDiagnostic["queue"], Record<string, unknown>[]> = {
    reviewQueue: [], unmappedTaxonomyQueue: [], stage2Retries: [],
  };
  for (const { diagnostics } of envelopes) {
    for (const { queue, entry } of diagnostics) result[queue].push(entry);
  }
  return result;
}

export function scanArtifactsUnder(rootDirs: string[]) {
  const results: { filePath: string; envelope: ArtifactEnvelope }[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const filePath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!/^(\.cache$|\.graph-json-|\.?te?mp(?:$|[-.]))/.test(entry.name)) visit(filePath);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        let envelope: unknown;
        try {
          envelope = optionalJson(filePath);
        } catch (error) {
          if (error instanceof SyntaxError) continue;
          throw error;
        }
        if (Value.Check(envelopeSchema, envelope)) results.push({ filePath, envelope });
      }
    }
  }
  for (const dir of rootDirs) if (existsSync(dir)) visit(dir);
  return results;
}
