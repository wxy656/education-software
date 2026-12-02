import path from 'node:path';
import { asRecord } from '@education-software/contracts';
import { isFile, jsonText, readJson, withWriteLock } from './io.js';
import {
  migrateCourseOutput, readCourseManifest, writeCourseCatalog, type CourseProfileOptions,
} from './package.js';
import { loadCorrections, prepareTranscript, readTranscript, transcriptContext } from './transcript.js';

export { processCloudCourses, type CloudPipelineOptions } from './cloud-pipeline.js';

export async function processExistingCourse(options: {
  directory: string;
  indexFile: string;
  normalize?: boolean;
  correctionsFile?: string;
  profile?: CourseProfileOptions;
}) {
  const { directory, indexFile } = options;
  return withWriteLock(path.join(directory, '.course-processing.lock'), async () => {
    const manifest = await readCourseManifest(directory);
    let updates;
    if (options.normalize) {
      const markdown = manifest.files?.transcript === 'transcript.md' || await isFile(path.join(directory, 'transcript.md'));
      const { transcript, files } = prepareTranscript(
        await readTranscript(directory), await loadCorrections(options.correctionsFile), markdown,
      );
      const context = asRecord(await readJson(path.join(directory, 'course_context.json'), true));
      if (context) files['course_context.json'] = jsonText({ ...context, transcript: transcriptContext(transcript) });
      updates = files;
    }
    const course = await migrateCourseOutput(directory, manifest, options.profile, updates);
    await writeCourseCatalog(indexFile, [course]);
    return course;
  });
}
