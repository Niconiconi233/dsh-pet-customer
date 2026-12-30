/**
 * 火山引擎·豆包语音 TTS：把「HTTP 非流式接口 V1」接到注册表的 `VoiceProvider` 契约上。
 * 鉴权用控制台的 AppID + Access Token（`Authorization: Bearer;<token>`），cluster 默认 `volcano_tts`。
 * 响应里的 `data` 是 base64 mp3；`code !== 3000` 一律按失败抛错（错误信息含上游 message）。
 * 音色（voice_type）需要在火山控制台开通；未开通会返回错误码（如 3050 音色不存在）。
 * @module dsh-pet/src/host/voice/builtin-volc
 */
import { randomUUID } from 'node:crypto';
import { listCatalog, registerVoiceProvider } from './registry.ts';
import { limitedVoiceId, type SynthInput, type VoiceInfo, type VoiceProvider } from './types.ts';

/** 内置实现的 id；配置里的音色写作 `volc/<voice_type>`。 */
export const VOLC_TTS_PROVIDER_ID = 'volc';

/** 接口地址（HTTP 非流式 V1，一次性返回 base64 音频）。 */
export const VOLC_TTS_ENDPOINT = 'https://openspeech.bytedance.com/api/v1/tts';

/** 内置音色（火山 voice_type）：Common 场景里较常开通的几档；未授权的音色调用会被上游拒绝。 */
export const VOLC_VOICES: readonly VoiceInfo[] = [
  { id: 'zh_female_cancan_mars_bigtts', name: '灿灿', tag: '女 · 通用（豆包推荐）' },
  { id: 'zh_female_shuangkuaisisi_moon_bigtts', name: '爽快思思', tag: '女 · 活泼' },
  { id: 'zh_male_xudong_conversation_wvae_bigtts', name: '快乐小东', tag: '男 · 活泼' },
  { id: 'zh_male_shenyeboke_moon_bigtts', name: '深夜播客', tag: '男 · 沉稳' },
  { id: 'zh_male_ahu_conversation_wvae_bigtts', name: '阿虎', tag: '男 · 对话' },
  { id: 'zh_male_M392_conversation_wvae_bigtts', name: 'M392', tag: '男 · 对话' },
];

/** 火山 TTS 凭据（每次合成现读，改配置不必重启）。 */
export interface VolcTtsConfig {
  readonly appId?: string;
  readonly token?: string;
  readonly cluster?: string;
}

/** 取凭据的回调；每次合成都调一次。 */
type ConfigGetter = () => VolcTtsConfig;

/**
 * 造火山 TTS 实现。
 *
 * @param deps.config - 取当前凭据。
 * @returns 注册表认得的内置实现。
 */
export function createVolcTtsProvider(deps: { config: ConfigGetter }): VoiceProvider {
  return {
    id: VOLC_TTS_PROVIDER_ID,
    name: '火山引擎 · 豆包语音',
    voices: VOLC_VOICES,
    format: 'mp3',
    timeoutMs: 30_000,
    async synthesize({ text, voice, rate, signal }: SynthInput): Promise<Uint8Array> {
      const c = deps.config();
      const appId = (c.appId ?? '').trim();
      const token = (c.token ?? '').trim();
      const cluster = (c.cluster ?? '').trim() || 'volcano_tts';
      if (!appId || !token)
        throw new Error('火山 TTS 未配置：请到 设置 → 桌宠配置 → TTS 服务商配置 填写 AppID 与 Token');
      // speed_ratio：0.2–3，1 = 原速；契约的 rate 是百分比（-50..100）。
      const speed = Math.min(3, Math.max(0.2, 1 + rate / 100));
      const res = await fetch(VOLC_TTS_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer;${token}` },
        body: JSON.stringify({
          app: { appid: appId, token, cluster },
          user: { uid: 'dsh-pet' },
          audio: { voice_type: voice, encoding: 'mp3', speed_ratio: speed },
          request: { reqid: randomUUID(), text, text_type: 'plain', operation: 'query' },
        }),
        signal,
      });
      if (!res.ok) throw new Error(`volc tts HTTP ${res.status}`);
      const json = (await res.json().catch(() => null)) as { code?: unknown; message?: unknown; data?: unknown } | null;
      if (!json || json.code !== 3000 || typeof json.data !== 'string') {
        throw new Error(`volc tts ${String(json?.code ?? 'bad-response')}: ${String(json?.message ?? '响应格式异常')}`);
      }
      const bytes = Buffer.from(json.data, 'base64');
      if (bytes.byteLength === 0) throw new Error('volc tts 返回空音频');
      return new Uint8Array(bytes);
    },
  };
}

/**
 * 确保火山 TTS 实现在注册表里；重复调用无副作用（多次装配、热重载都会经过这里）。
 *
 * @param deps.config - 取凭据的回调。
 */
export function ensureVolcTtsProvider(deps: { config: ConfigGetter }): void {
  if (listCatalog().providers.some((p) => p.id === VOLC_TTS_PROVIDER_ID)) return;
  registerVoiceProvider(createVolcTtsProvider(deps));
}

/** 测试/调用方用的限定 id 样例。 */
export const VOLC_FIRST_VOICE_ID = limitedVoiceId(VOLC_TTS_PROVIDER_ID, VOLC_VOICES[0]?.id ?? '');
