/**
 * 语音唤醒的共享契约：配置形状、默认值、校验、关键词生成与 ASR 文本去唤醒词。
 *
 * 两端同一份口径：宿主用它校验配置与生成 keywords 文件，客户端用它解析成品配置与处理识别文本。
 * 不认识拼音库：默认唤醒词预先内置好 sherpa-onnx 的拼音 token 行；自定义唤醒词走 `keywords` 原始行。
 * @module dsh-pet/src/shared/wake
 */

/** 语音唤醒配置（顶层 `wake` 段）。 */
export interface WakeConfig {
  /** 总开关；关闭时不申请麦克风、不启动监听。 */
  readonly enabled: boolean;
  /** 唤醒词（展示与去前缀用）；默认「大肥鱼」。 */
  readonly phrase: string;
  /** KWS 阈值 0–1，越高越难触发。 */
  readonly threshold: number;
  /** 命中后的冷却（ms）。 */
  readonly cooldownMs: number;
  /** 宠物睡着时是否顺便叫醒。 */
  readonly wakeFromSleep: boolean;
  /** 尾静音多久算说完（ms）。 */
  readonly silenceMs: number;
  /** 单次聆听上限（ms）。 */
  readonly maxListenMs: number;
  /** 短于它的语音按误触丢弃（ms）。 */
  readonly minSpeechMs: number;
  /** 唤醒命中后的应答语（配了 TTS 就念出来，否则只弹文字气泡）。 */
  readonly greetingText: string;
  /** 对话结束时宠物的回复语。 */
  readonly byeText: string;
  /** 结束词：对话中用户说出这些词就结束本次对话。 */
  readonly endPhrases: readonly string[];
  /** 对话模式里等用户开口的最长时间（ms）；超时自动退回唤醒词监听。 */
  readonly conversationIdleMs: number;
  /** 点击宠物后监听唤醒词的窗口时长（ms）：窗口内没听到唤醒词就自动停止监听（释放麦克风）。 */
  readonly armTimeoutMs: number;
}

/** 内置默认值。 */
export const WAKE_DEFAULTS: WakeConfig = {
  enabled: false,
  phrase: '大肥鱼',
  threshold: 0.25,
  cooldownMs: 2000,
  wakeFromSleep: true,
  silenceMs: 800,
  maxListenMs: 20000,
  minSpeechMs: 300,
  greetingText: '爸爸我在',
  byeText: '好的',
  endPhrases: ['退下吧'],
  conversationIdleMs: 8000,
  armTimeoutMs: 30000,
};

/** 允许取值范围（校验与夹取共用）。 */
export const WAKE_LIMITS = {
  threshold: [0, 1],
  cooldownMs: [0, 60000],
  silenceMs: [200, 5000],
  maxListenMs: [1000, 120000],
  minSpeechMs: [100, 5000],
  conversationIdleMs: [1000, 60000],
  armTimeoutMs: [5000, 300000],
} as const;

/** 短语最大长度（码点）。 */
export const WAKE_PHRASE_MAX = 12;

/** 应答语/结束语最大长度（码点）。 */
export const WAKE_REPLY_TEXT_MAX = 200;

/** 结束词条数与单条最大长度。 */
export const WAKE_END_PHRASES_MAX = 20;
export const WAKE_END_PHRASE_MAX = 50;

/**
 * 默认唤醒词的 sherpa-onnx 关键词行（第 4 通道模型 tokens.txt 的拼音 token）。
 * 「大肥鱼」= d à f éi y ú；已用模型实测命中。
 */
export const WAKE_KEYWORD_PRESETS: Readonly<Record<string, string>> = {
  大肥鱼: 'd à f éi y ú @大肥鱼',
};

/**
 * 把任意值归一成完整的 {@link WakeConfig}：缺省/类型不对的字段取默认值，数值夹到合法范围。
 *
 * @param raw - 配置里的 `wake` 段（可能缺失或残缺）。
 * @returns 填满的配置；永远不抛错。
 */
