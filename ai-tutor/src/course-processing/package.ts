import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  asRecord, CONTRACT_SCHEMA_VERSION, courseReferenceErrors, createEntityId, validateContract,
  type CoursePackage, type EntityPrefix,
} from '@education-software/contracts';
import { isFile, isoNow, jsonText, readJson, readOptional, replaceFile, secondsToMs, withWriteLock, writeJson } from './io.js';
import { CONFIGURED_CORRECTIONS } from './transcript.js';

export const COURSE_PACKAGE_FILE = 'course-package.v1.json';
export const IDENTITY_FILE = 'course-package.identity.v1.json';
const ASR_TRANSCRIPT_FILE = 'asr-transcript.v1.json';
const ASR_REVIEW_FILE = 'asr-review.v1.json';
export const HANDOUT_FILE = 'handout_ocr.json';
export const KNOWLEDGE_FILE = 'knowledge_points.json';
export const OVERVIEW_FILE = 'knowledge_points.generated.json';

export interface CourseManifest {
  lesson?: string;
  sources: { videos?: { path: string }[]; pdfs?: { path: string }[] };
  files?: { transcript?: string; asr_transcript?: string | null; handout_data?: string };
}

export interface CourseProfileOptions {
  subject?: string;
  level?: string;
  language?: string;
}

interface Identity {
  schemaVersion: typeof CONTRACT_SCHEMA_VERSION;
  courseId: string;
  lessonId: string;
  materials: Record<string, string>;
  concepts: Record<string, string>;
  segments: Record<string, string>;
}

type Source = CoursePackage['sources'][number];
type MediaSegment = CoursePackage['mediaSegments'][number];
interface Binding {
  ref: string;
  kind: 'video' | 'source_material' | 'knowledge' | 'transcript' | 'asr_transcript' | 'asr_review' | 'handout';
  path: string;
}
interface CatalogEntry {
  courseId: string;
  lessonId: string;
  title: string;
  packagePath: string;
  bindings: Binding[];
}
export type MigratedCourse = Omit<CatalogEntry, 'packagePath'> & { packageFile: string };

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function artifactSource(kind: Source['kind'], ref: string, revision: string, bytes: string | Buffer): Source {
  return { kind, ref, revision, contentHash: `sha256:${sha256(bytes)}` };
}

function parseTimeMs(value: unknown) {
  if (typeof value === 'number') return secondsToMs(value);
  const parts = typeof value === 'string' ? value.trim().split(':') : [];
  if (parts.length < 2 || parts.length > 3 || parts.some(part => !part.trim() || !Number.isFinite(Number(part)))) {
    throw new Error(`Invalid course timestamp: ${String(value)}`);
  }
  return secondsToMs(parts.reduce((seconds, part) => seconds * 60 + Number(part), 0));
}

function stableId(ids: Record<string, string>, key: string, prefix: EntityPrefix) {
  return ids[key] ||= createEntityId(prefix);
}

async function readIdentity(file: string): Promise<Identity> {
  const identity = await readJson(file, true);
  if (identity == null) {
    return {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      courseId: createEntityId('course'), lessonId: createEntityId('lesson'),
      materials: {}, concepts: {}, segments: {},
    };
  }
  const record = asRecord(identity);
  if (typeof record?.courseId !== 'string' || typeof record.lessonId !== 'string' ||
      !asRecord(record.materials) || !asRecord(record.concepts) || !asRecord(record.segments)) {
    throw new Error(`Invalid Course Package identity file: ${file}`);
  }
  return identity as Identity;
}

export async function readCourseManifest(outputDir: string): Promise<CourseManifest> {
  const file = path.join(outputDir, 'manifest.json');
  const manifest = await readJson(file);
  if (!asRecord(asRecord(manifest)?.sources)) throw new Error(`Invalid course manifest: ${file}`);
  return manifest as CourseManifest;
}

function preserveOriginalTranscript(data: Record<string, unknown> | undefined): string | undefined {
  if (!Array.isArray(data?.segments)) return;
  let changed = false;
  for (const item of data.segments) {
    const segment = asRecord(item);
    if (segment && !Object.hasOwn(segment, 'original_text')) {
      segment.original_text = Object.hasOwn(segment, 'text') ? segment.text : '';
      changed = true;
    }
  }
  if (changed) {
    data.original_text_migration = 'preserved_available_text_before_course_package_v1';
    return jsonText(data);
  }
}

