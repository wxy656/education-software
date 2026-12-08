import { debugLog } from '../debug';
import { recordLog } from '../log/index';
import type { AudioKind } from '@education-software/contracts/practice';

interface AudioRequest {
  bankId: string;
  questionId: string;
  kind: AudioKind | 'option';
  url: string | null;
  rate: number;
  automatic: boolean;
  repeatCount?: number;
}

type PlaybackRequest = AudioRequest & { sequence: number };
type PlaybackStatus = 'unavailable' | 'loading' | 'playing' | 'stopped' | 'failed';
type PlaybackDetails = PlaybackRequest & { status: PlaybackStatus; message: string };

export interface AudioState {
  status: PlaybackStatus | 'idle';
  kind: AudioRequest['kind'] | null;
  message: string;
  repeatCount?: number;
}

export function createAudioPlayer(onStatus: (details: PlaybackDetails) => void, { repeatDelayMs = 600 } = {}) {
  const audio = new Audio();
  let current: PlaybackRequest | null = null;
  let sequence = 0;
  let remaining = 0;
  let replayTimer: ReturnType<typeof setTimeout> | undefined;

  function report(status: PlaybackStatus, message = '') {
    if (!current) return;
    const details = { ...current, status, message };
    debugLog('音频', details);
    if (status === 'failed') {
      clearTimeout(replayTimer);
      recordLog('音频播放失败', {
        bankId: current.bankId, questionId: current.questionId, kind: current.kind,
        message, file: current.url?.split('/').at(-1) ?? '',
      });
    }
    onStatus(details);
  }

  function stop(message = '') {
    clearTimeout(replayTimer);
    if (!current) return;
    const previous = current;
    current = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    debugLog('音频', { ...previous, status: 'stopped' });
    onStatus({ ...previous, status: 'stopped', message });
  }

  function startPlayback(request: PlaybackRequest) {
    report('loading');
    audio.play().then(() => {
      if (current?.sequence === request.sequence) report('playing');
    }).catch((error) => {
      if (current?.sequence !== request.sequence) return;
      report('failed', error.name === 'NotAllowedError'
        ? request.automatic ? '自动播放受限，请点击朗读按钮' : '播放受限，请检查浏览器媒体设置'
        : `音频播放失败：${error.message}`);
    });
  }

  function play(request: AudioRequest) {
    stop();
    const { url, kind, rate, repeatCount = 1 } = request;
    remaining = Number.isFinite(repeatCount) ? Math.max(1, Math.floor(repeatCount)) : 1;
    current = { ...request, sequence: ++sequence, repeatCount: remaining };
    if (!url) {
      const label = kind === 'question' ? '题目' : kind === 'explanation' ? '解析' : '选项';
      report('unavailable', `本题暂无${label}音频`);
      return;
    }
    audio.src = url;
    audio.playbackRate = rate;
    startPlayback(current);
  }

  audio.addEventListener('ended', () => {
    const request = current;
    if (!request || !audio.ended || audio.currentSrc !== request.url) return;
    remaining -= 1;
    if (remaining === 0) {
      stop('播放结束');
    } else {
      replayTimer = setTimeout(() => {
        if (current?.sequence !== request.sequence) return;
        audio.currentTime = 0;
        startPlayback(request);
      }, repeatDelayMs);
    }
  });
  audio.addEventListener('error', () => {
    if (current && audio.error && audio.currentSrc === current.url) {
      report('failed', `音频资源无法播放（错误代码 ${audio.error.code}）`);
    }
  });

  function setRate(rate: number) {
    audio.playbackRate = rate;
  }

  return { play, stop, setRate };
}
