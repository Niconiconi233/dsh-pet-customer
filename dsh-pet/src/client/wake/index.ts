/**
 * 语音唤醒客户端服务：常驻采集 → 上报 KWS → 命中后进入持续对话。
 *
 * 对话流程：说唤醒词 → 宠物回应（配了语音播报就念出来，否则弹文字气泡）→ 自动聆听并断句 → 宿主识别
 * → 说结束词（默认「退下吧」）就回应结束语并退出对话；否则直接 POST /chat 发送 → 回复（气泡/语音）播完后继续听。
 * 全程不弹对话窗/输入框；等用户开口超时（conversationIdleMs）自动退出对话回到唤醒词监听。
 * 暂停上报的条件：对话模式中、浮动对话窗打开、宠物语音播报中、冷却中。
 * 只在本文件持有私有状态；不碰 DOM、不依赖 React。
 * @module dsh-pet/src/client/wake
 */
import { ROUTE_PATH } from '../../shared/constants.ts';
import { encodeWave, hearAudio, toBase64 } from '../../shared/hear.ts';
import { subscribeVoiceUtterance } from '../../shared/voice.ts';
import { isWakeEndPhrase, stripWakePhrase, type WakeConfig } from '../../shared/wake.ts';
import { pickPetChatHandle } from '../pet/card/registry.ts';
import { petBridge, subscribeWakeConfig } from '../settings/bridge.ts';
import { startWakeCapture, type WakeCapture } from './capture.ts';
import { setWakeStatus } from './status.ts';

/** 上报给宿主的块大小：160ms（16k × 0.16）。 */
const KWS_CHUNK_SAMPLES = 2560;
/** 噪声底初始值（归一化峰值）。 */
const INITIAL_NOISE = 0.006;
/** 应答/回复后等语音开始发声的宽限（ms）：这段时间没有语音事件就当没配 TTS，直接开始聆听。 */
const VOICE_GRACE_MS = 1500;
/** 语音播报总等待上限（ms）。 */
const VOICE_MAX_WAIT_MS = 30000;

/** 一次聆听会话的进行态。 */
interface ListenSession {
  readonly petId: string;
  readonly handle: { readonly listen: (on: boolean) => void };
  readonly frames: Int16Array[];
  readonly startedAt: number;
  speechStarted: boolean;
  voicedMs: number;
  lastVoiceAt: number;
  noiseFloor: number;
}

