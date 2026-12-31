/**
 * 语音表演指令（TTS instructions）：按 BreezeBlue voice-instruction-prompting 的口径，
 * 用 2–3 个方向（情境 / 意图 / 情绪强度 / 节奏重音 / 声音状态）描述一句话该怎么念。
 *
 * 宿主侧：LLM 生成失败或超时时用这里的启发式兜底；解析/校验 LLM 返回的 JSON（`{text, instructions}`）。
 * 纯函数、不联网；指令与正文使用同一种语言，长度不超过 {@link SPEECH_INSTRUCTION_MAX} 字符。
 * @module dsh-pet/src/shared/voice-instructions
 */

/** 指令长度上限（字符/码点），与 BreezeBlue 文档一致。 */
export const SPEECH_INSTRUCTION_MAX = 1000;

/**
 * 判断正文的主要语言：汉字数量 ≥ 拉丁字母数量 → zh，否则 en。
 *
 * @param text - 待朗读正文。
 * @returns `'zh'` 或 `'en'`。
 */
export function detectSpeechLanguage(text: string): 'zh' | 'en' {
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return cjk >= latin ? 'zh' : 'en';
}

/** 中文关键词 → 指令（按优先级从具体到宽泛）。 */
const ZH_RULES: readonly { readonly test: RegExp; readonly instruction: string }[] = [
  {
    test: /(哈哈|嘿嘿|好耶|太棒|开心|高兴|兴奋|棒极|真棒|喜欢|爱你|么么|耶)/,
    instruction: '用开心、兴奋的语气说，语调明亮上扬，语速略快，带着笑意，像藏不住喜悦。',
  },
  {
    test: /(对不起|抱歉|不好意思|愧疚|遗憾|难过|伤心|委屈|呜呜|失落)/,
    instruction: '用温柔而略带歉意、失落的语气说，语速放慢，声音放轻，像在认真安慰对方。',
  },
  {
    test: /(别担心|没事的|我在呢|抱抱|辛苦了|慢慢来|会好的|别怕)/,
    instruction: '用温柔、安抚的语气说，语速放缓，声音稳定而柔和，让对方感到安心。',
  },
  { test: /(生气|气死|哼|不满|讨厌|过分)/, instruction: '用略带不满和生气的语气说，语气加重但有所克制，不喊叫。' },
  {
    test: /(害羞|脸红|才不是|不好意思|别夸|不要看)/,
    instruction: '用害羞、不好意思的语气说，声音放轻，带点犹豫和腼腆。',
  },
  {
    test: /(好困|困死|想睡|晚安|哈欠|睡觉|呼…|呼\.\.\.)/,
    instruction: '用困倦、轻柔的语气说，语速放慢，声音放松，像快要睡着。',
  },
  {
    test: /(早安|早上好|你好|晚上好|嗨|哈喽|好久不见|欢迎回来)/,
    instruction: '用亲切、温暖的语气说，像见到熟悉的朋友一样，带着微笑。',
  },
  {
    test: /(哇|真的吗|好厉害|太神奇|竟然|居然|惊讶)/,
    instruction: '用惊讶、好奇的语气说，语调起伏明显，带着出乎意料的感觉。',
  },
];

/** 英文关键词 → 指令。 */
const EN_RULES: readonly { readonly test: RegExp; readonly instruction: string }[] = [
  {
    test: /\b(haha|yay|awesome|great|happy|excited|love you|amazing|wonderful)\b/i,
    instruction: 'Say it happily and excitedly, with bright rising energy, a light laugh, and a slightly faster pace.',
  },
  {
    test: /\b(sorry|apologize|unfortunately|sad|miss you|regret)\b/i,
    instruction: 'Say it softly and apologetically, slower and gentler, as if comforting a friend.',
  },
  {
    test: /\b(don'?t worry|it'?s okay|i'?m here|take your time|it will be fine)\b/i,
    instruction: 'Say it in a warm, reassuring tone, steady and calm, as if comforting someone you care about.',
  },
  {
    test: /\b(angry|annoyed|hate|unfair|how dare)\b/i,
    instruction: 'Say it with a touch of irritation, slightly firmer, but restrained and not shouting.',
  },
  {
    test: /\b(shy|embarrassed|blush|don'?t look)\b/i,
    instruction: 'Say it shyly and softly, with a little hesitation, as if embarrassed.',
  },
  {
    test: /\b(sleepy|good night|tired|yawn)\b/i,
    instruction: 'Say it sleepily and softly, slower and relaxed, as if about to fall asleep.',
  },
  {
    test: /\b(hello|hi|good morning|good evening|welcome back|nice to see you)\b/i,
    instruction: 'Say it warmly and friendly, like greeting someone close, with a smile.',
  },
  {
    test: /\b(wow|really|no way|unbelievable|surprising)\b/i,
    instruction: 'Say it with surprised curiosity, an expressive rising tone, as if caught off guard.',
  },
];

/**
 * 启发式兜底：按标点与关键词猜一个合适的朗读指令（同正文语言）。
 *
 * @param text - 待朗读正文。
 * @returns 符合 BreezeBlue 口径的中文/英文指令。
 */
export function inferSpeechInstructions(text: string): string {
  const lang = detectSpeechLanguage(text);
  const rules = lang === 'zh' ? ZH_RULES : EN_RULES;
  for (const rule of rules) {
    if (rule.test.test(text)) return rule.instruction;
  }
  if (/[?？]\s*$/.test(text)) {
    return lang === 'zh'
      ? '用带着好奇、轻轻上扬的语气说，像在认真向对方提问，语速自然。'
      : 'Say it with a curious, gently rising tone, as if sincerely asking a question.';
  }
  if (/[!！]\s*$/.test(text)) {
    return lang === 'zh'
      ? '用轻快、有精神的语气说，语调稍上扬，带着活泼的感觉。'
      : 'Say it with lively, upbeat energy and a slightly lifted tone.';
  }
  return lang === 'zh'
    ? '用自然、亲切、像朋友聊天的语气说，语速适中，语气轻松。'
    : 'Say it in a natural, friendly conversational tone at a relaxed pace.';
}

/**
 * 解析 LLM 生成的表演指令：接受 JSON `{text, instructions}`（可带 ```json 代码围栏）或纯文本指令。
 * 空串/非法/超过 1000 字符返回 undefined，由调用方回退到启发式。
 *
 * @param raw - 模型输出原文。
 * @returns trim 后的指令；不可用时 undefined。
 */
export function parseSpeechInstructions(raw: string): string | undefined {
  let body = raw.trim();
  // 去掉常见的 ```json ... ``` 代码围栏
  const fence = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/u.exec(body);
  if (fence !== null && fence[1] !== undefined) body = fence[1].trim();
  let instructions = body;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === 'object') {
      const value = (parsed as { instructions?: unknown }).instructions;
      if (typeof value !== 'string') return undefined;
      instructions = value;
    }
  } catch {
    /* 不是 JSON：当纯文本指令用 */
  }
  instructions = instructions.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  if (instructions === '' || [...instructions].length > SPEECH_INSTRUCTION_MAX) return undefined;
  return instructions;
}
