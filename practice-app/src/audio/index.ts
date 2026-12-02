import { debugLog } from '../debug';
import { recordLog } from '../log/index';
import type { AudioKind } from '@education-software/contracts/practice';

interface AudioRequest {
  bankId: string;
  questionId: string;
  kind: AudioKind;
  url: string | null;
  rate: number;
  automatic: boolean;
}

type PlaybackRequest = AudioRequest & { sequence: number };
type PlaybackStatus = 'unavailable' | 'loading' | 'playing' | 'stopped' | 'failed';
type PlaybackDetails = PlaybackRequest & { status: PlaybackStatus; message: string };

export interface AudioState {
  status: PlaybackStatus | 'idle';
  kind: AudioKind | null;
  message: string;
}

export function createAudioPlayer(onStatus: (details: PlaybackDetails) => void) {
  const audio = new Audio();
  let current: PlaybackRequest | null = null;
  let sequence = 0;

  function report(status: PlaybackStatus, message = '') {
    if (!current) return;
    const details = { ...current, status, message };
    debugLog('音频', details);
    if (status === 'failed') {
      recordLog('音频播放失败', {
        bankId: current.bankId, questionId: current.questionId, kind: current.kind,
        message, file: current.url?.split('/').at(-1) ?? '',
      });
    }
    onStatus(details);
  }

  function stop() {
    if (!current) return;
    const previous = current;
    current = null;
    sequence += 1;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    debugLog('音频', { ...previous, status: 'stopped' });
    onStatus({ ...previous, status: 'stopped', message: '' });
  }

  function play({ bankId, questionId, kind, url, rate, automatic }: AudioRequest) {
    stop();
    const request = { bankId, questionId, kind, url, rate, automatic, sequence: ++sequence };
    current = request;
    if (!url) {
      report('unavailable', kind === 'question' ? '本题暂无题目音频' : '本题暂无解析音频');
      return;
    }
    audio.src = url;
    audio.playbackRate = rate;
    report('loading');
    audio.play().then(() => {
      if (current?.sequence === request.sequence) report('playing');
    }).catch((error) => {
      if (current?.sequence !== request.sequence) return;
      report('failed', error.name === 'NotAllowedError'
        ? automatic ? '自动播放受限，请点击朗读按钮' : '播放受限，请检查浏览器媒体设置'
        : `音频播放失败：${error.message}`);
    });
  }

  audio.addEventListener('ended', () => {
    if (current && audio.ended && audio.currentSrc === current.url) report('stopped', '播放结束');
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
