/**
 * 语音唤醒的运行状态：唤醒服务写入，设置页「语音唤醒」卡片订阅展示。
 *
 * 只存一个快照，状态相同不重复通知；不碰 DOM、不发请求。
 * @module dsh-pet/src/client/wake/status
 */

/** 唤醒运行阶段。 */
export type WakePhase =
  | 'disabled'
  | 'checking'
  | 'downloading'
  | 'model-missing'
  | 'starting'
  | 'listening'
  | 'standby'
  | 'desktop'
  | 'paused'
  | 'no-permission'
  | 'error';

/** 状态快照。 */
export interface WakeStatusSnapshot {
  readonly phase: WakePhase;
  readonly detail?: string;
}

let current: WakeStatusSnapshot = { phase: 'disabled' };
const listeners = new Set<(status: WakeStatusSnapshot) => void>();

/**
 * 读当前快照。
 *
 * @returns 状态快照。
 */
export function getWakeStatus(): WakeStatusSnapshot {
  return current;
}

/**
 * 更新快照；内容相同不通知。
 *
 * @param phase - 新阶段。
 * @param detail - 可选的说明（失败原因等）。
 */
export function setWakeStatus(phase: WakePhase, detail?: string): void {
  if (current.phase === phase && current.detail === detail) return;
  current = detail === undefined ? { phase } : { phase, detail };
  for (const listener of [...listeners]) listener(current);
}

/**
 * 订阅状态变化；订阅时立刻收到当前值。
 *
 * @param listener - 回调。
 * @returns 取消订阅。
 */
export function subscribeWakeStatus(listener: (status: WakeStatusSnapshot) => void): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}
