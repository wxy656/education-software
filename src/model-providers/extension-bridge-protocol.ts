import type {
  ModelProviderRequest,
  ModelProviderResult,
} from "../ai-harness/index.js";

export const EXTENSION_BRIDGE_PROTOCOL_VERSION = "1.0.0";

export interface ExtensionBridgeInvokeRequest {
  protocolVersion: typeof EXTENSION_BRIDGE_PROTOCOL_VERSION;
  kind: "model.invoke";
  requestId: string;
  request: ModelProviderRequest;
}

export interface ExtensionBridgeInvokeResponse {
  protocolVersion: typeof EXTENSION_BRIDGE_PROTOCOL_VERSION;
  kind: "model.result";
  requestId: string;
  result: ModelProviderResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
): boolean {
  const allowed = new Set(allowedKeys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isJSONValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  let valid: boolean;
  if (Array.isArray(value)) {
    valid = value.every((item) => isJSONValue(item, ancestors));
  } else if (Object.getPrototypeOf(value) !== Object.prototype) {
    valid = false;
  } else {
    valid = Object.values(value).every((item) =>
      isJSONValue(item, ancestors),
    );
  }
  ancestors.delete(value);
  return valid;
}

export function isJSONSerializable(value: unknown): boolean {
  return isJSONValue(value);
}

function isModelProviderRequest(value: unknown): value is ModelProviderRequest {
  const taskTypes = new Set([
    "session_planning",
    "in_session_question",
    "answer_review",
    "practice_generation",
    "evidence_proposal",
    "session_summary",
  ]);
  const capabilities = new Set([
    "text_generation",
    "structured_output",
    "multimodal_input",
  ]);
  const sectionNames = new Set([
    "course_facts",
    "learner_snapshot",
    "tutor_policy",
    "session_plan",
    "live_input",
  ]);
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "taskType",
      "instructions",
      "requiredCapabilities",
      "outputMode",
      "context",
      "inputRefs",
      "tools",
    ]) &&
    typeof value.taskType === "string" &&
    taskTypes.has(value.taskType) &&
    Array.isArray(value.instructions) &&
    value.instructions.every((item) => typeof item === "string") &&
    Array.isArray(value.requiredCapabilities) &&
    value.requiredCapabilities.every(
      (item) => typeof item === "string" && capabilities.has(item),
    ) &&
    (value.outputMode === "text" || value.outputMode === "structured") &&
    Array.isArray(value.context) &&
    value.context.every(
      (item) =>
        isRecord(item) &&
        hasExactKeys(item, ["name", "value"]) &&
        "value" in item &&
        typeof item.name === "string" &&
        sectionNames.has(item.name),
    ) &&
    Array.isArray(value.inputRefs) &&
    value.inputRefs.every((item) => typeof item === "string") &&
    Array.isArray(value.tools) &&
    value.tools.every(
      (item) =>
        isRecord(item) &&
        hasExactKeys(item, ["name", "description", "inputFields"]) &&
        typeof item.name === "string" &&
        typeof item.description === "string" &&
        Array.isArray(item.inputFields) &&
        item.inputFields.every((field) => typeof field === "string"),
    ) &&
    isJSONSerializable(value)
  );
}

function isModelProviderResult(value: unknown): value is ModelProviderResult {
  if (!isRecord(value) || typeof value.ok !== "boolean") return false;
  if (value.ok) {
    return (
      hasExactKeys(value, ["ok", "output"]) &&
      "output" in value &&
      isJSONSerializable(value.output)
    );
  }
  return (
    hasExactKeys(value, ["ok", "code", "message", "recoverable"]) &&
    typeof value.code === "string" &&
    value.code.length > 0 &&
    typeof value.message === "string" &&
    value.message.length > 0 &&
    typeof value.recoverable === "boolean"
  );
}

export function isExtensionBridgeInvokeRequest(
  value: unknown,
): value is ExtensionBridgeInvokeRequest {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "protocolVersion",
      "kind",
      "requestId",
      "request",
    ]) &&
    value.protocolVersion === EXTENSION_BRIDGE_PROTOCOL_VERSION &&
    value.kind === "model.invoke" &&
    typeof value.requestId === "string" &&
    value.requestId.length > 0 &&
    isModelProviderRequest(value.request)
  );
}

export function isExtensionBridgeInvokeResponse(
  value: unknown,
): value is ExtensionBridgeInvokeResponse {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "protocolVersion",
      "kind",
      "requestId",
      "result",
    ]) &&
    value.protocolVersion === EXTENSION_BRIDGE_PROTOCOL_VERSION &&
    value.kind === "model.result" &&
    typeof value.requestId === "string" &&
    value.requestId.length > 0 &&
    isModelProviderResult(value.result)
  );
}
