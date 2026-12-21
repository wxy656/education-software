import { join } from "node:path";
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { outputPath } from "../../output-path.js";
import { validatedTask, type QualityReportCollector } from "../step1-validator.js";
import { optionalJson, writeJson } from "../io.js";
import { mediaFingerprint } from "../media-render.js";
import { semanticHash, stageRequest, type SemanticStageOptions } from "../semantic-cache.js";
import type { AtomicCapability } from "./types.js";

type Row = Record<string, unknown>;
type BundleOptions = { baseSystemPrompt?: string; ctx?: Row; schemaName?: string };
const closed = { additionalProperties: false };

export function assembleLlmBundle(capabilities: readonly AtomicCapability[], {
  ctx = {}, baseSystemPrompt = "Return only JSON matching the requested fields. Preserve input IDs.", schemaName,
}: BundleOptions = {}) {
  const ids = capabilities.map(c => c.id);
  const sections = capabilities.map(({ promptFragment }, i) =>
    `${i + 1}. ${typeof promptFragment === "function" ? promptFragment(ctx) : promptFragment}`);
  const fields: Record<string, TSchema> = Object.assign({}, ...capabilities.map(c => c.schemaFields));
  const { mergeMode, arrayKey, recordKey } = capabilities[0];
  const schema = mergeMode === "record_array"
    ? Type.Object({ [arrayKey!]: Type.Array(Type.Object({
      [recordKey!]: recordKey === "pageNumber" ? Type.Integer() : Type.String({ minLength: 1 }), ...fields,
    }, closed)) }, closed)
    : Type.Object(fields, closed);
  return {
    schemaName: schemaName ?? (ids.length === 1 ? ids[0] : "bundle_" + ids.join("__")).slice(0, 64),
    systemPrompt: [baseSystemPrompt, ...sections].join("\n"), schema,
  };
}

export function splitBundleOutput(capabilities: readonly AtomicCapability[], rawResult: unknown): Row {
  const raw = rawResult as Row;
  return Object.fromEntries(capabilities.map(({ id, schemaFields, mergeMode, arrayKey, recordKey }) => {
    const keys = Object.keys(schemaFields!);
    const pick = (row: Row) => Object.fromEntries(keys.filter(k => k in row).map(k => [k, row[k]]));
    return [id, mergeMode === "record_array" ? {
      [arrayKey!]: (raw[arrayKey!] as Row[]).map(row => ({ [recordKey!]: row[recordKey!], ...pick(row) })),
    } : pick(raw)];
  }));
}

export interface BundleRequest extends BundleOptions {
  constraints?: string;
  capabilities: readonly AtomicCapability[]; stage: SemanticStageOptions; stageName: string; scope: string;
  input?: unknown; images?: readonly string[]; version?: string; taxonomyVersions?: Record<string, string>;
  force?: boolean; jsonObject?: boolean; fetchImpl?: typeof fetch;
  quality?: QualityReportCollector;
  validate?: (raw: Row, finalAttempt: boolean, batch?: number) => void;
  inputFor?: (caps: readonly AtomicCapability[], cached: Row, forRequest?: boolean) => unknown;
  batches?: { inputs: object[]; arrayKey: string };
  renderImages?: () => Promise<readonly string[]>;
  cacheContext?: unknown;
  complete?: (id: string, slice: unknown) => boolean;
}

export async function runBundledLlmStep(options: BundleRequest): Promise<Row> {
  const { capabilities, stage, stageName, scope, input, images: suppliedImages, version, taxonomyVersions, force,
    jsonObject, fetchImpl, validate, quality, complete, inputFor } = options;
  const { cacheDir, llmConfig, readonlyRoots } = stage;
  const fingerprints = suppliedImages && await Promise.all(suppliedImages.map(mediaFingerprint));
  const paths = new Map<string, string>();
  const outputs: Row = {};
  const missing = capabilities.filter(cap => {
    if (!cacheDir) return true;
    const { systemPrompt, schema } = assembleLlmBundle([cap], options);
    const versions = inputFor && cap.taxonomies ? cap.taxonomies.map(key => taxonomyVersions?.[key]) : taxonomyVersions;
    const evidence = inputFor ? [inputFor([cap], {}), options.cacheContext] : input;
    const common = semanticHash([stageName, version, versions, llmConfig?.model, llmConfig?.baseUrl, evidence, suppliedImages, fingerprints]);
    const hash = semanticHash([common, systemPrompt, schema]);
    const path = outputPath(join(cacheDir, "atomic", cap.id, encodeURIComponent(scope) + "-" + hash + ".json"), readonlyRoots);
    paths.set(cap.id, path);
    const cached = force ? undefined : optionalJson(path);
    if (!Value.Check(schema, cached) || complete?.(cap.id, cached) === false) return true;
    outputs[cap.id] = cached;
    return false;
  });
  if (!missing.length) {
    const row = Object.assign({}, ...Object.values(outputs));
    validate?.(row, true);
    return validate ? splitBundleOutput(capabilities, row) : outputs;
  }
  const bundle = assembleLlmBundle(missing, options);
  if (options.constraints) bundle.systemPrompt += "\n" + options.constraints;
  const images = suppliedImages ?? await options.renderImages?.();
  const payload = inputFor ? inputFor(missing, outputs, true) : input;
  const ask = stageRequest(stage);
  const request = async (data: unknown, batch?: number) => {
    const userPrompt = JSON.stringify(data);
    const send = async (feedback = "") => {
      const raw = await ask({ ...bundle, userPrompt: userPrompt + feedback, images, jsonObject, fetchImpl });
      return Object.assign({}, ...Object.values(outputs), raw) as Row;
    };
    const check = (row: Row, final: boolean) => validate?.(row, final, batch);
    if (quality) return validatedTask(scope, bundle.schemaName, quality, send, check);
    const row = await send();
    check(row, true);
    return row;
  };
  const run = async () => {
    if (!options.batches) return request(payload);
    const { inputs, arrayKey } = options.batches;
    const rows: unknown[] = [];
    for (const [index, input] of inputs.entries()) {
      const raw = await request({ ...payload as Row, input }, index);
      rows.push(...raw[arrayKey] as unknown[]);
    }
    return { [arrayKey]: rows };
  };
  const raw = await (stage.runLimited ? stage.runLimited(run) : run());
  const slices = splitBundleOutput(missing, raw);
  for (const [id, slice] of Object.entries(slices)) {
    const path = paths.get(id);
    if (path && complete?.(id, slice) !== false) writeJson(path, slice, readonlyRoots);
  }
  return validate && Object.keys(outputs).length ? splitBundleOutput(capabilities, raw) : { ...outputs, ...slices };
}
