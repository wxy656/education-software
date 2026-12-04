import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import catalogSchema from '../../contracts/course-catalog.schema.json' with { type: 'json' };
import { compileJsonSchema, courseReferenceErrors, validateContract, type CoursePackage } from '@education-software/contracts';

interface CatalogBinding {
  ref: string;
  kind: string;
  path: string;
}

interface CatalogEntry {
  courseId: string;
  lessonId: string;
  title: string;
  packagePath: string;
  bindings: CatalogBinding[];
}

const validateCatalog = compileJsonSchema<{ courses: CatalogEntry[] }>(catalogSchema);

async function readJson(filePath: string, label: string): Promise<unknown> {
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

function declaredRefs(coursePackage: CoursePackage) {
  const refs = new Set(coursePackage.sources.map(source => source.ref));
  for (const material of coursePackage.materials) {
    refs.add(material.mediaRef);
    refs.add(material.source.ref);
  }
  return refs;
}

export class CourseCatalog {
  #courses = new Map<string, { entry: CatalogEntry; coursePackage: CoursePackage; bindings: Map<string, CatalogBinding> }>();

  static async open({ indexPath }: { indexPath: string }) {
    const catalog = await readJson(indexPath, 'Course catalog');
    if (!validateCatalog(catalog)) {
      const details = validateCatalog.errors?.map(error => `${error.instancePath || '/'} ${error.message}`).join('; ');
      throw new Error(`Course catalog validation failed: ${details}`);
    }
    const result = new CourseCatalog();
    for (const entry of catalog.courses) {
      if (result.#courses.has(entry.courseId)) {
        throw new Error(`Duplicate Course catalog id: ${entry.courseId}`);
      }
      const bindings = new Map<string, CatalogBinding>();
      for (const binding of entry.bindings) {
        if (bindings.has(binding.ref)) {
          throw new Error(`Duplicate local binding ref: ${binding.ref}`);
        }
        const bindingPath = path.isAbsolute(binding.path)
          ? binding.path
          : path.resolve(path.dirname(indexPath), binding.path);
        bindings.set(binding.ref, { ...binding, path: bindingPath });
      }
      const packagePath = path.resolve(path.dirname(indexPath), entry.packagePath);
      const input = await readJson(packagePath, `Course Package ${entry.courseId}`);
      const validation = validateContract('coursePackage', input);
      if (!validation.ok) {
        throw new Error(`Course Package ${entry.courseId} validation failed: ${validation.errors.join('; ')}`);
      }
      const coursePackage = input as CoursePackage;
      if (coursePackage.course.courseId !== entry.courseId ||
          !coursePackage.lessons.some(lesson => lesson.lessonId === entry.lessonId)) {
        throw new Error(`Course catalog entry ${entry.courseId} does not match its Course Package or lesson`);
      }
      const referenceErrors = courseReferenceErrors(coursePackage);
      if (referenceErrors.length) throw new Error(`Course Package ${entry.courseId}: ${referenceErrors.join('; ')}`);
      const refs = declaredRefs(coursePackage);
      for (const binding of bindings.values()) {
        if (!refs.has(binding.ref)) {
          throw new Error(`Local binding ${binding.ref} is not declared by its Course Package`);
        }
      }
      result.#courses.set(entry.courseId, { entry, coursePackage, bindings });
    }
    return result;
  }

  async refresh(indexPath: string) {
    const next = await CourseCatalog.open({ indexPath });
    this.#courses = next.#courses;
  }

  listCourses() {
    return [...this.#courses.values()].map(({ entry, coursePackage }) => ({
      courseId: entry.courseId,
      lessonId: entry.lessonId,
      title: coursePackage.course.title,
    }));
  }

  defaultCourseId(preferredCourseId?: string) {
    if (preferredCourseId && this.#courses.has(preferredCourseId)) return preferredCourseId;
    return this.#courses.keys().next().value;
  }

  #get(courseId: string) {
    const value = this.#courses.get(courseId);
    if (!value) throw new Error(`Course ${courseId} was not found in the Course catalog`);
    return value;
  }

  loadCourse(courseId: string) {
    return this.#get(courseId).coursePackage;
  }

  resolveBinding(courseId: string, ref: string) {
    const value = this.#get(courseId);
    const binding = value.bindings.get(ref);
    if (!binding) throw new Error(`Course ${courseId} has no local binding for ${ref}`);
    return binding.path;
  }

  bindingByKind(courseId: string, kind: string, { required = true } = {}) {
    const value = this.#get(courseId);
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

  async readBoundJson(courseId: string, kind: string, { required = true } = {}) {
    const filePath = this.bindingByKind(courseId, kind, { required });
    if (!filePath) return undefined;
    return readJson(filePath, `${kind} binding for ${courseId}`);
  }

  async readMaterialContent(courseId: string, materialId: string) {
    const material = this.loadCourse(courseId).materials.find(item => item.materialId === materialId);
    if (!material || !['subtitle', 'handout'].includes(material.kind)) throw new Error('Unsupported teaching material');
    const bytes = await fs.readFile(this.resolveBinding(courseId, material.mediaRef));
    const revision = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (material.source.ref === material.mediaRef && material.source.contentHash && material.source.contentHash !== revision) {
      throw new Error('Teaching material content no longer matches the Course Package');
    }
    return { ref: material.mediaRef, revision, content: JSON.parse(bytes.toString('utf8')) as unknown };
  }
}
