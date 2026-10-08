import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { Ajv2020 } from 'ajv/dist/2020.js';

function createValidator(schema) {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  ajv.addFormat('date-time', {
    type: 'string',
    validate(value) {
      return (
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
        && !Number.isNaN(Date.parse(value))
      );
    },
  });
  return ajv.compile(schema);
}

function validationMessage(validate) {
  return (validate.errors || [])
    .map(error => `${error.instancePath || '/'} ${error.message}`)
    .join('; ');
}

async function readJson(filePath, label) {
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    throw new Error(`${label} cannot be read`, { cause: error });
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON`, { cause: error });
  }
}

function assertCourseReferences(coursePackage, entry) {
  if (coursePackage.course.courseId !== entry.courseId) {
    throw new Error(`Course catalog entry ${entry.courseId} does not match its Course Package`);
  }
  if (coursePackage.course.title !== entry.title) {
    throw new Error(`Course catalog entry ${entry.courseId} has a stale title`);
  }
  const lessons = new Map(coursePackage.lessons.map(lesson => [lesson.lessonId, lesson]));
  const concepts = new Set(coursePackage.concepts.map(concept => concept.conceptId));
  const segments = new Set(coursePackage.mediaSegments.map(segment => segment.mediaSegmentId));
  const materials = new Set(coursePackage.materials.map(material => material.materialId));
  if (
    lessons.size !== coursePackage.lessons.length
    || concepts.size !== coursePackage.concepts.length
    || segments.size !== coursePackage.mediaSegments.length
    || materials.size !== coursePackage.materials.length
  ) {
    throw new Error(`Course Package ${entry.courseId} contains duplicate entity ids`);
  }
  const lesson = lessons.get(entry.lessonId);
  if (!lesson || lesson.courseId !== entry.courseId) {
    throw new Error(`Course catalog entry ${entry.courseId} references a missing lesson`);
  }
  for (const conceptId of lesson.conceptIds) {
    if (!concepts.has(conceptId)) throw new Error(`Lesson references missing concept ${conceptId}`);
  }
  for (const segmentId of lesson.mediaSegmentIds) {
    if (!segments.has(segmentId)) throw new Error(`Lesson references missing segment ${segmentId}`);
  }
  for (const materialId of lesson.materialIds) {
    if (!materials.has(materialId)) throw new Error(`Lesson references missing material ${materialId}`);
  }
  for (const segment of coursePackage.mediaSegments) {
    const cue = segment.questionCue;
    if (cue && (cue.atMs < segment.startMs || cue.atMs > segment.endMs || cue.evidenceStartMs < segment.startMs || cue.evidenceEndMs > segment.endMs || cue.evidenceStartMs >= cue.evidenceEndMs)) {
      throw new Error(`Media segment ${segment.mediaSegmentId} has an invalid question cue`);
    }
    if (!lessons.has(segment.lessonId) || !materials.has(segment.materialId)) {
      throw new Error(`Media segment ${segment.mediaSegmentId} has unresolved references`);
    }
    for (const conceptId of segment.conceptIds) {
      if (!concepts.has(conceptId)) {
        throw new Error(`Media segment ${segment.mediaSegmentId} references missing concept ${conceptId}`);
      }
    }
  }
  for (const concept of coursePackage.concepts) {
    for (const prerequisiteId of concept.prerequisiteConceptIds) {
      if (!concepts.has(prerequisiteId)) {
        throw new Error(`Concept ${concept.conceptId} references missing prerequisite ${prerequisiteId}`);
      }
    }
  }
}

function declaredRefs(coursePackage) {
  const refs = new Set(coursePackage.sources.map(source => source.ref));
  for (const material of coursePackage.materials) {
    refs.add(material.mediaRef);
    refs.add(material.source.ref);
  }
  return refs;
}

export class CourseCatalog {
  #entries;
  #loaded;

  constructor(entries, loaded) {
    this.#entries = entries;
    this.#loaded = loaded;
  }

  static async open({ indexPath, catalogSchemaPath, coursePackageSchemaPath }) {
    const [catalog, catalogSchema, coursePackageSchema] = await Promise.all([
      readJson(indexPath, 'Course catalog'),
      readJson(catalogSchemaPath, 'Course catalog schema'),
      readJson(coursePackageSchemaPath, 'Course Package schema'),
    ]);
    const validateCatalog = createValidator(catalogSchema);
    if (!validateCatalog(catalog)) {
      throw new Error(`Course catalog validation failed: ${validationMessage(validateCatalog)}`);
    }
    const validatePackage = createValidator(coursePackageSchema);
    const entries = new Map();
    const loaded = new Map();
    for (const entry of catalog.courses) {
      if (entries.has(entry.courseId)) {
        throw new Error(`Duplicate Course catalog id: ${entry.courseId}`);
      }
      const bindingRefs = new Set();
      const bindings = new Map();
      for (const binding of entry.bindings) {
        if (bindingRefs.has(binding.ref)) {
          throw new Error(`Duplicate local binding ref: ${binding.ref}`);
        }
        bindingRefs.add(binding.ref);
        const bindingPath = path.isAbsolute(binding.path)
          ? binding.path
          : path.resolve(path.dirname(indexPath), binding.path);
        bindings.set(binding.ref, { ...binding, path: bindingPath });
      }
      const packagePath = path.resolve(path.dirname(indexPath), entry.packagePath);
      const coursePackage = await readJson(packagePath, `Course Package ${entry.courseId}`);
      if (!validatePackage(coursePackage)) {
        throw new Error(
          `Course Package ${entry.courseId} validation failed: ${validationMessage(validatePackage)}`,
        );
      }
      assertCourseReferences(coursePackage, entry);
      const refs = declaredRefs(coursePackage);
      for (const binding of bindings.values()) {
        if (!refs.has(binding.ref)) {
          throw new Error(`Local binding ${binding.ref} is not declared by its Course Package`);
        }
      }
      entries.set(entry.courseId, entry);
      loaded.set(entry.courseId, { coursePackage, bindings });
    }
    return new CourseCatalog(entries, loaded);
  }

  listCourses() {
    return [...this.#entries.values()].map(entry => ({
      courseId: entry.courseId,
      lessonId: entry.lessonId,
      title: entry.title,
    }));
  }

  defaultCourseId(preferredCourseId) {
    if (preferredCourseId && this.#entries.has(preferredCourseId)) return preferredCourseId;
    return this.#entries.keys().next().value;
  }

  loadCourse(courseId) {
    const value = this.#loaded.get(courseId);
    if (!value) throw new Error(`Course ${courseId} was not found in the Course catalog`);
    return value.coursePackage;
  }

  resolveBinding(courseId, ref) {
    const value = this.#loaded.get(courseId);
    if (!value) throw new Error(`Course ${courseId} was not found in the Course catalog`);
    const binding = value.bindings.get(ref);
    if (!binding) throw new Error(`Course ${courseId} has no local binding for ${ref}`);
    return binding.path;
  }

  bindingByKind(courseId, kind, { required = true } = {}) {
    const value = this.#loaded.get(courseId);
    if (!value) throw new Error(`Course ${courseId} was not found in the Course catalog`);
    const matches = [...value.bindings.values()].filter(binding => binding.kind === kind);
    if (matches.length > 1 && ['video', 'transcript', 'handout', 'knowledge'].includes(kind)) {
      throw new Error(`Course ${courseId} has multiple ${kind} bindings`);
    }
    if (matches.length === 0) {
      if (required) throw new Error(`Course ${courseId} has no ${kind} binding`);
      return undefined;
    }
    return matches[0].path;
  }

  async readBoundJson(courseId, kind, { required = true } = {}) {
    const filePath = this.bindingByKind(courseId, kind, { required });
    if (!filePath) return undefined;
    return readJson(filePath, `${kind} binding for ${courseId}`);
  }

  async readMaterialContent(courseId, materialId) {
    const material = this.loadCourse(courseId).materials.find(item => item.materialId === materialId);
    if (!material || !['subtitle', 'handout'].includes(material.kind)) throw new Error('Unsupported teaching material');
    const bytes = await fs.readFile(this.resolveBinding(courseId, material.mediaRef));
    const revision = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (material.source.ref === material.mediaRef && material.source.contentHash && material.source.contentHash !== revision) {
      throw new Error('Teaching material content no longer matches the Course Package');
    }
    return { ref: material.mediaRef, revision, content: JSON.parse(bytes.toString('utf8')) };
  }
}
