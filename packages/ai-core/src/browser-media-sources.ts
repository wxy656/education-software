import { DEFAULT_INPUT_CAPABILITIES } from "@education-software/contracts/companion";
import type { CompanionInputSource } from "./companion/types.js";
export type { MediaInputSource } from "./media-adapters.js";

export interface BrowserMediaSource extends CompanionInputSource {
  readonly kind: "screen_capture" | "camera";
  getStream(): MediaStream | null;
}

export interface CaptureOptions {
  videoElement?: HTMLVideoElement;
  maxDimension?: number;
  includeAudio?: boolean;
  onEnded?: () => void;
}

export interface CameraMediaSourceOptions extends CaptureOptions {
  facingMode?: "environment" | "user";
}

async function captureVideoFrame(video: HTMLVideoElement | undefined, maxDimension: number): Promise<Blob | null> {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const scale = Math.min(1, maxDimension / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.82));
}

export function createWebPlayerMediaSource(
  video: HTMLVideoElement,
  { maxDimension = 1280 }: Pick<CaptureOptions, "maxDimension"> = {},
): CompanionInputSource & { playback: NonNullable<CompanionInputSource["playback"]> } {
  const getCurrentTimeMs = () => video.currentTime * 1000;
  return {
    kind: "web_player",
    capabilities: { ...DEFAULT_INPUT_CAPABILITIES.web_player },
    async start() { video.playsInline = true; },
    stop: () => video.pause(),
    captureFrame: () => captureVideoFrame(video, maxDimension),
    getVideoStream: () => null,
    getAudioStream: () => null,
    playback: {
      play: () => video.play(),
      pause: () => video.pause(),
      seek(positionMs) { video.currentTime = positionMs / 1000; },
      getCurrentTimeMs,
      onTimeUpdate(listener) {
        const update = () => listener(getCurrentTimeMs());
        video.addEventListener("timeupdate", update);
        return () => video.removeEventListener("timeupdate", update);
      },
      onEnded(listener) {
        video.addEventListener("ended", listener);
        return () => video.removeEventListener("ended", listener);
      },
    },
  };
}

function createMediaSource(
  kind: BrowserMediaSource["kind"],
  open: (isCurrent: () => boolean) => Promise<MediaStream>,
  { videoElement, maxDimension = 1280, onEnded, includeAudio = false }: CaptureOptions,
): BrowserMediaSource {
  let stream: MediaStream | null = null;
  let video: HTMLVideoElement | undefined;
  let pending: Promise<void> | undefined;
  let generation = 0;

  function stop() {
    generation += 1;
    pending = undefined;
    for (const track of stream?.getTracks() ?? []) {
      track.removeEventListener("ended", handleEnded);
      track.stop();
    }
    if (video && video.srcObject === stream) video.srcObject = null;
    stream = null;
    video = undefined;
  }

  function handleEnded() {
    stop();
    onEnded?.();
  }

  async function startCapture(isCurrent: () => boolean) {
    const opened = await open(isCurrent);
    if (!isCurrent()) {
      opened.getTracks().forEach(track => track.stop());
      return;
    }
    stream = opened;
    video = videoElement ?? document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    for (const track of opened.getVideoTracks()) track.addEventListener("ended", handleEnded);
    video.srcObject = opened;
    void video.play().catch(() => {});
  }

  return {
    kind,
    capabilities: {
      ...DEFAULT_INPUT_CAPABILITIES[kind],
      hasSystemAudio: kind === "screen_capture" && includeAudio,
    },
    start() {
      if (pending) return pending;
      if (stream) return Promise.resolve();
      const token = ++generation;
      const isCurrent = () => token === generation;
      pending = startCapture(isCurrent).finally(() => {
        if (isCurrent()) pending = undefined;
      });
      return pending;
    },
    stop,
    getStream: () => stream,
    getVideoStream: () => stream,
    getAudioStream() {
      const tracks = stream?.getAudioTracks().filter(track => track.readyState === "live");
      return tracks?.length ? new MediaStream(tracks) : null;
    },
    captureFrame: () => captureVideoFrame(video, maxDimension),
  };
}

export function createCameraMediaSource(options: CameraMediaSourceOptions = {}): BrowserMediaSource {
  const { facingMode = "environment", includeAudio = false } = options;
  const audio = includeAudio ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : false;
  return createMediaSource("camera", async isCurrent => {
    const devices = globalThis.navigator?.mediaDevices;
    if (!devices?.getUserMedia) throw new Error("Camera capture is unavailable");
    try {
      return await devices.getUserMedia({
        video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio,
      });
    } catch (error) {
      if (!isCurrent() || (error instanceof Error && ["NotAllowedError", "SecurityError"].includes(error.name))) throw error;
      return devices.getUserMedia({ video: true, audio });
    }
  }, options);
}

export function createScreenCaptureMediaSource(options: CaptureOptions = {}): BrowserMediaSource {
  const { includeAudio = false } = options;
  return createMediaSource("screen_capture", async isCurrent => {
    const devices = globalThis.navigator?.mediaDevices;
    if (!devices?.getDisplayMedia) throw new Error("Screen capture is unavailable");
    const video = { frameRate: { ideal: 5, max: 15 } };
    try {
      return await devices.getDisplayMedia({ video, audio: includeAudio });
    } catch (error) {
      if (!includeAudio || !isCurrent() || (error instanceof Error && ["NotAllowedError", "SecurityError"].includes(error.name))) throw error;
      return devices.getDisplayMedia({ video, audio: false });
    }
  }, options);
}

export type WakeLockStatus = "active" | "inactive" | "unsupported";

export function createWakeLockController({ onStatusChange }: { onStatusChange?: (status: WakeLockStatus) => void } = {}) {
  const wakeLock = globalThis.navigator?.wakeLock;
  const page = globalThis.document;
  let requested = false;
  let generation = 0;
  let lock: WakeLockSentinel | undefined;
  let pending: Promise<void> | undefined;
  let status: WakeLockStatus = wakeLock ? "inactive" : "unsupported";

  function setStatus(next: WakeLockStatus) {
    if (status === next) return;
    status = next;
    onStatusChange?.(next);
  }

  function requestVisibleLock() {
    if (pending) return pending;
    if (!wakeLock || !requested || page.visibilityState !== "visible" || (lock && !lock.released)) return;
    const token = generation;
    pending = (async () => {
      try {
        const acquired = await wakeLock.request("screen");
        if (token !== generation || page.visibilityState !== "visible") {
          await acquired.release();
          return;
        }
        lock = acquired;
        acquired.addEventListener("release", () => {
          if (lock !== acquired) return;
          lock = undefined;
          setStatus("inactive");
        }, { once: true });
        setStatus(acquired.released ? "inactive" : "active");
      } catch {
        if (token === generation) setStatus("inactive");
      }
    })().finally(() => {
      pending = undefined;
      if (token !== generation) void requestVisibleLock();
    });
    return pending;
  }

  function onVisibilityChange() {
    if (page.visibilityState !== "visible") return;
    if (pending) void pending.then(requestVisibleLock);
    else void requestVisibleLock();
  }

  return {
    getStatus: () => status,
    async acquire() {
      if (!wakeLock) return;
      if (!requested) page.addEventListener("visibilitychange", onVisibilityChange);
      requested = true;
      await requestVisibleLock();
    },
    async release() {
      if (!wakeLock) return;
      requested = false;
      generation += 1;
      page.removeEventListener("visibilitychange", onVisibilityChange);
      const acquired = lock;
      lock = undefined;
      setStatus("inactive");
      if (acquired) await acquired.release().catch(() => {});
      await pending;
    },
  };
}
