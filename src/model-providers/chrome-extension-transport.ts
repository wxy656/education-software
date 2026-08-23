import type { ExtensionBridgeTransport } from "./extension-bridge-provider.js";

export interface ChromeRuntimeLastError {
  message?: string;
}

export interface ChromeExternalRuntime {
  lastError?: ChromeRuntimeLastError;
  sendMessage(
    extensionId: string,
    message: unknown,
    callback: (response: unknown) => void,
  ): void;
}

function abortError(): Error {
  const error = new Error("Extension Bridge request was cancelled");
  error.name = "AbortError";
  return error;
}

export class ChromeExtensionRuntimeTransport
  implements ExtensionBridgeTransport
{
  readonly #runtime: ChromeExternalRuntime;
  readonly #extensionId: string;

  constructor(options: {
    runtime: ChromeExternalRuntime;
    extensionId: string;
  }) {
    if (!/^[a-p]{32}$/.test(options.extensionId)) {
      throw new Error("Chrome extensionId must contain 32 letters from a to p");
    }
    this.#runtime = options.runtime;
    this.#extensionId = options.extensionId;
  }

  send(
    message: unknown,
    options: { signal: AbortSignal },
  ): Promise<unknown> {
    if (options.signal.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        reject(abortError());
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      try {
        this.#runtime.sendMessage(this.#extensionId, message, (response) => {
          if (settled) return;
          settled = true;
          options.signal.removeEventListener("abort", onAbort);
          const runtimeError = this.#runtime.lastError;
          if (runtimeError !== undefined) {
            reject(new Error(runtimeError.message ?? "Chrome runtime error"));
            return;
          }
          resolve(response);
        });
      } catch (error) {
        settled = true;
        options.signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    });
  }
}
