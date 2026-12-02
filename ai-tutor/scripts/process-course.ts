import { stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMissing } from '../src/course-processing/io.js';

const usage = `Usage: npm --workspace=ai-tutor run course:process -- [options]

Cloud processing is the default. Configure OPENAI_API_KEY, OPENAI_BASE_URL,
OPENAI_TRANSCRIBE_MODEL and OPENAI_MODEL in ai-tutor/.env or the environment.

  --input PATH                  Scan a directory or use an explicit media file
  --course-dir PATH             Process a single lesson directory
  --output PATH                 Output root (COURSE_OUTPUT_ROOT)
  --index PATH                  Catalog index (COURSE_INDEX_FILE)
  --skip-video                  Skip cloud transcription and reuse existing subtitles
  --skip-pdf                    Skip cloud handout analysis and reuse existing pages
  --asr-preprocess              Use FFmpeg for audio too (COURSE_ASR_PREPROCESS)
  --knowledge-seed PATH         Reviewed knowledge (COURSE_KNOWLEDGE_SEED_FILE)
  --migrate-existing            Publish an existing course output without cloud calls
  --normalize-only              Correct existing subtitles and refresh the package and index
  --package-dir PATH            Output directory for offline modes (COURSE_PACKAGE_DIR)
  --transcript-corrections PATH  Corrections (COURSE_TRANSCRIPT_CORRECTIONS_FILE)
  --course-subject SUBJECT      Course profile subject (COURSE_SUBJECT)
  --course-level LEVEL          Course profile level (COURSE_LEVEL)
  --course-language LOCALE      Course profile language (COURSE_LANGUAGE)
  -h, --help                    Show this help

With no explicit input, the source is COURSE_SCAN_ROOT or the working directory.
`;

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      input: { type: 'string' },
      root: { type: 'string' },
      'course-dir': { type: 'string' },
      output: { type: 'string' },
      index: { type: 'string' },
      'skip-video': { type: 'boolean' },
      'skip-pdf': { type: 'boolean' },
      'asr-preprocess': { type: 'boolean' },
      'knowledge-seed': { type: 'string' },
      'migrate-existing': { type: 'boolean' },
      'normalize-only': { type: 'boolean' },
      'package-dir': { type: 'string' },
      'transcript-corrections': { type: 'string' },
      'course-subject': { type: 'string' },
      'course-level': { type: 'string' },
      'course-language': { type: 'string' },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }

  const scriptRoot = path.dirname(import.meta.dirname);
  const tutorDir = path.basename(scriptRoot) === 'dist' ? path.dirname(scriptRoot) : scriptRoot;
  try {
    process.loadEnvFile(path.join(tutorDir, '.env'));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  const { processCloudCourses, processExistingCourse } = await import('../src/course-processing/index.js');
  const env = process.env;
  const configuredPath = (flag: string | undefined, setting: string | undefined) =>
    flag ? path.resolve(flag) : setting ? path.resolve(tutorDir, setting) : undefined;
  const outputRoot = configuredPath(values.output, env.COURSE_OUTPUT_ROOT);
  const indexFile = configuredPath(values.index, env.COURSE_INDEX_FILE);
  const correctionsFile = configuredPath(values['transcript-corrections'], env.COURSE_TRANSCRIPT_CORRECTIONS_FILE);
  const profile = {
    subject: values['course-subject'] ?? env.COURSE_SUBJECT,
    level: values['course-level'] ?? env.COURSE_LEVEL,
    language: values['course-language'] ?? (env.COURSE_LANGUAGE || env.COURSE_ASR_LANGUAGE),
  };

  if (values['migrate-existing'] || values['normalize-only']) {
    if (values['migrate-existing'] && values['normalize-only']) throw new Error('Choose either --migrate-existing or --normalize-only.');
    const directory = configuredPath(values['package-dir'] ?? values['course-dir'] ?? values.input, env.COURSE_PACKAGE_DIR);
    if (!directory) throw new Error('Set COURSE_PACKAGE_DIR or pass --package-dir for offline processing.');
    const course = await processExistingCourse({
      directory, indexFile: indexFile ?? path.join(outputRoot ?? path.dirname(directory), 'index.json'),
      normalize: values['normalize-only'], correctionsFile, profile,
    });
    console.log(`Published ${course.title}: ${course.packageFile}`);
    return;
  }

  const input = configuredPath(values['course-dir'] ?? values.input ?? values.root, env.COURSE_SCAN_ROOT) ?? process.cwd();
  const output = outputRoot ?? path.join((await stat(input)).isFile() ? path.dirname(input) : input, 'output', 'course');
  const count = await processCloudCourses({
    input, singleCourse: values['course-dir'] !== undefined, outputRoot: output,
    indexFile: indexFile ?? path.join(output, 'index.json'),
    skipVideo: values['skip-video'], skipPdf: values['skip-pdf'], correctionsFile,
    knowledgeSeed: configuredPath(values['knowledge-seed'], env.COURSE_KNOWLEDGE_SEED_FILE), profile,
    apiKey: env.OPENAI_API_KEY, baseUrl: env.OPENAI_BASE_URL, transcribeModel: env.OPENAI_TRANSCRIBE_MODEL,
    model: env.OPENAI_MODEL, asrLanguage: env.COURSE_ASR_LANGUAGE, asrPrompt: env.COURSE_ASR_INITIAL_PROMPT,
    preprocessAudio: values['asr-preprocess'] || /^(1|true|yes)$/i.test(env.COURSE_ASR_PREPROCESS ?? ''),
    ffmpeg: env.FFMPEG_PATH,
  });
  console.log(`Published ${count} course package(s) in ${output}`);
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
