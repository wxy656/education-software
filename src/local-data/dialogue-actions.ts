import { type LearningEvent, type TeachingDialogue, validateContract } from "../contracts/index.js";
import { LocalDataError } from "./errors.js";

export type AcceptedDialogueAction = {
  action: "created" | "updated" | "paused" | "resumed" | "resolved" | "deferred";
  expectedRevision: number | null;
  nextDialogue: TeachingDialogue;
};

export function replayDialogueAction(
  current: TeachingDialogue | undefined,
  event: LearningEvent,
): TeachingDialogue {
  const { action, expectedRevision, nextDialogue } = event.payload;
  const validation = validateContract("teachingDialogue", nextDialogue);
  if (!validation.ok) {
    throw new LocalDataError("invalid_data", "Invalid recorded dialogue view", { errors: validation.errors });
  }
  const next = nextDialogue as TeachingDialogue;
  if (
    event.kind !== "dialogue.action_accepted" || event.actor !== "tutor_runtime" ||
    event.dialogueId !== next.dialogueId || event.sessionId !== next.scope.sessionId ||
    event.learnerId !== next.scope.learnerId || event.lessonId !== next.scope.lessonId ||
    event.occurredAt !== next.updatedAt ||
    (current && (current.dialogueId !== next.dialogueId ||
      Object.keys(current.scope).some((key) =>
        current.scope[key as keyof typeof current.scope] !== next.scope[key as keyof typeof next.scope])))
  ) {
    throw new LocalDataError("invalid_data", "Dialogue action identity does not match its event");
  }
  if (expectedRevision !== (current?.revision ?? null) || next.revision !== (current ? current.revision + 1 : 0)) {
    throw new LocalDataError("conflict", "Dialogue revision has changed");
  }
  const validAction = action === "created"
    ? !current && (next.status === "active" || (next.origin === "legacy_recovery" && next.status === "paused"))
    : current && (
      (action === "updated" && next.status === current.status) ||
      (action === "paused" && current.status === "active" && next.status === "paused") ||
      (action === "resumed" && ["paused", "deferred"].includes(current.status) && next.status === "active") ||
      (action === "resolved" && current.status !== "resolved" && next.status === "resolved") ||
      (action === "deferred" && current.status !== "resolved" && next.status === "deferred")
    );
  if (!validAction) throw new LocalDataError("invalid_data", "Invalid recorded dialogue action");
  return structuredClone(next);
}
