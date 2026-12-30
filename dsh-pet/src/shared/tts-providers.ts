/**
 * 第三方 TTS 服务商的配置契约（顶层 `ttsProviders` 段）：火山引擎（豆包语音）、小米 MiMo、BreezeBlue。
 *
 * 宿主用它归一/校验配置与读取凭据，客户端设置页用它渲染与保存表单；不联网、不碰文件。
 * 凭据只存在本机用户配置 `$DSH_HOME/dsh-pet/main-config.jsonc` 里（与其它用户级配置同处）。
 * @module dsh-pet/src/shared/tts-providers
 */

/** 火山引擎（豆包语音）TTS 凭据；写入 `$DSH_HOME/dsh-pet/main-config.jsonc` 的 `ttsProviders.volc`。 */
export interface VolcTtsConfig {
  /** 应用标识 AppID（火山控制台 → 豆包语音）。 */
  readonly appId: string;
  /** 应用令牌 Access Token。 */
  readonly token: string;
  /** 业务集群；默认 `volcano_tts`。 */
  readonly cluster: string;
}

/** 小米 MiMo TTS 凭据。 */
export interface XiaomiTtsConfig {
  /** MiMo 开放平台 API Key（请求头 `api-key`）。 */
  readonly apiKey: string;
  /** 模型 id；默认 `mimo-v2.5-tts`。 */
  readonly model: string;
}

/** BreezeBlue TTS 凭据。 */
export interface BreezeblueTtsConfig {
  /** Developer API Key（请求头 `xi-api-key`）。 */
  readonly apiKey: string;
  /** 模型 id；留空 = 服务端默认。 */
  readonly model: string;
  /** 使用的音色 voice_id 列表（`voc_...`）；留空用内置示例音色。 */
  readonly voiceIds: readonly string[];
}

/** `ttsProviders` 段的归一配置。 */
export interface TtsProvidersConfig {
  readonly volc: VolcTtsConfig;
  readonly xiaomi: XiaomiTtsConfig;
  readonly breezeblue: BreezeblueTtsConfig;
}

/** 默认值（全空凭据 = 未配置）。 */
export const TTS_PROVIDERS_DEFAULTS: TtsProvidersConfig = {
  volc: { appId: '', token: '', cluster: 'volcano_tts' },
  xiaomi: { apiKey: '', model: 'mimo-v2.5-tts' },
  breezeblue: { apiKey: '', model: '', voiceIds: [] },
};

/** 单个凭据字段最大长度（码点）。 */
export const TTS_PROVIDER_FIELD_MAX = 500;
/** BreezeBlue 音色 id 条数上限与单条最大长度。 */
export const BREEZEBLUE_VOICE_IDS_MAX = 50;
export const BREEZEBLUE_VOICE_ID_MAX = 120;

/** 取对象形式的值；非对象给空对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** trim 后的字符串；非字符串或空串回默认值，超长截断到上限。 */
function str(value: unknown, fallback: string, max = TTS_PROVIDER_FIELD_MAX): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed === '') return fallback;
  return [...trimmed].length > max ? trimmed.slice(0, max) : trimmed;
}

/**
 * 把任意值归一成完整的 {@link TtsProvidersConfig}：缺失/非法字段回默认值，字符串 trim。
 *
 * @param raw - 配置里的 `ttsProviders` 段。
 * @returns 填满的配置；永远不抛错。
 */
export function normalizeTtsProviders(raw: unknown): TtsProvidersConfig {
  const o = asRecord(raw);
  const v = asRecord(o.volc);
  const x = asRecord(o.xiaomi);
  const b = asRecord(o.breezeblue);
  const rawIds = Array.isArray(b.voiceIds) ? b.voiceIds : [];
  const voiceIds = rawIds
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item !== '' && [...item].length <= BREEZEBLUE_VOICE_ID_MAX)
    .slice(0, BREEZEBLUE_VOICE_IDS_MAX);
  return {
    volc: {
      appId: str(v.appId, TTS_PROVIDERS_DEFAULTS.volc.appId),
      token: str(v.token, TTS_PROVIDERS_DEFAULTS.volc.token),
      cluster: str(v.cluster, TTS_PROVIDERS_DEFAULTS.volc.cluster, 100),
    },
    xiaomi: {
      apiKey: str(x.apiKey, TTS_PROVIDERS_DEFAULTS.xiaomi.apiKey),
      model: str(x.model, TTS_PROVIDERS_DEFAULTS.xiaomi.model, 100),
    },
    breezeblue: {
      apiKey: str(b.apiKey, TTS_PROVIDERS_DEFAULTS.breezeblue.apiKey),
      model: str(b.model, TTS_PROVIDERS_DEFAULTS.breezeblue.model, 100),
      voiceIds,
    },
  };
}

/**
 * 配置段是否合法：对象；已知子段若出现必须是对象；字段类型与长度正确；未知字段忽略。
 *
 * @param value - 待校验的 `ttsProviders` 段。
 * @returns 是否可以作为配置值接受。
 */
export function ttsProvidersValid(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  const stringOk = (v: unknown, max: number): boolean => typeof v === 'string' && [...v.trim()].length <= max;
  for (const key of ['volc', 'xiaomi', 'breezeblue'] as const) {
    if (o[key] === undefined) continue;
    if (!o[key] || typeof o[key] !== 'object' || Array.isArray(o[key])) return false;
  }
  const v = o.volc === undefined ? undefined : (o.volc as Record<string, unknown>);
  if (v !== undefined) {
    for (const key of ['appId', 'token'] as const) {
      if (v[key] !== undefined && !stringOk(v[key], TTS_PROVIDER_FIELD_MAX)) return false;
    }
    if (v.cluster !== undefined && !stringOk(v.cluster, 100)) return false;
  }
  const x = o.xiaomi === undefined ? undefined : (o.xiaomi as Record<string, unknown>);
  if (x !== undefined) {
    if (x.apiKey !== undefined && !stringOk(x.apiKey, TTS_PROVIDER_FIELD_MAX)) return false;
    if (x.model !== undefined && !stringOk(x.model, 100)) return false;
  }
  const b = o.breezeblue === undefined ? undefined : (o.breezeblue as Record<string, unknown>);
  if (b !== undefined) {
    if (b.apiKey !== undefined && !stringOk(b.apiKey, TTS_PROVIDER_FIELD_MAX)) return false;
    if (b.model !== undefined && !stringOk(b.model, 100)) return false;
    if (b.voiceIds !== undefined) {
      if (!Array.isArray(b.voiceIds) || b.voiceIds.length > BREEZEBLUE_VOICE_IDS_MAX) return false;
      for (const id of b.voiceIds) {
        if (typeof id !== 'string') return false;
        const trimmed = id.trim();
        if (trimmed === '' || [...trimmed].length > BREEZEBLUE_VOICE_ID_MAX) return false;
      }
    }
  }
  return true;
}
