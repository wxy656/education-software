import { SubjectAdapterRegistry } from "@education-software/contracts/subject-adapter";

import { EnglishSubjectAdapter } from "./english-adapter.js";

export {
  EnglishSubjectAdapter,
  ENGLISH_EARLY_NATIVE_LANGUAGE_POLICY,
  ENGLISH_IMMERSION_LANGUAGE_POLICY,
} from "./english-adapter.js";

export function createDefaultSubjectAdapterRegistry(): SubjectAdapterRegistry {
  const registry = new SubjectAdapterRegistry();
  registry.register(new EnglishSubjectAdapter());
  return registry;
}
