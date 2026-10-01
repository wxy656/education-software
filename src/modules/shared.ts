export type ModuleFailureCode =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "unavailable"
  | "cancelled"
  | "internal_error";

export interface ModuleFailure {
  code: ModuleFailureCode;
  message: string;
  recoverable: boolean;
  details?: Record<string, unknown>;
}

export type ModuleResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ModuleFailure };

export interface InvocationOptions {
  signal?: AbortSignal;
  onTextDelta?: (text: string) => void;
  onStreamReset?: () => void;
}

export interface LogicalSourceInput {
  kind: "video" | "audio" | "subtitle" | "handout" | "outline";
  ref: string;
  revision?: string;
}
