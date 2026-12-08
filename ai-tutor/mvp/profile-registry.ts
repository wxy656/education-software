import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createDefaultSubjectAdapterRegistry } from '@education-software/ai-core';
import { validateContract, type LanguagePolicy, type TutorProfile } from '@education-software/contracts';

async function jsonFiles(directory: string) {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(({ name }) => path.join(directory, name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
}

async function readProfile<T>(file: string, contract: 'tutorProfile' | 'languagePolicy') {
  const value: unknown = JSON.parse(await readFile(file, 'utf8'));
  const validation = validateContract(contract, value);
  if (!validation.ok) throw new Error(`${file}: ${validation.errors.join('; ')}`);
  return value as T;
}

const matchesSubject = (name: string, subject: string) =>
  name === subject || name.startsWith(`${subject}-`) || name.startsWith(`${subject}.`);
const missing = (kind: string, id: string) =>
  Object.assign(new Error(`Unknown ${kind}: ${id}`), { statusCode: 404 });

export async function loadProfileRegistry({ profilesDir, defaultTutorProfileFile }: {
  profilesDir: string;
  defaultTutorProfileFile: string;
}) {
  const defaultFile = path.resolve(defaultTutorProfileFile);
  const [tutorFiles, policyFiles] = await Promise.all([
    jsonFiles(path.resolve(profilesDir, 'tutors')),
    jsonFiles(path.resolve(profilesDir, 'language-policies')),
  ]);
  const tutors = await Promise.all([...new Set([...tutorFiles, defaultFile])].map(async file => ({
    file, slug: path.basename(file, '.json'), profile: await readProfile<TutorProfile>(file, 'tutorProfile'),
  })));
  const policies = await Promise.all(policyFiles.map(async file => ({
    slug: path.basename(file, '.json'), policy: await readProfile<LanguagePolicy>(file, 'languagePolicy'),
  })));
  const defaultTutorProfile = tutors.find(({ file }) => file === defaultFile)!.profile;
  const adapters = createDefaultSubjectAdapterRegistry();

  const getTutorProfile = (idOrSlug?: string) => idOrSlug === defaultTutorProfile.tutorProfileId
    ? defaultTutorProfile
    : tutors.find(({ profile }) => profile.tutorProfileId === idOrSlug)?.profile
      ?? tutors.find(({ slug }) => slug === idOrSlug)?.profile
      ?? tutors.find(({ slug }) => slug.replace(/\.v\d+$/, '') === idOrSlug)?.profile;
  const getLanguagePolicy = (idOrSlug?: string) => policies.find(({ policy }) => policy.policyId === idOrSlug)?.policy
    ?? policies.find(({ slug }) => slug === idOrSlug)?.policy;

  return {
    defaultTutorProfile,
    listTutorProfiles: () => tutors.map(({ slug, profile }) => ({ slug, profile })),
    listLanguagePolicies: () => policies.map(({ policy }) => policy),
    getTutorProfile,
    getLanguagePolicy,
    resolve({ tutorProfileId, languagePolicyId, subjectId }: {
      tutorProfileId?: string;
      languagePolicyId?: string;
      subjectId?: string;
    }) {
      const tutorProfile = tutorProfileId === undefined ? defaultTutorProfile : getTutorProfile(tutorProfileId);
      if (!tutorProfile) throw missing('tutor profile', tutorProfileId!);
      const subjectTags = tutorProfile === defaultTutorProfile ? [] : tutorProfile.scope.subjectTags;
      const tutorSlug = tutors.find(({ profile }) => profile === tutorProfile)?.slug;
      const matchesPolicy = ({ slug, policy }: typeof policies[number]) =>
        subjectTags.some(tag => matchesSubject(slug, tag) || matchesSubject(policy.policyId, tag));
      const languagePolicy = languagePolicyId === undefined
        ? (policies.find(entry => entry.slug === tutorSlug && matchesPolicy(entry)) ?? policies.find(matchesPolicy))?.policy
        : getLanguagePolicy(languagePolicyId);
      if (languagePolicyId !== undefined && !languagePolicy) throw missing('language policy', languagePolicyId);
      const policySlug = policies.find(({ policy }) => policy === languagePolicy)?.slug;
      subjectId ??= subjectTags.find(tag => adapters.has(tag)) ?? subjectTags.at(0)
        ?? (languagePolicy && adapters.listSubjectIds().find(id =>
          matchesSubject(languagePolicy.policyId, id) || (policySlug && matchesSubject(policySlug, id))));
      return { tutorProfile, languagePolicy, subjectId, subjectAdapter: subjectId ? adapters.get(subjectId) : undefined };
    },
  };
}

export type ProfileRegistry = Awaited<ReturnType<typeof loadProfileRegistry>>;

export function profileCatalog(registry: ProfileRegistry) {
  return {
    tutorProfiles: registry.listTutorProfiles().map(({ slug, profile: { tutorProfileId, title, scope } }) => ({
      id: tutorProfileId, slug, title, language: scope.language, subjectTags: scope.subjectTags,
    })),
    languagePolicies: registry.listLanguagePolicies(),
  };
}
