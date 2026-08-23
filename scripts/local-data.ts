import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  LocalDataError,
  LocalDataStore,
  restoreLocalDataBackup,
} from "../src/local-data/index.js";

interface ParsedArguments {
  command?: string;
  options: Map<string, string | true>;
}

function parseArguments(arguments_: string[]): ParsedArguments {
  const [command, ...tokens] = arguments_;
  const options = new Map<string, string | true>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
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

function option(
  parsed: ParsedArguments,
  name: string,
  fallback?: string,
): string {
  const value = parsed.options.get(name) ?? fallback;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Missing required --${name} path`);
  }
  return path.resolve(value);
}

function printUsage(): void {
  process.stdout.write(`Local data commands:\n\n`);
  process.stdout.write(`  npm run data -- init [--db PATH]\n`);
  process.stdout.write(`  npm run data -- backup [--db PATH] --to PATH\n`);
  process.stdout.write(
    `  npm run data -- restore [--db PATH] --from PATH --replace\n\n`,
  );
  process.stdout.write(
    `--db defaults to LEARNER_DB_PATH after loading the repository .env file.\n`,
  );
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
  const databasePath = option(parsed, "db", process.env.LEARNER_DB_PATH);

  if (parsed.command === "init") {
    const store = LocalDataStore.open(databasePath);
    const versions = store.appliedMigrations.map(({ version }) => version).join(", ");
    store.close();
    process.stdout.write(`Local data initialized; migrations: ${versions}\n`);
    return;
  }

  if (parsed.command === "backup") {
    const destinationPath = option(parsed, "to");
    if (!existsSync(databasePath)) {
      throw new LocalDataError(
        "not_found",
        `Local database ${databasePath} was not found`,
      );
    }
    const store = LocalDataStore.open(databasePath);
    try {
      await store.backupTo(destinationPath);
    } finally {
      store.close();
    }
    process.stdout.write(`Local data backup created at ${destinationPath}\n`);
    return;
  }

  if (parsed.command === "restore") {
    if (!parsed.options.has("replace")) {
      throw new Error("Restore requires --replace after the application is closed");
    }
    const sourcePath = option(parsed, "from");
    await restoreLocalDataBackup(sourcePath, databasePath, { replace: true });
    process.stdout.write(`Local data restored to ${databasePath}\n`);
    return;
  }

  throw new Error(`Unknown local data command: ${parsed.command}`);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = error instanceof LocalDataError ? `${error.code}: ` : "";
  process.stderr.write(`${prefix}${message}\n`);
  process.exitCode = 1;
}
