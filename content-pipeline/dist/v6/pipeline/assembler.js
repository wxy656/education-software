import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { outputPath } from "../../output-path.js";
import { validatedTask } from "../step1-validator.js";
import { optionalJson, writeJson } from "../io.js";
import { mediaFingerprint } from "../media-render.js";
import { semanticHash, stageRequest } from "../semantic-cache.js";
const closed = { additionalProperties: false };
export function assembleLlmBundle(capabilities, { ctx = {}, baseSystemPrompt = "Return only JSON matching the requested fields. Preserve input IDs.", schemaName, } = {}) {
    const ids = capabilities.map(c => c.id);
    const sections = capabilities.map(({ promptFragment }, i) => `${i + 1}. ${typeof promptFragment === "function" ? promptFragment(ctx) : promptFragment}`);
    const fields = Object.assign({}, ...capabilities.map(c => c.schemaFields));
    const { mergeMode, arrayKey, recordKey } = capabilities[0];
    const schema = mergeMode === "record_array"
        ? Type.Object({ [arrayKey]: Type.Array(Type.Object({
                [recordKey]: recordKey === "pageNumber" ? Type.Integer() : Type.String({ minLength: 1 }), ...fields,
            }, closed)) }, closed)
        : Type.Object(fields, closed);
    return {
        schemaName: schemaName ?? (ids.length === 1 ? ids[0] : "bundle_" + ids.join("__")).slice(0, 64),
        systemPrompt: [baseSystemPrompt, ...sections].join("\n"), schema,
    };
}
export function splitBundleOutput(capabilities, rawResult) {
    const raw = rawResult;
    return Object.fromEntries(capabilities.map(({ id, schemaFields, mergeMode, arrayKey, recordKey }) => {
        const keys = Object.keys(schemaFields);
        const pick = (row) => Object.fromEntries(keys.filter(k => k in row).map(k => [k, row[k]]));
        return [id, mergeMode === "record_array" ? {
                [arrayKey]: raw[arrayKey].map(row => ({ [recordKey]: row[recordKey], ...pick(row) })),
            } : pick(raw)];
    }));
}
export async function runBundledLlmStep(options) {
    const { capabilities, stage, stageName, scope, input, images: suppliedImages, version, taxonomyVersions, force, jsonObject, fetchImpl, validate, quality, complete, inputFor } = options;
    const { cacheDir, llmConfig, readonlyRoots } = stage;
    const fingerprints = suppliedImages && await Promise.all(suppliedImages.map(mediaFingerprint));
    const paths = new Map();
    const outputs = {};
    const missing = capabilities.filter(cap => {
        if (!cacheDir)
            return true;
        const { systemPrompt, schema } = assembleLlmBundle([cap], options);
        const versions = inputFor && cap.taxonomies ? cap.taxonomies.map(key => taxonomyVersions?.[key]) : taxonomyVersions;
        const evidence = inputFor ? [inputFor([cap], {}), options.cacheContext] : input;
        const common = semanticHash([stageName, version, versions, llmConfig?.model, llmConfig?.baseUrl, evidence, suppliedImages, fingerprints]);
        const hash = semanticHash([common, systemPrompt, schema]);
        const path = outputPath(join(cacheDir, "atomic", cap.id, encodeURIComponent(scope) + "-" + hash + ".json"), readonlyRoots);
        paths.set(cap.id, path);
        const cached = force ? undefined : optionalJson(path);
        if (!Value.Check(schema, cached) || complete?.(cap.id, cached) === false)
            return true;
        outputs[cap.id] = cached;
        return false;
    });
    if (!missing.length) {
        validate?.(Object.assign({}, ...Object.values(outputs)), true);
        return outputs;
    }
    const bundle = assembleLlmBundle(missing, options);
    const images = suppliedImages ?? await options.renderImages?.();
    const userPrompt = JSON.stringify(inputFor ? inputFor(missing, outputs) : input);
    const ask = stageRequest(stage);
    const send = async (feedback = "") => {
        const raw = await ask({ ...bundle, userPrompt: userPrompt + feedback, images, jsonObject, fetchImpl });
        return Object.assign({}, ...Object.values(outputs), raw);
    };
    const check = (row, final) => validate?.(row, final);
    const run = async () => {
        if (quality)
            return validatedTask(scope, bundle.schemaName, quality, send, check);
        const row = await send();
        check(row, true);
        return row;
    };
    const raw = await (stage.runLimited ? stage.runLimited(run) : run());
    const slices = splitBundleOutput(missing, raw);
    for (const [id, slice] of Object.entries(slices)) {
        const path = paths.get(id);
        if (path && complete?.(id, slice) !== false)
            writeJson(path, slice, readonlyRoots);
    }
    return { ...outputs, ...slices };
}
