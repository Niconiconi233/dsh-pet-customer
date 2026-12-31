/**
 * BreezeBlue TTS：把 `POST /v1/text-to-speech/{voice_id}?output_format=mp3` 接到 `VoiceProvider` 契约上。
 * 鉴权请求头 `xi-api-key: <BREEZE_API_KEY>`；voice_id 是 BreezeBlue 的音色 id（`voc_...`）。
 * BreezeBlue 的音色按账号提供（`GET /v1/voices` 查询），所以音色清单由配置 `ttsProviders.breezeblue.voiceIds`
 * 提供（live getter，改配置立即可见）；未配置时退回一个文档示例音色占位。响应 200 是音频字节（mp3）。
 * @module dsh-pet/src/host/voice/builtin-breezeblue
 */
import { listCatalog, registerVoiceProvider } from './registry.ts';
import { limitedVoiceId, type SynthInput, type VoiceInfo, type VoiceProvider } from './types.ts';

/** 内置实现的 id；配置里的音色写作 `breezeblue/<voice_id>`。 */
export const BREEZEBLUE_TTS_PROVIDER_ID = 'breezeblue';

/** BreezeBlue Developer API 根地址。 */
export const BREEZEBLUE_TTS_BASE = 'https://api.breeze.blue/v1/text-to-speech/';

/** 未配置 voiceIds 时的占位音色（取自 BreezeBlue 文档示例，公共目录 voice_id）。 */
export const BREEZEBLUE_DEFAULT_VOICE_ID = 'voc_8rsb3nhb7645';

/** BreezeBlue TTS 凭据（每次合成现读）。 */
export interface BreezeblueTtsConfig {
  readonly apiKey?: string;
  readonly model?: string;
  readonly voiceIds?: readonly string[];
}

/** 取凭据的回调；每次合成都调一次。 */
type ConfigGetter = () => BreezeblueTtsConfig;

/** 由当前配置得到音色清单（live getter 用）。 */
function voicesOf(cfg: BreezeblueTtsConfig): readonly VoiceInfo[] {
  const configured = (cfg.voiceIds ?? []).map((id) => id.trim()).filter((id) => id !== '');
  const ids = configured.length > 0 ? configured : [BREEZEBLUE_DEFAULT_VOICE_ID];
  const uniq: string[] = [];
  for (const id of ids) if (!uniq.includes(id)) uniq.push(id);
  return uniq.map((id) => ({
    id,
    name: id,
    tag: configured.length > 0 ? undefined : '示例音色（请在配置里换成你的 voice_id）',
  }));
}

/**
 * 造 BreezeBlue TTS 实现。
 *
 * @param deps.config - 取当前凭据。
 * @returns 注册表认得的内置实现。
 */
export function createBreezeblueTtsProvider(deps: { config: ConfigGetter }): VoiceProvider {
  return {
    id: BREEZEBLUE_TTS_PROVIDER_ID,
    name: 'BreezeBlue',
    get voices(): readonly VoiceInfo[] {
      try {
        return voicesOf(deps.config());
      } catch {
        // 注册校验发生在插件 apply 早期，测试/特殊环境下配置可能还读不到：退回占位音色，
        // 之后每次读取再按配置现算（真实运行时正常读取）。
        return voicesOf({});
      }
    },
    format: 'mp3',
    timeoutMs: 60_000,
    acceptsInstructions: true,
    async synthesize({ text, voice, instructions, signal }: SynthInput): Promise<Uint8Array> {
      const c = deps.config();
      const apiKey = (c.apiKey ?? '').trim();
      const model = (c.model ?? '').trim();
      if (!apiKey) throw new Error('BreezeBlue TTS 未配置：请到 设置 → 桌宠配置 → TTS 服务商配置 填写 API Key');
      const body: Record<string, unknown> = { text };
      if (model !== '') body.model_id = model;
      // BreezeBlue voice-instruction-prompting：instructions 写表演方向；voice_settings.guidance_scale
      // 控制遵循强度（文档建议表达性段落 1–3，这里取 2）。
      if (instructions !== undefined && instructions.trim() !== '') {
        body.instructions = instructions;
        body.voice_settings = { guidance_scale: 2 };
      }
      const res = await fetch(BREEZEBLUE_TTS_BASE + encodeURIComponent(voice) + '?output_format=mp3', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'xi-api-key': apiKey },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`breezeblue tts HTTP ${res.status}${detail ? ': ' + detail.slice(0, 300) : ''}`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength === 0) throw new Error('breezeblue tts 返回空音频');
      return bytes;
    },
  };
}

/**
 * 确保 BreezeBlue TTS 实现在注册表里；重复调用无副作用。
 *
 * @param deps.config - 取凭据的回调。
 */
export function ensureBreezeblueTtsProvider(deps: { config: ConfigGetter }): void {
  if (listCatalog().providers.some((p) => p.id === BREEZEBLUE_TTS_PROVIDER_ID)) return;
  registerVoiceProvider(createBreezeblueTtsProvider(deps));
}

/** 测试/调用方用的限定 id 样例。 */
export const BREEZEBLUE_FIRST_VOICE_ID = limitedVoiceId(BREEZEBLUE_TTS_PROVIDER_ID, BREEZEBLUE_DEFAULT_VOICE_ID);