/** 新会话 id：只含 [A-Za-z0-9_-]，满足宿主校验。 */
function newSessionId(): string {
  return 'wake-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

/** 可取消的短等待。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 当前活动实例的「开始监听」入口；initWake 装配时写入，卸载时清空。 */
let armCurrent: (() => void) | null = null;

/**
 * 让当前页面的语音唤醒开始（或延长）一个监听窗口：点击宠物时调用。
 * 功能未启用 / 不是网页端监听 / 对话进行中时是空操作。
 */
export function armWake(): void {
  armCurrent?.();
}

/**
 * 初始化语音唤醒服务。
 *
 * @returns 卸载函数：取消订阅、停止采集、关闭会话、把状态复位为 disabled。
 */
export function initWake(): () => void {
  let cfg: WakeConfig | undefined;
  let disposed = false;
  let capture: WakeCapture | null = null;
  let starting = false;
  let captureError: 'no-permission' | 'error' | null = null;
  let captureErrorDetail: string | undefined;
  let prep: 'idle' | 'checking' | 'downloading' | 'ready' | 'error' = 'idle';
  let prepDetail: string | undefined;
  let voiceSpeaking = false;
  let session: ListenSession | null = null;
  let busy = false;
  /** 是否处于一次持续对话中（从唤醒应答到结束词/超时）。 */
  let conversing = false;
  let cooldownUntil = 0;
  /** 监听窗口的截止时刻（ms）：点击宠物开始监听；到期没听到唤醒词就自动停止。 */
  let armedUntil = 0;
  /** 是否处于监听窗口内。 */
  const isArmed = (): boolean => armedUntil > Date.now();
  /** 模型准备的串行化标记（避免并发 ensureModel 互相覆盖状态）。 */
  let preparing = false;
  const sessionId = newSessionId();
  let kwsPending: Int16Array[] = [];
  let kwsPendingSamples = 0;
  let kwsSending = false;

  const log = (message: string): void => console.log('[dsh-pet] ' + message);
  const warn = (message: string): void => console.warn('[dsh-pet] ' + message);

  /** 当前目标宠物句柄（主配置第一只，否则第一个登记的）。 */
  const targetHandle = () => pickPetChatHandle();

  /** 目标宠物的显示档：web / desktop / both / none；拿不到时 undefined。 */
  const targetDisplay = (): string | undefined => {
    const handle = targetHandle();
    if (handle === undefined) return undefined;
    return petBridge.current.find((p) => p.id === handle.id)?.display;
  };

  /** 此刻还允许上报 KWS 吗（只在等待唤醒词的空闲态）。 */
  const shouldKws = (): boolean =>
    !disposed &&
    cfg !== undefined &&
    cfg.enabled &&
    capture !== null &&
    prep === 'ready' &&
    session === null &&
    !busy &&
    !conversing &&
    !voiceSpeaking &&
    isArmed() &&
    Date.now() >= cooldownUntil &&
    targetDisplay() === 'web' &&
    targetHandle()?.isOpen() !== true;

  const refreshStatus = (): void => {
    if (disposed || cfg === undefined || !cfg.enabled) {
      setWakeStatus('disabled');
      return;
    }
    if (prep === 'checking') return setWakeStatus('checking');
    if (prep === 'downloading') return setWakeStatus('downloading');
    if (prep === 'error') return setWakeStatus('error', prepDetail ?? '唤醒模型下载失败');
    if (prep === 'idle') return setWakeStatus('model-missing');
    // 桌面小窗（含 both）承载的宠物由 electron-helper 的唤醒控制器监听，本页不采音。
    if (targetDisplay() !== 'web') return setWakeStatus('desktop');
    if (captureError !== null) return setWakeStatus(captureError, captureErrorDetail);
    if (busy || conversing) return setWakeStatus('listening');
    if (!isArmed()) return setWakeStatus('standby');
    if (capture === null) return setWakeStatus(starting ? 'starting' : 'standby');
    const handleOpen = targetHandle()?.isOpen() === true;
    if (voiceSpeaking || Date.now() < cooldownUntil || handleOpen) return setWakeStatus('paused');
    setWakeStatus('listening');
  };

  /** 清空 KWS 待发缓冲：暂停/切换时防止把旧音频晚点补发出去。 */
  const clearKwsPending = (): void => {
    kwsPending = [];
    kwsPendingSamples = 0;
  };

  /** 从待发队列里取恰好 n 个样本的块；不足 n 时返回 null。 */
  const takeChunk = (n: number): Int16Array | null => {
    if (kwsPendingSamples < n) return null;
    const out = new Int16Array(n);
    let offset = 0;
    while (offset < n) {
      const head = kwsPending[0];
      if (head === undefined) return null;
      const need = n - offset;
      if (head.length <= need) {
        out.set(head, offset);
        offset += head.length;
        kwsPending.shift();
      } else {
        out.set(head.subarray(0, need), offset);
        kwsPending[0] = head.slice(need);
        offset += need;
      }
    }
    kwsPendingSamples -= n;
    return out;
  };

  /** 发一块 PCM 到宿主 KWS；命中则进入对话。 */
  const sendKwsChunk = async (chunk: Int16Array): Promise<void> => {
    const handle = targetHandle();
    if (handle === undefined) return;
    const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const url =
      ROUTE_PATH + '/wake/audio?session=' + encodeURIComponent(sessionId) + '&pet=' + encodeURIComponent(handle.id);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pcm: toBase64(bytes) }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: unknown;
        hit?: unknown;
        keyword?: unknown;
        reason?: unknown;
        message?: unknown;
      } | null;
      if (body && body.ok === true) {
        if (body.hit === true) onWakeHit(typeof body.keyword === 'string' ? body.keyword : '');
        return;
      }
      if (body && body.ok === false) {
        const reason = String(body.reason ?? '');
        warn('唤醒音频上报失败 reason=' + reason + (body.message ? ' ' + String(body.message) : ''));
        if (reason === 'wake-model-missing') prep = 'idle';
        if (reason === 'wake-engine-unavailable') {
          prep = 'error';
          prepDetail = String(body.message ?? '唤醒引擎加载失败');
        }
        refreshStatus();
      }
    } catch (e) {
      warn('唤醒音频上报异常：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  /** 串行消费 KWS 待发队列。 */
  const drainKws = async (): Promise<void> => {
    if (kwsSending) return;
    kwsSending = true;
    try {
      while (shouldKws() && kwsPendingSamples >= KWS_CHUNK_SAMPLES) {
        const chunk = takeChunk(KWS_CHUNK_SAMPLES);
        if (chunk === null) break;
        await sendKwsChunk(chunk);
      }
      if (!shouldKws()) clearKwsPending();
    } finally {
      kwsSending = false;
    }
  };

  /** 写应答/结束语：宿主据此弹气泡，配了 voiceEnabled 就念出来（surface=web）。 */
  const postAck = async (kind: 'greeting' | 'bye'): Promise<void> => {
    const handle = targetHandle();
    if (handle === undefined) return;
    try {
      const res = await fetch(ROUTE_PATH + '/wake/ack?pet=' + encodeURIComponent(handle.id) + '&surface=web', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: unknown; reason?: unknown } | null;
      if (!body || body.ok !== true)
        warn('应答写入失败 kind=' + kind + ' reason=' + String(body?.reason ?? res.status));
    } catch (e) {
      warn('应答写入异常：' + (e instanceof Error ? e.message : String(e)));
    }
  };

  /**
   * 等宠物把这一句念完（配了 TTS 时）。没有语音事件（没配 TTS / 合成失败）则宽限后直接返回，
   * 不无限等；总等待有上限。
   */
  const waitVoiceDone = async (): Promise<void> => {
    const started = Date.now();
    let seen = voiceSpeaking;
    for (;;) {
      if (disposed) return;
      if (voiceSpeaking) {
        seen = true;
        if (Date.now() - started > VOICE_MAX_WAIT_MS) return;
        await sleep(80);
        continue;
      }
      if (seen) {
        // 播完后再静一点，避免把收尾音频当成用户开口。
        await sleep(260);
        if (!voiceSpeaking) return;
        continue;
      }
      const elapsed = Date.now() - started;
      if (elapsed > VOICE_GRACE_MS) return;
      await sleep(80);
    }
  };

  /** 静默退出对话（超时/识别失败等）：回冷却并重新等待唤醒词。 */
  const endConversation = (): void => {
    conversing = false;
    busy = false;
    if (session !== null) {
      const h = session.handle;
      session = null;
      h.listen(false);
    }
    if (cfg !== undefined) cooldownUntil = Date.now() + cfg.cooldownMs;
    // 对话结束即停止监听：释放麦克风并清掉监听窗口，下次要再点击宠物才会重新开启。
    armedUntil = 0;
    if (capture !== null) {
      capture.stop();
      capture = null;
    }
    clearKwsPending();
    log('退出对话模式');
    refreshStatus();
  };

  /** 开始一轮聆听：切聆听动画，等用户开口。 */
  const startListenTurn = (): void => {
    if (disposed || cfg === undefined || !cfg.enabled || !conversing || session !== null) return;
    const handle = targetHandle();
    if (handle === undefined) {
      endConversation();
      return;
    }
    session = {
      petId: handle.id,
      handle,
      frames: [],
      startedAt: performance.now(),
      speechStarted: false,
      voicedMs: 0,
      lastVoiceAt: 0,
      noiseFloor: INITIAL_NOISE,
    };
    handle.listen(true);
    log('开始聆听');
    refreshStatus();
  };

  /** 结束一轮聆听：识别；结束词 → 回应并退出；否则发给宠物，回复播完后再听。 */
  const finishSession = async (reason: 'silence' | 'timeout' | 'nospeech' | 'idle'): Promise<void> => {
    const s = session;
    if (s === null) return;
    session = null;
    // 先恢复动画：识别与生成要花一点时间，不应一直停在聆听动画上。
    s.handle.listen(false);
    const activeCfg = cfg;
    const enough = s.speechStarted && s.voicedMs >= (activeCfg?.minSpeechMs ?? 300);
    log('聆听结束 reason=' + reason + ' voiceMs=' + Math.round(s.voicedMs) + ' frames=' + s.frames.length);
    if (!enough || activeCfg === undefined || !activeCfg.enabled) {
      endConversation();
      return;
    }
    busy = true;
    refreshStatus();
    try {
      let total = 0;
      for (const f of s.frames) total += f.length;
      const all = new Int16Array(total);
      let offset = 0;
      for (const f of s.frames) {
        all.set(f, offset);
        offset += f.length;
      }
      const audio = toBase64(encodeWave(all, 16000));
      const heard = await hearAudio(ROUTE_PATH + '/voice/hear', audio);
      if (!heard.ok) {
        warn('语音识别失败 reason=' + heard.reason + (heard.message ? ' ' + heard.message : ''));
        endConversation();
        return;
      }
      const text = stripWakePhrase(heard.text, activeCfg.phrase);
      if (text === '') {
        log('识别结果为空或只有唤醒词，不发送');
        endConversation();
        return;
      }
      log('听到：' + text);
      if (isWakeEndPhrase(text, activeCfg.endPhrases)) {
        log('命中结束词 → 结束对话');
        await postAck('bye');
        await waitVoiceDone();
        endConversation();
        return;
      }
      const res = await fetch(ROUTE_PATH + '/chat?pet=' + encodeURIComponent(s.petId) + '&surface=any', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const body = (await res.json().catch(() => null)) as { ok?: unknown; reason?: unknown } | null;
      if (!body || body.ok !== true) {
        warn('自动发送失败 reason=' + String(body?.reason ?? 'http-' + res.status));
        endConversation();
        return;
      }
      // 等回复语音播完再继续听，避免把宠物自己的话录进去。
      await waitVoiceDone();
      if (disposed || cfg === undefined || !cfg.enabled || !conversing) {
        busy = false;
        refreshStatus();
        return;
      }
      busy = false;
      startListenTurn();
    } catch (e) {
      warn('对话处理异常：' + (e instanceof Error ? e.message : String(e)));
      endConversation();
    }
  };

  /** 聆听中的一帧：能量 VAD 判断开头/结尾与超时。 */
  const onListenFrame = (pcm: Int16Array, peak: number): void => {
    const s = session;
    const activeCfg = cfg;
    if (s === null || activeCfg === undefined) return;
    s.frames.push(pcm);
    const now = performance.now();
    const elapsed = now - s.startedAt;
    const threshold = Math.max(0.018, s.noiseFloor * 5);
    const frameMs = (pcm.length / 16000) * 1000;
    if (!s.speechStarted) {
      if (peak > threshold) {
        s.speechStarted = true;
        s.voicedMs = frameMs;
        s.lastVoiceAt = now;
      } else {
        s.noiseFloor = Math.min(0.1, Math.max(0.001, s.noiseFloor * 0.9 + peak * 0.1));
      }
      if (!s.speechStarted && elapsed >= activeCfg.conversationIdleMs) {
        void finishSession('idle');
        return;
      }
    } else if (peak > threshold) {
      s.voicedMs += frameMs;
      s.lastVoiceAt = now;
    }
    if (elapsed >= activeCfg.maxListenMs) {
      void finishSession('timeout');
      return;
    }
    if (s.speechStarted && now - s.lastVoiceAt >= activeCfg.silenceMs) void finishSession('silence');
  };

  /** 唤醒命中：进入对话 → 先回应（语音或气泡）→ 再开始聆听。 */
  const onWakeHit = (keyword: string): void => {
    if (disposed || cfg === undefined || !cfg.enabled || session !== null || busy || conversing) return;
    if (targetDisplay() !== 'web') return;
    const handle = targetHandle();
    if (handle === undefined) return;
    conversing = true;
    busy = true;
    armedUntil = 0; // 唤醒词已命中：监听窗口结束（采集保留给对话聆听）
    clearKwsPending();
    log('唤醒命中 keyword=' + keyword + ' → 应答并进入对话');
    refreshStatus();
    void (async () => {
      const active = cfg;
      if (active === undefined) {
        endConversation();
        return;
      }
      if (active.wakeFromSleep) {
        try {
          await fetch(ROUTE_PATH + '/wake?pet=' + encodeURIComponent(handle.id), { method: 'POST' });
        } catch {
          /* 叫醒失败不阻塞对话：宿主仍可能已经是醒着的 */
        }
      }
      await postAck('greeting');
      await waitVoiceDone();
      if (disposed || cfg === undefined || !cfg.enabled || !conversing) {
        busy = false;
        refreshStatus();
        return;
      }
      busy = false;
      startListenTurn();
    })();
  };

  /** 采音回调：聆听中走 VAD，否则喂给 KWS（按 160ms 攒块）。 */
  const onFrame = (pcm: Int16Array, peak: number): void => {
    if (disposed || cfg === undefined || !cfg.enabled) return;
    if (session !== null) {
      onListenFrame(pcm, peak);
      return;
    }
    if (!shouldKws()) {
      if (kwsPendingSamples > 0) clearKwsPending();
      return;
    }
    kwsPending.push(pcm);
    kwsPendingSamples += pcm.length;
    if (kwsPendingSamples >= KWS_CHUNK_SAMPLES) void drainKws();
  };

  /** 查询模型状态：不在就触发下载。 */
  const ensureModel = async (): Promise<boolean> => {
    prep = 'checking';
    refreshStatus();
    try {
      const res = await fetch(ROUTE_PATH + '/wake/status');
      const body = (await res.json()) as { ok?: unknown; model?: { ready?: unknown; error?: unknown } } | null;
      if (body && body.model && body.model.ready === true) {
        prep = 'ready';
        prepDetail = undefined;
        refreshStatus();
        return true;
      }
      prep = 'downloading';
      refreshStatus();
      const dl = await fetch(ROUTE_PATH + '/wake/model/download', { method: 'POST' });
      const after = (await dl.json()) as {
        ok?: unknown;
        model?: { ready?: unknown; error?: unknown };
      } | null;
      if (after && after.model && after.model.ready === true) {
        prep = 'ready';
        prepDetail = undefined;
        refreshStatus();
        return true;
      }
      prep = 'error';
      prepDetail = typeof after?.model?.error === 'string' ? after.model.error : '模型下载失败';
    } catch (e) {
      prep = 'error';
      prepDetail = e instanceof Error ? e.message : String(e);
    }
    refreshStatus();
    return false;
  };

  /** 串行化模型准备：多个触发共享同一次 ensureModel。 */
  const isModelReady = (): boolean => prep === 'ready';
  const prepareModel = async (): Promise<boolean> => {
    if (isModelReady()) return true;
    if (preparing) {
      while (preparing) await sleep(150);
      return isModelReady();
    }
    preparing = true;
    try {
      return await ensureModel();
    } finally {
      preparing = false;
    }
  };

  /** 停止采集与会话（关闭开关/卸载时）。 */
  const stopEverything = (): void => {
    if (capture !== null) {
      capture.stop();
      capture = null;
    }
    starting = false;
    captureError = null;
    captureErrorDetail = undefined;
    armedUntil = 0;
    conversing = false;
    busy = false;
    if (session !== null) {
      session.handle.listen(false);
      session = null;
    }
    clearKwsPending();
    void fetch(ROUTE_PATH + '/wake/session/close?session=' + encodeURIComponent(sessionId), { method: 'POST' }).catch(
      () => {},
    );
  };

  /** 在监听窗口内启动采集：确认模型就绪后开始采音；窗口已过期就不启动。 */
  const activate = async (): Promise<void> => {
    if (disposed || cfg === undefined || !cfg.enabled) return;
    if (!isArmed() && !conversing) return;
    if (prep !== 'ready') {
      const ready = await prepareModel();
      if (!ready || disposed || cfg === undefined || !cfg.enabled) return;
    }
    if (!isArmed() && !conversing) return;
    // 同一时刻只有一个监听者：display=desktop/both 由桌面小窗负责，本页不采音。
    if (targetDisplay() !== 'web') {
      if (capture !== null) {
        capture.stop();
        capture = null;
      }
      refreshStatus();
      return;
    }
    if (capture !== null || starting) return;
    starting = true;
    captureError = null;
    refreshStatus();
    try {
      const started = await startWakeCapture(onFrame);
      if (disposed || cfg === undefined || !cfg.enabled) {
        started.stop();
        return;
      }
      capture = started;
      log('语音唤醒监听中');
    } catch (e) {
      capture = null;
      captureError = 'no-permission';
      captureErrorDetail = e instanceof Error ? e.message : String(e);
      warn('麦克风不可用：' + (captureErrorDetail ?? ''));
    } finally {
      starting = false;
      refreshStatus();
    }
  };

  /** 应用最新配置。 */
  const applyConfig = (next: WakeConfig | undefined): void => {
    if (disposed) return;
    const wasEnabled = cfg?.enabled === true;
    cfg = next;
    if (next === undefined || !next.enabled) {
      if (wasEnabled || capture !== null) stopEverything();
      prep = 'idle';
      prepDetail = undefined;
      refreshStatus();
      return;
    }
    refreshStatus();
    // 启用只代表「功能可用」，不再自动开监听；模型在后台准备好，等用户点击宠物后再开始采集。
    if (prep === 'idle' || prep === 'error') void prepareModel().then(() => refreshStatus());
  };

  /** 开始（或延长）监听窗口：点击宠物触发；立即尝试开始采集。 */
  const arm = (): void => {
    if (disposed || cfg === undefined || !cfg.enabled) return;
    if (conversing || busy) return;
    if (targetDisplay() !== 'web') return;
    armedUntil = Date.now() + cfg.armTimeoutMs;
    if (captureError !== null) {
      captureError = null;
      captureErrorDetail = undefined;
    }
    clearKwsPending();
    log('开始监听（' + Math.round(cfg.armTimeoutMs / 1000) + 's 内说唤醒词）');
    void activate();
    refreshStatus();
  };
  armCurrent = arm;

  const offConfig = subscribeWakeConfig(applyConfig);
  const offVoice = subscribeVoiceUtterance((event) => {
    voiceSpeaking = event.kind === 'start';
    if (voiceSpeaking) clearKwsPending();
    refreshStatus();
  });
  // 状态刷新拍：冷却到点、对话窗开关等没有事件，靠低频拍更新设置页的状态行。
  const tick = setInterval(() => {
    if (cfg?.enabled !== true) return;
    // 监听窗口到期：没等到唤醒词就自动停止采集（释放麦克风），等用户再次点击宠物。
    if (armedUntil > 0 && Date.now() >= armedUntil && session === null && !conversing) {
      armedUntil = 0;
      if (capture !== null) {
        capture.stop();
        capture = null;
      }
      clearKwsPending();
      log('监听窗口结束（超时），已停止监听');
    }
    refreshStatus();
  }, 500);

  return () => {
    disposed = true;
    if (armCurrent === arm) armCurrent = null;
    clearInterval(tick);
    offConfig();
    offVoice();
    stopEverything();
    setWakeStatus('disabled');
  };
}
