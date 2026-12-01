import { spawn } from "node:child_process";

import type {
  ASREvaluationProvider,
  ASREvaluationRequest,
  ASRProviderSampleResult,
  ExternalCommandProviderConfig,
  ImportedASRResultSet,
} from "./types.js";
import { validateProviderOutput } from "./validation.js";

export class ImportedResultsProvider implements ASREvaluationProvider {
  readonly providerId: string;
  readonly modelRef: string;
  readonly datasetId: string;
  readonly #results: Map<string, ASRProviderSampleResult>;

  constructor(resultSet: ImportedASRResultSet) {
    this.providerId = resultSet.providerId;
    this.modelRef = resultSet.modelRef;
    this.datasetId = resultSet.datasetId;
    this.#results = new Map(
      resultSet.results.map(({ sampleId, ...result }) => [sampleId, result]),
    );
  }

  async transcribe(
    request: ASREvaluationRequest,
    options: { signal: AbortSignal },
  ): Promise<ASRProviderSampleResult> {
    if (options.signal.aborted) return { status: "failed", errorCode: "cancelled" };
    return this.#results.get(request.sampleId) ?? {
      status: "failed",
      errorCode: "missing_result",
    };
  }
}

function replaceArgumentTemplate(
  value: string,
  request: ASREvaluationRequest,
): string {
  const replacements: Record<string, string> = {
    "{sampleId}": request.sampleId,
    "{mode}": request.mode,
    "{audioRef}": request.audioRef,
    "{audioPath}": request.audioPath,
    "{language}": request.language,
    "{keywordsJson}": JSON.stringify(request.keywords),
  };
  let result = value;
  for (const [placeholder, replacement] of Object.entries(replacements)) {
    result = result.replaceAll(placeholder, replacement);
  }
  return result;
}

export class ExternalCommandASRProvider implements ASREvaluationProvider {
  readonly providerId: string;
  readonly modelRef: string;
  readonly #config: ExternalCommandProviderConfig;

  constructor(config: ExternalCommandProviderConfig) {
    this.providerId = config.providerId;
    this.modelRef = config.modelRef;
    this.#config = config;
  }

  transcribe(
    request: ASREvaluationRequest,
    options: { signal: AbortSignal },
  ): Promise<ASRProviderSampleResult> {
    if (options.signal.aborted) {
      return Promise.resolve({ status: "failed", errorCode: "cancelled" });
    }
    return new Promise((resolve) => {
      const child = spawn(
        this.#config.command,
        this.#config.args.map((argument) => replaceArgumentTemplate(argument, request)),
        { stdio: ["ignore", "pipe", "ignore"], signal: options.signal },
      );
      let stdout = "";
      let settled = false;
      const timeout = setTimeout(() => {
        child.kill();
        finish({ status: "failed", errorCode: "timed_out" });
      }, this.#config.timeoutMs ?? 120_000);
      const finish = (result: ASRProviderSampleResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        finish({
          status: "failed",
          errorCode:
            error.name === "AbortError"
              ? "cancelled"
              : error.code === "ENOENT"
                ? "command_unavailable"
                : "command_failed",
        });
      });
      child.on("close", (code) => {
        if (settled) return;
        if (code !== 0) {
          finish({ status: "failed", errorCode: "command_failed" });
          return;
        }
        try {
          finish(validateProviderOutput(JSON.parse(stdout)));
        } catch {
          finish({ status: "failed", errorCode: "invalid_provider_output" });
        }
      });
    });
  }
}