export function normalizeWakeConfig(raw: unknown): WakeConfig {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const bool = (v: unknown, def: boolean): boolean => (typeof v === 'boolean' ? v : def);
  const num = (v: unknown, def: number, min: number, max: number): number => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
  };
  const phraseRaw = typeof o.phrase === 'string' ? o.phrase.trim() : '';
  const phrase = phraseRaw === '' || [...phraseRaw].length > WAKE_PHRASE_MAX ? WAKE_DEFAULTS.phrase : phraseRaw;
  const text = (v: unknown, def: string): string => {
    if (typeof v !== 'string') return def;
    const trimmed = v.trim();
    if (trimmed === '' || [...trimmed].length > WAKE_REPLY_TEXT_MAX) return def;
    return trimmed;
  };
  const phrasesRaw = Array.isArray(o.endPhrases) ? o.endPhrases : [];
  const endPhrases = phrasesRaw
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim())
    .filter((x) => x !== '' && [...x].length <= WAKE_END_PHRASE_MAX)
    .slice(0, WAKE_END_PHRASES_MAX);
  return {
    enabled: bool(o.enabled, WAKE_DEFAULTS.enabled),
    phrase,
    threshold: num(o.threshold, WAKE_DEFAULTS.threshold, WAKE_LIMITS.threshold[0], WAKE_LIMITS.threshold[1]),
    cooldownMs: Math.round(
      num(o.cooldownMs, WAKE_DEFAULTS.cooldownMs, WAKE_LIMITS.cooldownMs[0], WAKE_LIMITS.cooldownMs[1]),
    ),
    wakeFromSleep: bool(o.wakeFromSleep, WAKE_DEFAULTS.wakeFromSleep),
    silenceMs: Math.round(
      num(o.silenceMs, WAKE_DEFAULTS.silenceMs, WAKE_LIMITS.silenceMs[0], WAKE_LIMITS.silenceMs[1]),
    ),
    maxListenMs: Math.round(
      num(o.maxListenMs, WAKE_DEFAULTS.maxListenMs, WAKE_LIMITS.maxListenMs[0], WAKE_LIMITS.maxListenMs[1]),
    ),
    minSpeechMs: Math.round(
      num(o.minSpeechMs, WAKE_DEFAULTS.minSpeechMs, WAKE_LIMITS.minSpeechMs[0], WAKE_LIMITS.minSpeechMs[1]),
    ),
    greetingText: text(o.greetingText, WAKE_DEFAULTS.greetingText),
    byeText: text(o.byeText, WAKE_DEFAULTS.byeText),
    endPhrases: endPhrases.length > 0 ? endPhrases : WAKE_DEFAULTS.endPhrases,
    conversationIdleMs: Math.round(
      num(
        o.conversationIdleMs,
        WAKE_DEFAULTS.conversationIdleMs,
        WAKE_LIMITS.conversationIdleMs[0],
        WAKE_LIMITS.conversationIdleMs[1],
      ),
    ),
    armTimeoutMs: Math.round(
      num(o.armTimeoutMs, WAKE_DEFAULTS.armTimeoutMs, WAKE_LIMITS.armTimeoutMs[0], WAKE_LIMITS.armTimeoutMs[1]),
    ),
  };
}

/**
 * 配置段是否合法：对象；已知字段若出现必须类型正确且在范围内；未知字段忽略。
 * 与读取侧口径一致：非法 → 整段回落默认并告警。
 *
 * @param value - 待校验的 `wake` 段。
 * @returns 是否可以作为配置值接受。
 */
export function wakeConfigValid(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  for (const key of ['enabled', 'wakeFromSleep'] as const) {
    if (o[key] !== undefined && typeof o[key] !== 'boolean') return false;
  }
  if (o.phrase !== undefined) {
    if (typeof o.phrase !== 'string') return false;
    const trimmed = o.phrase.trim();
    if (trimmed === '' || [...trimmed].length > WAKE_PHRASE_MAX) return false;
  }
  for (const key of Object.keys(WAKE_LIMITS) as (keyof typeof WAKE_LIMITS)[]) {
    const v = o[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v)) return false;
    const [min, max] = WAKE_LIMITS[key];
    if (v < min || v > max) return false;
  }
  if (o.keywords !== undefined) {
    if (typeof o.keywords !== 'string' || o.keywords.length > 4096) return false;
  }
  for (const key of ['greetingText', 'byeText'] as const) {
    const v = o[key];
    if (v === undefined) continue;
    if (typeof v !== 'string') return false;
    const trimmed = v.trim();
    if (trimmed === '' || [...trimmed].length > WAKE_REPLY_TEXT_MAX) return false;
  }
  if (o.endPhrases !== undefined) {
    if (!Array.isArray(o.endPhrases) || o.endPhrases.length === 0 || o.endPhrases.length > WAKE_END_PHRASES_MAX) {
      return false;
    }
    for (const p of o.endPhrases) {
      if (typeof p !== 'string') return false;
      const trimmed = p.trim();
      if (trimmed === '' || [...trimmed].length > WAKE_END_PHRASE_MAX) return false;
    }
  }
  return true;
}

