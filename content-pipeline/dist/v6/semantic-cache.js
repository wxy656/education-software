import { createHash } from "node:crypto";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { outputPath } from "../output-path.js";
import { optionalJson, writeJson } from "./io.js";
import { requestOpenAiJson } from "./openai-llm.js";
import { SemanticConfigError } from "./semantic-config.js";
export function semanticHash(value) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function stageRequest({ llmConfig, requestJson }) {
    if (!llmConfig && !requestJson) {
        throw new SemanticConfigError('semanticMode "llm" requires resolved OpenAI configuration. Configure baseUrl, model, and apiKey or explicitly switch semanticMode to "rule".');
    }
    const request = requestJson ?? requestOpenAiJson;
    return async (data) => {
        // An injected requester can run without credentials.
        const config = llmConfig ?? { baseUrl: "", model: "", apiKey: "", timeoutMs: 0 };
        const raw = await request({ ...data, config });
        // JSON-object mode may echo fields from the input outside the requested slice.
        return validateSemanticJson(data.schema, data.jsonObject ? Value.Clean(data.schema, raw) : raw, data.schemaName);
    };
}
export class InvalidSemanticJson extends Error {
}
export function validateSemanticJson(schema, value, context) {
    if (!Value.Check(schema, value)) {
        const error = Value.Errors(schema, value).First();
        throw new InvalidSemanticJson(`${context}: invalid LLM JSON at ${error?.path || "/"} (${error?.message}).`);
    }
    return value;
}
export async function cachedTask(options, stage, scopeId, taskId, promptVersion, taxonomyVersions, input, validate, build) {
    const { readonlyRoots } = options;
    const path = semanticCachePath(options, stage, scopeId, taskId, promptVersion, taxonomyVersions, input);
    if (path) {
        const existing = optionalJson(path);
        if (existing !== undefined) {
            const cached = validate(existing);
            if (cached !== undefined)
                return cached;
        }
    }
    const result = await build();
    if (path)
        writeJson(path, result, readonlyRoots);
    return result;
}
export function semanticCachePath({ cacheDir, llmConfig, readonlyRoots }, stage, scopeId, taskId, promptVersion, taxonomyVersions, input) {
    const hash = semanticHash([stage, taskId, llmConfig?.baseUrl, llmConfig?.model, promptVersion, taxonomyVersions, input]);
    return cacheDir && outputPath(join(cacheDir, stage, encodeURIComponent(scopeId), `${taskId}.${hash}.json`), readonlyRoots);
}
