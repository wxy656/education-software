export type PlayerState = "playing" | "paused" | "buffering" | "ended";

export interface PlayerAdapter {
  play(): Promise<void>;
  pause(): void;
  seek(positionMs: number): void;
  getCurrentTimeMs(): number;
  onTimeUpdate(listener: (positionMs: number) => void): () => void;
  onStateChange(listener: (state: PlayerState) => void): () => void;
}

export interface MediaInputSource {
  kind: "course_player" | "screen_capture" | "camera";
  start(): Promise<void>;
  stop(): void;
  captureFrame(): Promise<Blob | null>;
  getAudioStream(): MediaStream | null;
}
