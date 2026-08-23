import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import {
  ASR_EVALUATION_SCHEMA_VERSION,
  ExternalCommandASRProvider,
  ImportedResultsProvider,
  loadASREvaluationDataset,
  loadExternalCommandProviderConfig,
  loadImportedASRResults,
  runASREvaluation,
  type ASREvaluationProvider,
} from "../src/asr-evaluation/index.js";

interface ParsedArguments {
  command?: string;
  options: Map<string, string | true>;
}

function parseArguments(arguments_: string[]): ParsedArguments {
  const [command, ...tokens] = arguments_;
  const options = new Map<string, string | true>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!token.startsWith("--")) throw new Error(`Unexpected argument: ${token}`);
    const name = token.slice(2);
    const next = tokens[index + 1];
    if (!next || next.startsWith("--")) {
      options.set(name, true);
      continue;
    }
    options.set(name, next);
    index += 1;
  }
  return command ? { command, options } : { options };
}

function option(parsed: ParsedArguments, name: string): string | undefined {
  const value = parsed.options.get(name);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredDirectory(parsed: ParsedArguments): string {
  const configured = option(parsed, "dir") ?? process.env.ASR_EVAL_DATA_DIR;
  if (!configured) {
    throw new Error("Missing --dir and ASR_EVAL_DATA_DIR is not configured");
  }
  return path.resolve(configured);
}

function printUsage(): void {
  process.stdout.write(`ASR evaluation commands:\n\n`);
  process.stdout.write(`  npm run asr:eval -- init [--dir PATH]\n`);
  process.stdout.write(
    `  npm run asr:eval -- run [--dataset PATH] (--results PATH | --provider-config PATH) [--output PATH]\n\n`,
  );
  process.stdout.write(
    `The default dataset is ASR_EVAL_DATA_DIR/dataset.v1.json. Real audio, confirmed text, imported results, and reports must remain outside Git.\n`,
  );
}

async function initialize(parsed: ParsedArguments): Promise<void> {
  const directory = requiredDirectory(parsed);
  await mkdir(directory, { recursive: true });
  await mkdir(path.join(directory, "audio"), { recursive: true });
  await mkdir(path.join(directory, "provider-results"), { recursive: true });
  await mkdir(path.join(directory, "reports"), { recursive: true });
  const templatePath = path.join(directory, "dataset.template.v1.json");
  if (existsSync(templatePath)) {
    throw new Error(`Template already exists: ${templatePath}`);
  }
  await writeFile(
    templatePath,
    `${JSON.stringify(
      {
        schemaVersion: ASR_EVALUATION_SCHEMA_VERSION,
        datasetId: "asr-eval-local-baseline",
        title: "Local human-confirmed ASR baseline",
        samples: [
          {
            sampleId: "course-representative-01",
            mode: "course_batch",
            audioRef: "asr-eval-audio://course-representative-01",
            audioPath: "audio/course-representative-01.wav",
            language: "zh-CN",
            referenceText: "请替换为人工确认的标准文本",
            keywords: ["请替换"],
            criticalNumbers: [],
            tags: ["representative_course", "quiet"],
            referenceTiming: { startMs: 0, endMs: 3000 },
          },
        ],
      },
      null,
      2,
    )}\n`,
    { encoding: "utf8", flag: "wx" },
  );
  process.stdout.write(`ASR evaluation template created at ${templatePath}\n`);
}

async function createProvider(parsed: ParsedArguments): Promise<ASREvaluationProvider> {
  const resultsPath = option(parsed, "results");
  const configPath = option(parsed, "provider-config");
  if (Boolean(resultsPath) === Boolean(configPath)) {
    throw new Error("Run requires exactly one of --results or --provider-config");
  }
  if (resultsPath) {
    return new ImportedResultsProvider(await loadImportedASRResults(resultsPath));
  }
  return new ExternalCommandASRProvider(
    await loadExternalCommandProviderConfig(configPath!),
  );
}

function reportFileName(providerId: string, now: Date): string {
  const timestamp = now.toISOString().replaceAll(":", "-");
  const safeProviderId = providerId.replace(/[^A-Za-z0-9._-]/gu, "_");
  return `${safeProviderId}-${timestamp}.json`;
}

async function run(parsed: ParsedArguments): Promise<void> {
  const configuredDirectory = option(parsed, "dir") ?? process.env.ASR_EVAL_DATA_DIR;
  const datasetPath = path.resolve(
    option(parsed, "dataset") ??
      (configuredDirectory
        ? path.join(configuredDirectory, "dataset.v1.json")
        : "dataset.v1.json"),
  );
  const dataset = await loadASREvaluationDataset(datasetPath);
  const provider = await createProvider(parsed);
  const now = new Date();
  const report = await runASREvaluation(dataset, provider, {
    datasetDirectory: path.dirname(datasetPath),
    now: () => now,
  });
  const outputPath = path.resolve(
    option(parsed, "output") ??
      path.join(
        configuredDirectory ?? path.dirname(datasetPath),
        "reports",
        reportFileName(provider.providerId, now),
      ),
  );
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(
    `ASR evaluation completed: ${report.summary.evaluatedSamples}/${report.summary.totalSamples} samples; report ${outputPath}\n`,
  );
  if (report.summary.failedSamples > 0) process.exitCode = 2;
}

async function main(): Promise<void> {
  if (existsSync(path.resolve(".env"))) process.loadEnvFile(path.resolve(".env"));
  const parsed = parseArguments(process.argv.slice(2));
  if (
    !parsed.command ||
    parsed.command === "help" ||
    parsed.command === "--help" ||
    parsed.options.has("help")
  ) {
    printUsage();
    return;
  }
  if (parsed.command === "init") {
    await initialize(parsed);
    return;
  }
  if (parsed.command === "run") {
    await run(parsed);
    return;
  }
  throw new Error(`Unknown ASR evaluation command: ${parsed.command}`);
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