function knowledgePoints(knowledge: unknown, file: string) {
  const points = asRecord(knowledge)?.knowledge_points;
  if (!Array.isArray(points) || !points.length) {
    throw new Error(`Course knowledge file must contain nonempty knowledge_points: ${file}`);
  }
  const seen = new Set<string>();
  return points.map((item, index) => {
    const point = asRecord(item);
    if (!point) throw new Error(`Knowledge point ${index + 1} must be an object`);
    const id = String(point.id || `point-${index + 1}`).trim();
    const title = String(point.title || '').trim();
    if (!title) throw new Error(`Knowledge point ${id} has no title`);
    if (seen.has(id)) throw new Error(`Duplicate legacy knowledge point id: ${id}`);
    seen.add(id);
    const startMs = parseTimeMs(point.video_start);
    const endMs = parseTimeMs(point.video_end);
    if (endMs <= startMs) throw new Error(`Knowledge point ${id} has an invalid time range`);
    const prerequisites = Array.isArray(point.prerequisites) ? point.prerequisites.map(value => String(value).trim()) : [];
    const objective = String(point.learning_goal || title).trim();
    let questionCue: MediaSegment['questionCue'];
    if (point.question_cue != null) {
      const cue = asRecord(point.question_cue);
      const keys = ['atMs', 'question', 'reason', 'evidenceStartMs', 'evidenceEndMs', 'quote'];
      if (!cue || Object.keys(cue).length !== keys.length || keys.some(key => !Object.hasOwn(cue, key)) ||
          [cue.question, cue.reason, cue.quote].some(value => typeof value !== 'string' || !value.trim())) {
        throw new Error(`Invalid question_cue for ${id}`);
      }
      questionCue = cue as MediaSegment['questionCue'];
    }
    return { id, title, objective, prerequisites, startMs, endMs, questionCue };
  });
}

