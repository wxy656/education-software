export type LocalDataErrorCode =
  | "invalid_data"
  | "not_found"
  | "conflict"
  | "integrity_error"
  | "database_closed";

export class LocalDataError extends Error {
  readonly code: LocalDataErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: LocalDataErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LocalDataError";
    this.code = code;
    if (details) this.details = details;
  }
}
