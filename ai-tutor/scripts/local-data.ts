import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { exportWeakConceptsPracticeBank } from "@education-software/learner-engine";

import { CourseCatalog } from "../src/course-catalog/catalog.js";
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
    `  npm run data -- restore [--db PATH] --from PATH --replace\n`,
  );
  process.stdout.write(
    `  npm run data -- import-practice [--db PATH] --from PATH [--course-index PATH] [--course-id ID]\n` +
    `  npm run data -- export-practice-bank [--db PATH] --to PATH [--course-index PATH] [--course-id ID]\n\n`,
  );
  process.stdout.write(
    `--db defaults to LEARNER_DB_PATH after loading the repository .env file.\n`,
  );
}

async function practiceCourse(parsed: ParsedArguments, store: LocalDataStore) {
  const indexPath = parsed.options.has("course-index") ? option(parsed, "course-index")
    : process.env.COURSE_INDEX_FILE ?? path.join(process.env.COURSE_OUTPUT_ROOT || "output/course", "index.json");
  const catalog = parsed.options.has("course-index") || existsSync(indexPath)
    ? await CourseCatalog.open({ indexPath }) : new CourseCatalog();
  const requested = parsed.options.get("course-id");
  if (requested === true) throw new Error("Missing required --course-id value");
  const courseId = requested ?? catalog.defaultCourseId(process.env.COURSE_ID) ?? store.listCoursePackages()[0]?.courseId;
  if (!courseId) return undefined;
  if (catalog.listCourses().some((course) => course.courseId === courseId)) return catalog.loadCourse(courseId);
  const stored = store.readCoursePackage(courseId);
  if (!stored) throw new LocalDataError("not_found", `Course ${courseId} was not found`);
  return stored;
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

  if (parsed.command === "import-practice" || parsed.command === "export-practice-bank") {
    const importing = parsed.command === "import-practice";
    const filePath = option(parsed, importing ? "from" : "to");
    if (filePath === databasePath) throw new Error("The JSON file must differ from the SQLite database");
    const store = LocalDataStore.open(databasePath);
    try {
      const coursePackage = await practiceCourse(parsed, store);
      if (importing) {
        const snapshot: unknown = JSON.parse(await readFile(filePath, "utf8"));
        const summary = store.importPracticeSnapshot(snapshot, { coursePackage, learnerId: process.env.LOCAL_LEARNER_ID });
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      } else {
        if (!coursePackage) throw new LocalDataError("not_found", "A Course Package is required to export a practice bank");
        const learnerModel = store.getOrCreateLocalLearner(process.env.LOCAL_LEARNER_ID, coursePackage.course.profile.primaryLanguage);
        const bank = exportWeakConceptsPracticeBank({ coursePackage, learnerModel, now: new Date().toISOString() });
        await writeFile(filePath, `${JSON.stringify(bank, null, 2)}\n`);
        process.stdout.write(`Practice bank exported to ${filePath}\n`);
      }
    } finally {
      store.close();
    }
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
