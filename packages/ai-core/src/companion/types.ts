import type {
  CompanionAlignmentPack,
  CompanionEngineKind,
  CompanionInputSourceKind,
  CompanionWrapUpResult,
  DirectorDirective,
  EngineEvent,
  FeatureReadiness,
  InputSourceCapabilities,
} from "@education-software/contracts/companion";
import type { MediaInputSource, PlayerAdapter } from "../media-adapters.js";

export interface CompanionInputSource extends Omit<MediaInputSource, "kind"> {
  readonly kind: CompanionInputSourceKind;
  readonly capabilities: InputSourceCapabilities;
  getVideoStream(): MediaStream | null;
  playback?: Omit<PlayerAdapter, "onStateChange"> & {
    onEnded(listener: () => void): () => void;
  };
}

export interface CompanionSessionEngine {
  readonly kind: CompanionEngineKind;
  readonly readiness: FeatureReadiness;
  start(alignment: CompanionAlignmentPack): Promise<void>;
  sendDirective(directive: DirectorDirective): Promise<void>;
  pushVisualFrame(frame: Blob, contextNote?: string): Promise<void>;
  sendTextTurn(text: string): Promise<void>;
  interrupt(): void;
  onEvent(listener: (event: EngineEvent) => void): () => void;
  end(): Promise<CompanionWrapUpResult>;
}
