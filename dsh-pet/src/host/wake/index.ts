/**
 * 语音唤醒宿主服务：管理 sherpa-onnx KeywordSpotter 与流式会话、按配置写 keywords 文件、暴露状态。
 *
 * 音频由渲染端采集后按 ~160ms 一帧 POST 上来；这里只做「帧 → 关键词命中」的流式推理。
 * 引擎动态 import：原生模块缺失/加载失败只让本功能不可用，绝不拖垮插件其它功能。
 * 会话空闲 10 秒自动回收；配置（阈值/关键词）变化时重建 spotter。
 * @module dsh-pet/src/host/wake/index
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readAllConfig } from '../config.ts';
import type { ConfigPaths } from '../config.ts';
import { normalizeWakeConfig, wakeConfigValid, wakeKeywordLines, type WakeConfig } from '../../shared/wake.ts';
import type { FileLogger } from '../log-file.ts';
import type { PollStateStore } from '../state.ts';
import { createWakeModelManager, type WakeModelManager, type WakeModelStatus } from './model.ts';

/** 会话空闲回收时长（ms）。 */
const SESSION_IDLE_MS = 10_000;

/** 引擎最小接口（不引 sherpa 类型包：原生包只有 JSDoc）。 */
interface KwsStream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
}
interface KwsResult {
  keyword?: string;
  tokens?: string[];
}
interface KwsHandle {
  createStream(): KwsStream;
  isReady(stream: KwsStream): boolean;
  decode(stream: KwsStream): void;
  reset(stream: KwsStream): void;
  getResult(stream: KwsStream): KwsResult;
}
interface SherpaModule {
  KeywordSpotter: new (config: Record<string, unknown>) => KwsHandle;
}

/** 一次 feed 的结果。 */
export type WakeFeedResult =
  | { ok: true; hit: boolean; keyword?: string }
  | { ok: false; reason: 'model-missing' | 'engine-unavailable' | 'session-conflict'; message: string };

/** 对外状态（设置页用）。 */
export interface WakeStatus {
  readonly ok: true;
  readonly model: WakeModelStatus;
  readonly engine: 'ready' | 'unavailable' | 'unloaded';
  readonly engineError?: string;
  readonly activeSessions: number;
  readonly config: WakeConfig;
}

/** 应答/结束语写入结果。 */
export interface WakeAckResult {
  readonly ok: true;
  /** 实际写进气泡的文本（greetingText / byeText）。 */
  readonly text: string;
  /** 是否按本次配置与会话端念了出来（voiceEnabled 且 surface 为 web/desktop）。 */
  readonly voice: boolean;
}

/** 唤醒服务。 */
export interface WakeService {
  /** 读状态（不触发下载/加载）。 */
  status(): Promise<WakeStatus>;
  /** 触发模型下载；完成后返回最新状态。 */
  downloadModel(): Promise<WakeStatus>;
  /** 喂一帧 PCM16（16k 单声道）。 */
  feed(input: { session: string; petId: string; pcm: Int16Array }): Promise<WakeFeedResult>;
  /** 释放一个会话（页面卸载/关闭开关）。 */
  closeSession(session: string): void;
  /** 写唤醒应答（greeting）或结束语（bye）的气泡；voiceEnabled 时按请求端念出来。 */
  ack(input: { petId: string; kind: 'greeting' | 'bye'; surface: string }): WakeAckResult;
  /** 全部释放（插件卸载）。 */
  dispose(): void;
}

/**
 * 造唤醒服务。
 *
 * @param opts - 配置路径、用户数据根与日志。
 * @returns 唤醒服务。
 */
