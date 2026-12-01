export const TUTOR_SESSION_PHASES = [
  "pre_session",
  "playing",
  "listening",
  "learner_question",
  "tutor_intervention",
  "practice",
  "reviewing",
  "post_session",
  "recoverable_failure",
  "completed",
] as const;

export type TutorSessionPhase = (typeof TUTOR_SESSION_PHASES)[number];

export const ALLOWED_SESSION_TRANSITIONS = {
  pre_session: ["playing", "practice", "recoverable_failure"],
  playing: [
    "listening",
    "learner_question",
    "tutor_intervention",
    "reviewing",
    "post_session",
    "recoverable_failure",
  ],
  listening: [
    "playing",
    "learner_question",
    "tutor_intervention",
    "recoverable_failure",
  ],
  learner_question: [
    "tutor_intervention",
    "playing",
    "recoverable_failure",
  ],
  tutor_intervention: [
    "learner_question",
    "practice",
    "reviewing",
    "playing",
    "recoverable_failure",
  ],
  practice: [
    "learner_question",
    "tutor_intervention",
    "reviewing",
    "playing",
    "post_session",
    "recoverable_failure",
  ],
  reviewing: [
    "learner_question",
    "playing",
    "tutor_intervention",
    "practice",
    "recoverable_failure",
  ],
  post_session: ["practice", "completed", "recoverable_failure"],
  recoverable_failure: [
    "pre_session",
    "playing",
    "listening",
    "learner_question",
    "tutor_intervention",
    "practice",
    "reviewing",
    "post_session",
  ],
  completed: [],
} as const satisfies Record<TutorSessionPhase, readonly TutorSessionPhase[]>;

export function canTransitionSession(
  from: TutorSessionPhase,
  to: TutorSessionPhase,
): boolean {
  return (ALLOWED_SESSION_TRANSITIONS[from] as readonly TutorSessionPhase[]).includes(
    to,
  );
}