/**
 * 本次生效的 sherpa-onnx keywords 文件内容。
 *
 * 顺序：配置里手写的 `keywords` 原始行（自定义唤醒词用）→ 预设表里 phrase 对应的行 → 默认唤醒词行。
 * 每行以 `\n` 结尾；空行会被模型忽略。
 *
 * @param cfg - 归一后的唤醒配置。
 * @param raw - 原始 `wake` 段（为了读可选的 `keywords`）。
 * @returns 可直接写入 keywords.txt 的文本。
 */
export function wakeKeywordLines(cfg: WakeConfig, raw?: unknown): string {
  const rawKeywords =
    raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).keywords === 'string'
      ? ((raw as Record<string, unknown>).keywords as string).trim()
      : '';
  const line = rawKeywords || WAKE_KEYWORD_PRESETS[cfg.phrase] || WAKE_KEYWORD_PRESETS['大肥鱼'] || '';
  return line === '' ? '' : line + '\n';
}

/** 去前缀时要剥掉的唤醒词写法（ASR 常见同音误写）；长的优先。 */
function wakePrefixVariants(phrase: string): string[] {
  const vars = new Set<string>([phrase]);
  if (phrase === '大肥鱼') {
    for (const v of [
      '大飞鱼',
      '大菲鱼',
      '大肥雨',
      '大肥玉',
      '大肥于',
      '大肥语',
      '大飞雨',
      '大飞玉',
      '大非鱼',
      '打肥鱼',
    ]) {
      vars.add(v);
    }
  }
  const all = [...vars];
  // 再补上长度 ≥2 的后缀：Pre-roll 只录到唤醒词后半段时 ASR 可能只转出「肥鱼」「飞鱼」。
  for (const v of [...vars]) {
    const chars = [...v];
    for (let start = 1; start <= chars.length - 2; start++) all.push(chars.slice(start).join(''));
  }
  return all.filter((v) => [...v].length > 0).sort((a, b) => [...b].length - [...a].length);
}

/**
 * 去掉 ASR 文本开头的唤醒词（容忍同音误写与首尾标点）；剥完为空说明没听到有效内容。
 *
 * @param text - ASR 原文。
 * @param phrase - 唤醒词。
 * @returns 去掉前缀后的正文（已 trim 开头标点空白）。
 */
export function stripWakePhrase(text: string, phrase: string): string {
  let body = text.trim();
  // 去掉开头的空白与标点（保留字母数字汉字）。
  body = body.replace(/^[\s,，。.、!！?？:：;；~～…—-]+/u, '');
  for (const variant of wakePrefixVariants(phrase.trim() || WAKE_DEFAULTS.phrase)) {
    if (body.startsWith(variant)) {
      body = body.slice(variant.length);
      break;
    }
  }
  return body.replace(/^[\s,，。.、!！?？:：;；~～…—-]+/u, '').trim();
}

/** 结束词比对前的归一：去掉空白与常见标点，忽略大小写。 */
function normalizeForMatch(text: string): string {
  return text.replace(/[\s,，。.、!！?？:：;；~～…—"'“”‘’-]+/gu, '').toLowerCase();
}

/**
 * 这句话是不是结束词：ASR 文本归一后与任一结束词完全相同、或以它结尾即算。
 *
 * 容许「好了，退下吧」这类带前缀的说法；只做结尾匹配（句中只是提到结束词不算）。
 *
 * @param text - ASR 识别文本（已去唤醒词）。
 * @param phrases - 结束词列表。
 * @returns 是否应结束本次对话。
 */
export function isWakeEndPhrase(text: string, phrases: readonly string[]): boolean {
  const t = normalizeForMatch(text);
  if (t === '') return false;
  return phrases.some((p) => {
    const n = normalizeForMatch(p);
    return n !== '' && (t === n || t.endsWith(n));
  });
}
