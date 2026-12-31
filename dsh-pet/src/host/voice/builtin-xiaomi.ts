/**
 * 小米 MiMo TTS：把 MiMo 开放平台的 `/v1/chat/completions` 语音合成接到 `VoiceProvider` 契约上。
 * 鉴权请求头 `api-key: <MIMO_API_KEY>`；模型默认 `mimo-v2.5-tts`；
 * 待合成文本放在 `messages` 的 `assistant` 消息里，`audio: { format: 'wav', voice }` 指定音色；
 * 非流式响应的音频在 `choices[0].message.audio.data`（base64 wav）。
 * @module dsh-pet/src/host/voice/builtin-xiaomi
 */
import { listCatalog, registerVoiceProvider } from './registry.ts';
import { limitedVoiceId, type SynthInput, type VoiceInfo, type VoiceProvider } from './types.ts';

/** 内置实现的 id；配置里的音色写作 `xiaomi/<音色>`。 */
export const XIAOMI_TTS_PROVIDER_ID = 'xiaomi';

/** 接口地址（OpenAI 兼容 chat/completions，音频随消息返回）。 */
export const XIAOMI_TTS_ENDPOINT = 'https://api.xiaomimimo.com/v1/chat/completions';

/** 默认模型。 */
export const XIAOMI_TTS_MODEL = 'mimo-v2.5-tts';

/** 内置音色（MiMo-V2.5-TTS 预设音色）。 */
export const XIAOMI_VOICES: readonly VoiceInfo[] = [
  { id: 'mimo_default', name: 'MiMo 默认', tag: '随集群默认' },
  { id: '冰糖', name: '冰糖', tag: '中文 · 女' },
  { id: '茉莉', name: '茉莉', tag: '中文 · 女' },
  { id: '苏打', name: '苏打', tag: '中文 · 男' },
  { id: '白桦', name: '白桦', tag: '中文 · 男' },
  { id: 'Mia', name: 'Mia', tag: '英文 · 女' },
  { id: 'Chloe', name: 'Chloe', tag: '英文 · 女' },
  { id: 'Milo', name: 'Milo', tag: '英文 · 男' },
  { id: 'Dean', name: 'Dean', tag: '英文 · 男' },
];

/** 小米 MiMo TTS 凭据（每次合成现读）。 */
export interface XiaomiTtsConfig {
  readonly apiKey?: string;
  readonly model?: string;
}

/** 取凭据的回调；每次合成都调一次。 */
type ConfigGetter = () => XiaomiTtsConfig;

/**
 * 造小米 MiMo TTS 实现。
 *
 * @param deps.config - 取当前凭据。
 * @returns 注册表认得的内置实现。
 */
export function createXiaomiTtsProvider(deps: { config: ConfigGetter }): VoiceProvider {
  return {
    id: XIAOMI_TTS_PROVIDER_ID,
    name: '小米 MiMo',
    voices: XIAOMI_VOICES,
    format: 'wav',
    timeoutMs: 60_000,
    acceptsInstructions: true,
    async synthesize({ text, voice, instructions, signal }: SynthInput): Promise<Uint8Array> {
      const c = deps.config();
      const apiKey = (c.apiKey ?? '').trim();
      const model = (c.model ?? '').trim() || XIAOMI_TTS_MODEL;
      if (!apiKey) throw new Error('小米 MiMo TTS 未配置：请到 设置 → 桌宠配置 → TTS 服务商配置 填写 API Key');
      // MiMo-V2.5-TTS：朗读正文必须放在 assistant；user 角色是可选的表演/风格指令（不会出现在朗读里）。
      const messages = [
        ...(instructions !== undefined && instructions.trim() !== '' ? [{ role: 'user', content: instructions }] : []),
        { role: 'assistant', content: text },
      ];
      const res = await fetch(XIAOMI_TTS_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'api-key': apiKey },
        body: JSON.stringify({ model, messages, audio: { format: 'wav', voice } }),
        signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`xiaomi tts HTTP ${res.status}${detail ? ': ' + detail.slice(0, 300) : ''}`);
      }
      const json = (await res.json().catch(() => null)) as {
        choices?: { message?: { audio?: { data?: unknown } } }[];
        error?: { message?: unknown };
      } | null;
      const data = json?.choices?.[0]?.message?.audio?.data;
      if (typeof data !== 'string' || data === '') {
        throw new Error(`xiaomi tts 响应缺少音频：${String(json?.error?.message ?? 'unknown')}`);
      }
      const bytes = Buffer.from(data, 'base64');
      if (bytes.byteLength === 0) throw new Error('xiaomi tts 返回空音频');
      return new Uint8Array(bytes);
    },
  };
}

/**
 * 确保小米 MiMo TTS 实现在注册表里；重复调用无副作用。
 *
 * @param deps.config - 取凭据的回调。
 */
export function ensureXiaomiTtsProvider(deps: { config: ConfigGetter }): void {
  if (listCatalog().providers.some((p) => p.id === XIAOMI_TTS_PROVIDER_ID)) return;
  registerVoiceProvider(createXiaomiTtsProvider(deps));
}

/** 测试/调用方用的限定 id 样例。 */
export const XIAOMI_FIRST_VOICE_ID = limitedVoiceId(XIAOMI_TTS_PROVIDER_ID, XIAOMI_VOICES[0]?.id ?? '');