export async function migrateCourseOutput(
  directory: string,
  manifest: CourseManifest,
  options: CourseProfileOptions = {},
  updates: Record<string, string> = {},
): Promise<MigratedCourse> {
  const outputDir = await realpath(directory);
  const packageFile = path.join(outputDir, COURSE_PACKAGE_FILE);
  const identityFile = path.join(outputDir, IDENTITY_FILE);
  const readArtifact = async (name: string) => updates[name] ?? await readOptional(path.join(outputDir, name));
  const reviewed = await readArtifact(KNOWLEDGE_FILE);
  const knowledgeFile = path.join(outputDir, reviewed ? KNOWLEDGE_FILE : OVERVIEW_FILE);
  const knowledgeBytes = reviewed ?? await readArtifact(OVERVIEW_FILE);
  if (knowledgeBytes === undefined) throw new Error(`Missing course knowledge in ${outputDir}. Supply a reviewed knowledge seed or a timed transcript.`);
  const knowledge: unknown = JSON.parse(knowledgeBytes.toString());
  const points = knowledgePoints(knowledge, knowledgeFile);
  const videoPath = manifest.sources.videos?.[0]?.path;
  if (!videoPath) throw new Error(`Course output has no video source binding: ${outputDir}`);

  const identity = await readIdentity(identityFile);
  const { courseId, lessonId } = identity;
  const lessonName = manifest.lesson || path.basename(outputDir);
  const title = String(asRecord(knowledge)?.lesson || lessonName);
  const existingProfile = asRecord(asRecord(asRecord(await readJson(packageFile, true))?.course)?.profile);
  const subject = options.subject === 'unspecified' ? undefined : options.subject;
  const language = options.language === 'und' ? undefined : options.language;
  const level = options.level || existingProfile?.level;
  const profile = {
    subject: String(subject || existingProfile?.subject || 'unspecified'),
    primaryLanguage: String(language || existingProfile?.primaryLanguage || 'und'),
    tags: [],
    ...(level ? { level: String(level) } : {}),
  };

  const videoSource: Source = { kind: 'video', ref: `course-source://${courseId}/video/original` };
  const videoRef = `course-media://${courseId}/video/main`;
  const artifactRef = `course-artifact://${courseId}`;
  const knowledgeRef = `${artifactRef}/knowledge/${reviewed ? 'reviewed' : 'overview'}`;
  const knowledgeSource = reviewed
    ? artifactSource('manual_annotation', knowledgeRef, 'reviewed', knowledgeBytes)
    : artifactSource('outline', knowledgeRef, 'transcript-overview', knowledgeBytes);
  const sources = [videoSource, knowledgeSource];
  const videoMaterialId = stableId(identity.materials, 'video', 'material');
  const materials: CoursePackage['materials'] = [
    { materialId: videoMaterialId, title: `${lessonName} video`, kind: 'video', mediaRef: videoRef, source: videoSource },
  ];
  const bindings: Binding[] = [
    { ref: videoRef, kind: 'video', path: path.resolve(videoPath) },
    { ref: videoSource.ref, kind: 'source_material', path: path.resolve(videoPath) },
    { ref: knowledgeRef, kind: 'knowledge', path: knowledgeFile },
  ];

  const transcriptFile = path.join(outputDir, 'transcript.json');
  const transcriptBytes = await readArtifact('transcript.json');
  let transcriptRef: string | undefined;
  if (transcriptBytes) {
    const rawRef = `${artifactRef}/transcript/raw`;
    const asrFile = path.join(outputDir, ASR_TRANSCRIPT_FILE);
    const asrBytes = manifest.files?.asr_transcript !== null ? await readOptional(asrFile) : undefined;
    const transcript = asRecord(JSON.parse(transcriptBytes.toString()));
    const corrected = transcript?.text_normalization === CONFIGURED_CORRECTIONS;
    const updatedTranscript = preserveOriginalTranscript(transcript);
    if (updatedTranscript) updates['transcript.json'] = updatedTranscript;
    const rawSource = artifactSource('subtitle', rawRef,
      asrBytes && !corrected ? 'asr-v1-compatibility-projection' : 'raw-and-normalized', updatedTranscript ?? transcriptBytes);
    sources.push(rawSource);
    bindings.push({ ref: rawRef, kind: 'transcript', path: transcriptFile });
    let transcriptSource = rawSource;
    if (asrBytes) {
      const asrSource = artifactSource('subtitle', `${artifactRef}/transcript/asr-v1`, 'asr-transcript-v1', asrBytes);
      sources.push(asrSource);
      bindings.push({ ref: asrSource.ref, kind: 'asr_transcript', path: asrFile });
      if (!corrected) transcriptSource = asrSource;
    }
    if (manifest.files?.asr_transcript !== null) {
      const reviewFile = path.join(outputDir, ASR_REVIEW_FILE);
      const reviewBytes = await readOptional(reviewFile);
      if (reviewBytes) {
        const reviewSource = artifactSource('manual_annotation', `${artifactRef}/transcript/review-v1`, 'editable-review-v1', reviewBytes);
        sources.push(reviewSource);
        bindings.push({ ref: reviewSource.ref, kind: 'asr_review', path: reviewFile });
      }
    }
    transcriptRef = transcriptSource.ref;
    materials.push({
      materialId: stableId(identity.materials, 'transcript', 'material'), title: `${lessonName} transcript`,
      kind: 'subtitle', mediaRef: transcriptRef, source: transcriptSource,
    });
  }

  const handoutPath = manifest.sources.pdfs?.[0]?.path;
  const handoutName = manifest.files?.handout_data === HANDOUT_FILE ? HANDOUT_FILE : 'handout.json';
  const handoutFile = path.join(outputDir, handoutName);
  if (handoutPath && (Object.hasOwn(updates, handoutName) || await isFile(handoutFile))) {
    const handoutRef = `${artifactRef}/handout/ocr`;
    const handoutSource: Source = { kind: 'handout', ref: `course-source://${courseId}/handout/original` };
    sources.push(handoutSource);
    materials.push({
      materialId: stableId(identity.materials, 'handout', 'material'), title: `${lessonName} handout`,
      kind: 'handout', mediaRef: handoutRef, source: handoutSource,
    });
    bindings.push({ ref: handoutRef, kind: 'handout', path: handoutFile },
      { ref: handoutSource.ref, kind: 'source_material', path: path.resolve(handoutPath) });
  }

  const concepts: CoursePackage['concepts'] = [];
  const lookup = new Map<string, string>();
  const lessonConceptIds = points.map(point => {
    const id = stableId(identity.concepts, `knowledge:${point.id}`, 'concept');
    lookup.set(point.id, id);
    lookup.set(point.title, id);
    return id;
  });
  for (const prerequisite of points.flatMap(point => point.prerequisites)) {
    if (!prerequisite || lookup.has(prerequisite)) continue;
    const conceptId = stableId(identity.concepts, `prerequisite:${sha256(prerequisite)}`, 'concept');
    lookup.set(prerequisite, conceptId);
    concepts.push({
      conceptId, title: prerequisite, description: 'Prerequisite knowledge retained from the reviewed course data.',
      learningObjectives: [`Recall prerequisite knowledge: ${prerequisite}`], prerequisiteConceptIds: [], sourceRefs: [knowledgeRef],
    });
  }
  const mediaSegments = points.map(({ id, title, objective, prerequisites, startMs, endMs, questionCue }, index): MediaSegment => {
    const conceptId = lessonConceptIds[index]!;
    concepts.push({
      conceptId, title, description: objective, learningObjectives: [objective],
      prerequisiteConceptIds: [...new Set(prerequisites.flatMap(value => lookup.get(value) ?? []))],
      sourceRefs: [knowledgeRef],
    });
    return {
      mediaSegmentId: stableId(identity.segments, `knowledge:${id}`, 'segment'),
      lessonId, materialId: videoMaterialId, startMs, endMs, conceptIds: [conceptId],
      transcriptRefs: transcriptRef ? [`${transcriptRef}#range=${startMs}-${endMs}`] : [],
      ...(questionCue ? { questionCue } : {}),
    };
  });
  const coursePackage: CoursePackage = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    course: { courseId, title, profile },
    lessons: [{
      lessonId, courseId, title, order: 0, conceptIds: lessonConceptIds,
      mediaSegmentIds: mediaSegments.map(item => item.mediaSegmentId), materialIds: materials.map(item => item.materialId),
    }],
    concepts, mediaSegments, materials, generatedAt: isoNow(), sources,
  };
  const validation = validateContract('coursePackage', coursePackage);
  const errors = validation.ok ? courseReferenceErrors(coursePackage) : validation.errors;
  if (errors.length) throw new Error(`Invalid Course Package for ${outputDir}: ${errors.join('; ')}`);
  await writeJson(identityFile, identity);
  for (const [name, contents] of Object.entries(updates)) {
    await replaceFile(path.join(outputDir, name), contents);
  }
  await writeJson(packageFile, coursePackage);
  return { courseId, lessonId, title, packageFile, bindings };
}

