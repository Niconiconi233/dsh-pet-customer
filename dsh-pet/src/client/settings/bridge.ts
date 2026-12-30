/**
 * 容器（宠物页面）与设置页共享的桥：同一 bundle 内的单例，交换当前宠物列表与重载入口。
 * `current` 是最新成品拍平列表，只有容器写入；`reload` 由容器注册，缺省为空函数，设置页可在容器装配前先保存。
 * `template` 是 main 条目的首只宠物，给「添加宠物」当新实例的初值。
 * @module dsh-pet/src/client/settings/bridge
 */
import type { Pet } from '../../shared/types.ts';
import type { WakeConfig } from '../../shared/wake.ts';

/** 桥的唯一实例；字段是可变的，写入方各自固定（容器写 current / reload，设置页只读）。 */
export const petBridge: {
  current: Pet[];
  reload: (merged?: Record<string, Record<string, unknown>>) => void;
  template: Pet | undefined;
} = {
  current: [],
  reload: () => {},
  template: undefined,
};

/** 唤醒配置的最近一次发布值；容器 applyMerged 写入，唤醒服务订阅。 */
let wakeConfig: WakeConfig | undefined;
/** 唤醒配置订阅者。 */
const wakeListeners = new Set<(cfg: WakeConfig | undefined) => void>();

/**
 * 发布最新的唤醒配置（容器每次 applyMerged 调一次）。
 *
 * @param cfg - 归一后的唤醒配置；缺省/非法时为 undefined（视为关闭）。
 */
export function publishWakeConfig(cfg: WakeConfig | undefined): void {
  wakeConfig = cfg;
  for (const listener of [...wakeListeners]) listener(cfg);
}

/**
 * 读最近发布的唤醒配置。
 *
 * @returns 唤醒配置；还没收到成品配置时为 undefined。
 */
export function readWakeConfig(): WakeConfig | undefined {
  return wakeConfig;
}

/**
 * 订阅唤醒配置变化；订阅时立刻收到当前值。
 *
 * @param listener - 回调。
 * @returns 取消订阅。
 */
export function subscribeWakeConfig(listener: (cfg: WakeConfig | undefined) => void): () => void {
  wakeListeners.add(listener);
  listener(wakeConfig);
  return () => {
    wakeListeners.delete(listener);
  };
}
