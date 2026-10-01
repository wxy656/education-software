import { randomUUID } from "node:crypto";

export const ENTITY_PREFIXES = [
  "course",
  "lesson",
  "concept",
  "segment",
  "material",
  "learner",
  "session",
  "dialogue",
  "request",
  "memory",
  "event",
  "evidence",
  "tutor",
  "provider",
  "trace",
  "transcript",
  "transcript_segment",
] as const;

export type EntityPrefix = (typeof ENTITY_PREFIXES)[number];
export type EntityId<P extends EntityPrefix = EntityPrefix> = `${P}_${string}`;

const UUID_PATTERN =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

export function entityIdPattern(prefix: EntityPrefix): string {
  return `^${prefix}_${UUID_PATTERN}$`;
}

export function createEntityId<P extends EntityPrefix>(prefix: P): EntityId<P> {
  return `${prefix}_${randomUUID()}`;
}

export function isEntityId<P extends EntityPrefix>(
  value: string,
  prefix: P,
): value is EntityId<P> {
  return new RegExp(entityIdPattern(prefix)).test(value);
}
