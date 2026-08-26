# Tutor Runtime

Phase 4.3 implements the deterministic in-session state machine. Commands own phase transitions and return proposed player, speech, AI, and event effects; providers and browser code cannot mutate session state directly.