export async function writeCourseCatalog(indexFile: string, courses: MigratedCourse[]) {
  const indexDir = path.dirname(path.resolve(indexFile));
  await mkdir(indexDir, { recursive: true });
  return withWriteLock(`${indexFile}.lock`, async () => {
    const existing = asRecord(await readJson(indexFile, true));
    const entries = new Map<string, CatalogEntry>();
    if (existing?.schemaVersion === CONTRACT_SCHEMA_VERSION && Array.isArray(existing.courses)) {
      for (const item of existing.courses) {
        const entry = asRecord(item);
        if (typeof entry?.courseId === 'string' && typeof entry.title === 'string' && typeof entry.packagePath === 'string' &&
            await isFile(path.resolve(indexDir, entry.packagePath))) {
          entries.set(entry.courseId, item as CatalogEntry);
        }
      }
    }
    for (const { packageFile, ...course } of courses) {
      entries.set(course.courseId, { ...course, packagePath: path.relative(indexDir, packageFile).split(path.sep).join('/') });
    }
    const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    const catalog = {
      schemaVersion: CONTRACT_SCHEMA_VERSION, generatedAt: isoNow(),
      courses: [...entries.values()].sort((a, b) => compare(a.title, b.title) || compare(a.courseId, b.courseId)),
    };
    await writeJson(indexFile, catalog);
    return catalog;
  });
}
