/**
 * 朗读表演指令：语言判定、启发式兜底与 LLM 返回解析。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SPEECH_INSTRUCTION_MAX,
  detectSpeechLanguage,
  inferSpeechInstructions,
  parseSpeechInstructions,
} from './voice-instructions.ts';

describe('detectSpeechLanguage', () => {
  test('中文 → zh；英文 → en', () => {
    assert.equal(detectSpeechLanguage('爸爸我在，需要我帮忙吗？'), 'zh');
    assert.equal(detectSpeechLanguage('I am here, how can I help?'), 'en');
  });
});

describe('inferSpeechInstructions —— 启发式兜底', () => {
  test('开心/歉意/安抚/好奇问句/默认 各有对应方向', () => {
    assert.match(inferSpeechInstructions('哈哈太好了，真棒！'), /开心|兴奋/);
    assert.match(inferSpeechInstructions('对不起，我来晚了'), /歉意/);
    assert.match(inferSpeechInstructions('别担心，没事的'), /安抚/);
    assert.match(inferSpeechInstructions('今天天气怎么样？'), /好奇|提问/);
    assert.match(inferSpeechInstructions('这是一个普通的句子'), /自然/);
  });
  test('英文正文给出英文指令（与正文同语言）', () => {
    const en = inferSpeechInstructions('Haha that is awesome!');
    assert.match(en, /[A-Za-z]/);
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/);
  });
});

describe('parseSpeechInstructions —— 解析 LLM 输出', () => {
  test('JSON {text, instructions} → 取 instructions', () => {
    assert.equal(
      parseSpeechInstructions('{"text":"你好呀","instructions":"用温柔、开心的语气说，语速稍快。"}'),
      '用温柔、开心的语气说，语速稍快。',
    );
  });
  test('```json 代码围栏也认', () => {
    assert.equal(
      parseSpeechInstructions('```json\n{"text":"hi","instructions":"Say it brightly."}\n```'),
      'Say it brightly.',
    );
  });
  test('纯文本指令也收（去首尾引号）', () => {
    assert.equal(parseSpeechInstructions('  “Say it softly and warmly.”  '), 'Say it softly and warmly.');
  });
  test('空串 / 超长 / JSON 缺 instructions → undefined', () => {
    assert.equal(parseSpeechInstructions(''), undefined);
    assert.equal(parseSpeechInstructions('x'.repeat(SPEECH_INSTRUCTION_MAX + 1)), undefined);
    assert.equal(parseSpeechInstructions('{"text":"hi"}'), undefined);
  });
});
