/**
 * 语音唤醒的常驻采音：16kHz 单声道，每块 1024 样本（64ms）回调一次 Int16Array 与峰值。
 *
 * 与「按住说话」的录音分开：这里一直占着麦克风直到 stop()。AudioContext 默认可能因自动播放策略
 * 处于 suspended，先尝试 resume，并挂一次用户手势兜底（键盘/指针按下时再 resume）。
 * 需要 HTTPS 或 localhost；拿不到麦克风时抛错，由调用方决定状态展示。
 * @module dsh-pet/src/client/wake/capture
 */
import { floatToPcm16, peakOf } from '../../shared/hear.ts';

/** 每块样本数：1024 @16k = 64ms。 */
export const WAKE_CAPTURE_BLOCK = 1024;

/** 采音句柄。 */
export interface WakeCapture {
  /** 停止采集并释放麦克风（幂等）。 */
  stop(): void;
}

/**
 * 开始常驻采音。
 *
 * @param onFrame - 每块 PCM16（16k 单声道）与归一化峰值（0–1）。
 * @returns 采音句柄。
 * @throws {Error} 浏览器不支持或拿不到麦克风（权限拒绝/设备被占/非安全上下文）。
 */
export async function startWakeCapture(onFrame: (pcm: Int16Array, peak: number) => void): Promise<WakeCapture> {
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getUserMedia !== 'function') {
    throw new Error('当前环境不支持麦克风（需要 HTTPS 或 localhost）');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const ctx = new AudioContext({ sampleRate: 16000 });
  const source = ctx.createMediaStreamSource(stream);
  // 与 shared/hear 的录音同一取舍：ScriptProcessor 已标记废弃，但不需要额外 worklet 文件。
  const processor = ctx.createScriptProcessor(WAKE_CAPTURE_BLOCK, 1, 1);
  let closed = false;
  processor.onaudioprocess = (event) => {
    if (closed) return;
    const samples = event.inputBuffer.getChannelData(0);
    const pcm = floatToPcm16(samples);
    onFrame(pcm, peakOf(pcm));
  };
  source.connect(processor);
  processor.connect(ctx.destination);
  const resumeOnGesture = (): void => {
    if (!closed && ctx.state === 'suspended') void ctx.resume();
  };
  window.addEventListener('pointerdown', resumeOnGesture, { passive: true });
  window.addEventListener('keydown', resumeOnGesture);
  try {
    await ctx.resume();
  } catch {
    /* 浏览器可能要求用户手势；上面的监听兜底 */
  }
  return {
    stop(): void {
      if (closed) return;
      closed = true;
      processor.onaudioprocess = null;
      window.removeEventListener('pointerdown', resumeOnGesture);
      window.removeEventListener('keydown', resumeOnGesture);
      try {
        source.disconnect();
        processor.disconnect();
      } catch {
        /* 已经断开：无所谓 */
      }
      for (const track of stream.getTracks()) track.stop();
      void ctx.close();
    },
  };
}