export function createWakeService(opts: {
  configPaths: ConfigPaths;
  userRoot: string;
  log: FileLogger;
  state: PollStateStore;
}): WakeService {
  const { configPaths, log, state } = opts;
  const model: WakeModelManager = createWakeModelManager({ userRoot: opts.userRoot, log });
  const sessions = new Map<string, { petId: string; stream: KwsStream; timer: ReturnType<typeof setTimeout> | null }>();
  let spotter: KwsHandle | null = null;
  let signature = '';
  let engineError: string | undefined;
  let loading: Promise<KwsHandle | null> | null = null;

  /** 当前配置（原始段 + 归一）。 */
  const readWake = (): { cfg: WakeConfig; raw: unknown } => {
    const main = readAllConfig(configPaths).main as Record<string, unknown> | undefined;
    const raw = main?.wake;
    const cfg = normalizeWakeConfig(wakeConfigValid(raw) ? raw : undefined);
    return { cfg, raw };
  };

  /** 当前配置对应的 spotter 签名：变了就重建。 */
  const signatureOf = (cfg: WakeConfig, raw: unknown): string =>
    [cfg.phrase, cfg.threshold, wakeKeywordLines(cfg, raw)].join('\u0000');

  /** 清掉所有会话与其定时器（spotter 重建/释放时用）。 */
  const clearSessions = (): void => {
    for (const s of sessions.values()) {
      if (s.timer !== null) clearTimeout(s.timer);
    }
    sessions.clear();
  };

  /** 加载 sherpa 模块并按当前配置建 spotter。 */
  const ensureSpotter = async (): Promise<KwsHandle | null> => {
    const { cfg, raw } = readWake();
    const nextSignature = signatureOf(cfg, raw);
    if (spotter !== null && signature === nextSignature) return spotter;
    if (loading !== null) {
      const pending = await loading;
      if (spotter !== null && signature === nextSignature) return spotter;
      if (pending === null) return null;
    }
    loading = (async (): Promise<KwsHandle | null> => {
      try {
        if (!(await model.status()).ready) {
          engineError = 'model-missing';
          return null;
        }
        // 关键词文件随模型放在同一目录：spotter 只在加载时读取一次，配置变了就重写。
        const keywordsPath = join(model.dir, 'keywords.txt');
        const lines = wakeKeywordLines(cfg, raw);
        await mkdir(model.dir, { recursive: true });
        await writeFile(keywordsPath, lines, 'utf8');
        // 动态加载：模块名放变量里，避免打包器把原生包静态打进产物。
        const moduleName = 'sherpa-onnx-node';
        const mod = (await import(moduleName)) as { default?: Partial<SherpaModule> } & Partial<SherpaModule>;
        const Sherpa = mod.KeywordSpotter ?? mod.default?.KeywordSpotter;
        if (typeof Sherpa !== 'function') throw new Error('sherpa-onnx-node 未导出 KeywordSpotter');
        const dir = model.dir;
        const built = new Sherpa({
          featConfig: { sampleRate: 16000, featureDim: 80 },
          modelConfig: {
            transducer: {
              encoder: join(dir, 'encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx'),
              decoder: join(dir, 'decoder-epoch-13-avg-2-chunk-16-left-64.onnx'),
              joiner: join(dir, 'joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx'),
            },
            tokens: join(dir, 'tokens.txt'),
            numThreads: 1,
            provider: 'cpu',
            debug: 0,
          },
          maxActivePaths: 4,
          numTrailingBlanks: 1,
          keywordsScore: 1.0,
          keywordsThreshold: cfg.threshold,
          keywordsFile: keywordsPath,
        });
        clearSessions();
        spotter = built;
        signature = nextSignature;
        engineError = undefined;
        log.info(`[dsh-pet] 语音唤醒引擎就绪：${dir}（threshold=${cfg.threshold}）`);
        return built;
      } catch (e) {
        engineError = e instanceof Error ? e.message : String(e);
        spotter = null;
        signature = '';
        log.warn(`[dsh-pet] 加载语音唤醒引擎失败：${engineError}`);
        return null;
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  const status = async (): Promise<WakeStatus> => ({
    ok: true,
    model: await model.status(),
    engine:
      spotter !== null
        ? 'ready'
        : engineError === 'model-missing'
          ? 'unloaded'
          : engineError
            ? 'unavailable'
            : 'unloaded',
    ...(engineError !== undefined ? { engineError } : {}),
    activeSessions: sessions.size,
    config: readWake().cfg,
  });

  const downloadModel = async (): Promise<WakeStatus> => {
    await model.ensure();
    return status();
  };

  const touch = (sessionId: string, petId: string, stream: KwsStream): void => {
    const existing = sessions.get(sessionId);
    if (existing !== undefined) {
      if (existing.timer !== null) clearTimeout(existing.timer);
      existing.timer = null;
    }
    const entry = existing ?? { petId, stream, timer: null };
    entry.petId = petId;
    entry.stream = stream;
    entry.timer = setTimeout(() => {
      if (sessions.get(sessionId) === entry) sessions.delete(sessionId);
    }, SESSION_IDLE_MS);
    entry.timer.unref?.();
    sessions.set(sessionId, entry);
  };

  const feed: WakeService['feed'] = async ({ session, petId, pcm }) => {
    if (!(await model.status()).ready) {
      return { ok: false, reason: 'model-missing', message: '唤醒模型未下载' };
    }
    const kws = await ensureSpotter();
    if (kws === null) {
      return { ok: false, reason: 'engine-unavailable', message: engineError ?? '唤醒引擎不可用' };
    }
    let entry = sessions.get(session);
    if (entry !== undefined && entry.petId !== petId) {
      return { ok: false, reason: 'session-conflict', message: '该会话属于另一只宠物' };
    }
    if (entry === undefined) {
      entry = { petId, stream: kws.createStream(), timer: null };
      touch(session, petId, entry.stream);
    } else {
      touch(session, petId, entry.stream);
    }
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
    try {
      entry.stream.acceptWaveform({ sampleRate: 16000, samples });
      let keyword = '';
      while (kws.isReady(entry.stream)) {
        kws.decode(entry.stream);
        const result = kws.getResult(entry.stream);
        if (typeof result.keyword === 'string' && result.keyword !== '') {
          keyword = result.keyword;
        }
      }
      if (keyword !== '') {
        // 命中后复位流，避免同一次唤醒被后面的空白帧重复触发。
        kws.reset(entry.stream);
        log.info(`[dsh-pet] 语音唤醒命中 pet=${petId} keyword=${keyword}`);
        return { ok: true, hit: true, keyword };
      }
      return { ok: true, hit: false };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.warn(`[dsh-pet] 语音唤醒推理失败：${message}`);
      sessions.delete(session);
      return { ok: false, reason: 'engine-unavailable', message };
    }
  };

  const closeSession: WakeService['closeSession'] = (session) => {
    const entry = sessions.get(session);
    if (entry === undefined) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    sessions.delete(session);
  };

  const dispose = (): void => {
    clearSessions();
    spotter = null;
    signature = '';
    engineError = undefined;
  };

  /** 应答/结束语：写 say 叶子；只有 voiceEnabled=true 且指明了 web/desktop 端时才带 voiceTo（念出来）。 */
  const ack: WakeService['ack'] = ({ petId, kind, surface }) => {
    const main = readAllConfig(configPaths).main as Record<string, unknown> | undefined;
    const raw = main?.wake;
    const cfg = normalizeWakeConfig(wakeConfigValid(raw) ? raw : undefined);
    const text = kind === 'greeting' ? cfg.greetingText : cfg.byeText;
    const voiceEnabled = main?.voiceEnabled === true;
    const voiceTo = voiceEnabled && (surface === 'web' || surface === 'desktop') ? surface : undefined;
    state.writePet(petId, 'say', {
      text,
      anim: false,
      duration: 5000,
      ...(voiceTo === undefined ? {} : { voiceTo }),
    });
    log.info(
      `[dsh-pet] 语音唤醒${kind === 'greeting' ? '应答' : '结束语'}：${text}${voiceTo ? '（念出，' + voiceTo + '）' : '（仅气泡）'}`,
    );
    return { ok: true, text, voice: voiceTo !== undefined };
  };

  return { status, downloadModel, feed, closeSession, ack, dispose };
}
