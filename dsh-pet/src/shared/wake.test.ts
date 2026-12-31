/**
 * 语音唤醒共享契约：默认值归一、配置校验、关键词行生成、ASR 文本去唤醒词。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  WAKE_DEFAULTS,
  isWakeEndPhrase,
  normalizeWakeConfig,
  stripWakePhrase,
  wakeConfigValid,
  wakeKeywordLines,
} from './wake.ts';

describe('normalizeWakeConfig —— 缺省/非法回默认、数值夹取', () => {
  test('完全缺失 → 默认值（关闭、大肥鱼、阈值 0.25）', () => {
    assert.deepEqual(normalizeWakeConfig(undefined), WAKE_DEFAULTS);
    assert.deepEqual(normalizeWakeConfig(null), WAKE_DEFAULTS);
    assert.deepEqual(normalizeWakeConfig('oops'), WAKE_DEFAULTS);
  });

  test('显式值原样保留', () => {
    const cfg = normalizeWakeConfig({ enabled: true, phrase: '大肥鱼', threshold: 0.3, silenceMs: 900 });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.threshold, 0.3);
    assert.equal(cfg.silenceMs, 900);
    assert.equal(cfg.cooldownMs, WAKE_DEFAULTS.cooldownMs);
  });

  test('数值超界被夹到范围；类型不对回默认', () => {
    const cfg = normalizeWakeConfig({ threshold: 5, silenceMs: 10, cooldownMs: -1, enabled: 'yes', phrase: '' });
    assert.equal(cfg.threshold, 1);
    assert.equal(cfg.silenceMs, 200);
    assert.equal(cfg.cooldownMs, 0);
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.phrase, '大肥鱼');
  });
});

describe('wakeConfigValid —— 严格校验（写入与读取同一口径）', () => {
  test('合法对象与缺省字段', () => {
    assert.equal(wakeConfigValid({}), true);
    assert.equal(wakeConfigValid({ enabled: true, phrase: '大肥鱼', threshold: 0.25 }), true);
  });

  test('类型/范围/长度不对 → false', () => {
    assert.equal(wakeConfigValid([]), false);
    assert.equal(wakeConfigValid({ enabled: 1 }), false);
    assert.equal(wakeConfigValid({ threshold: 2 }), false);
    assert.equal(wakeConfigValid({ threshold: '0.2' }), false);
    assert.equal(wakeConfigValid({ silenceMs: 100 }), false);
    assert.equal(wakeConfigValid({ phrase: '' }), false);
    assert.equal(wakeConfigValid({ phrase: '一二三四五六七八九十十一十二十三' }), false);
    assert.equal(wakeConfigValid({ keywords: 123 }), false);
  });
});

describe('wakeKeywordLines —— sherpa keywords 文件内容', () => {
  test('默认唤醒词 → 实测命中的拼音 token 行', () => {
    const cfg = normalizeWakeConfig({});
    assert.equal(wakeKeywordLines(cfg, {}), 'd à f éi y ú @大肥鱼\n');
  });

  test('手写 keywords 优先（自定义唤醒词）', () => {
    const cfg = normalizeWakeConfig({ phrase: '小爱同学' });
    assert.equal(
      wakeKeywordLines(cfg, { keywords: 'x iǎo ài t óng x ué @小爱同学' }),
      'x iǎo ài t óng x ué @小爱同学\n',
    );
  });

  test('未知 phrase 且无 keywords → 回落默认唤醒词行', () => {
    const cfg = normalizeWakeConfig({ phrase: '未知词' });
    assert.equal(wakeKeywordLines(cfg, {}), 'd à f éi y ú @大肥鱼\n');
  });
});

describe('stripWakePhrase —— 去掉 ASR 文本开头的唤醒词', () => {
  test('完整唤醒词 + 标点', () => {
    assert.equal(stripWakePhrase('大肥鱼，今天天气怎么样', '大肥鱼'), '今天天气怎么样');
    assert.equal(stripWakePhrase('  大肥鱼 你好', '大肥鱼'), '你好');
  });

  test('同音误写（大飞鱼）与只录到后半段（肥鱼）都能剥掉', () => {
    assert.equal(stripWakePhrase('大飞鱼，帮我查余额', '大肥鱼'), '帮我查余额');
    assert.equal(stripWakePhrase('肥鱼，在吗', '大肥鱼'), '在吗');
  });

  test('没有唤醒词的原样返回；只有唤醒词 → 空串', () => {
    assert.equal(stripWakePhrase('今天天气怎么样', '大肥鱼'), '今天天气怎么样');
    assert.equal(stripWakePhrase('大肥鱼', '大肥鱼'), '');
    assert.equal(stripWakePhrase('大肥鱼，', '大肥鱼'), '');
  });
});

describe('对话模式配置 —— 应答语/结束词/结束语/空闲超时', () => {
  test('默认值：爸爸我在 / 好的 / 退下吧 / 8000ms', () => {
    const cfg = normalizeWakeConfig({});
    assert.equal(cfg.greetingText, '爸爸我在');
    assert.equal(cfg.byeText, '好的');
    assert.deepEqual(cfg.endPhrases, ['退下吧']);
    assert.equal(cfg.conversationIdleMs, 8000);
  });

  test('空串/空数组回默认；超界数值夹取', () => {
    const cfg = normalizeWakeConfig({
      greetingText: '  ',
      byeText: '',
      endPhrases: ['', '  '],
      conversationIdleMs: 10,
    });
    assert.equal(cfg.greetingText, '爸爸我在');
    assert.equal(cfg.byeText, '好的');
    assert.deepEqual(cfg.endPhrases, ['退下吧']);
    assert.equal(cfg.conversationIdleMs, 1000);
  });

  test('显式值保留（结束词可多个）', () => {
    const cfg = normalizeWakeConfig({
      greetingText: '我在',
      byeText: '再见',
      endPhrases: ['退下吧', '拜拜'],
      conversationIdleMs: 12000,
    });
    assert.equal(cfg.greetingText, '我在');
    assert.equal(cfg.byeText, '再见');
    assert.deepEqual(cfg.endPhrases, ['退下吧', '拜拜']);
    assert.equal(cfg.conversationIdleMs, 12000);
  });

  test('校验：空结束词数组/非字符串/超范围空闲超时 → false', () => {
    assert.equal(wakeConfigValid({ endPhrases: [] }), false);
    assert.equal(wakeConfigValid({ endPhrases: ['退下吧', 2] }), false);
    assert.equal(wakeConfigValid({ greetingText: '' }), false);
    assert.equal(wakeConfigValid({ conversationIdleMs: 500 }), false);
    assert.equal(wakeConfigValid({ greetingText: '我在', endPhrases: ['退下吧'], conversationIdleMs: 8000 }), true);
  });
});

describe('isWakeEndPhrase —— 结束词判定', () => {
  const phrases = ['退下吧'];

  test('完全相同（忽略标点空白）算结束', () => {
    assert.equal(isWakeEndPhrase('退下吧', phrases), true);
    assert.equal(isWakeEndPhrase('退下吧。', phrases), true);
    assert.equal(isWakeEndPhrase(' 退 下 吧！', phrases), true);
  });

  test('带前缀的「好了，退下吧」也算结束', () => {
    assert.equal(isWakeEndPhrase('好了，退下吧', phrases), true);
  });

  test('普通句子/否定句不算结束', () => {
    assert.equal(isWakeEndPhrase('今天天气怎么样', phrases), false);
    assert.equal(isWakeEndPhrase('退下吧是什么意思', phrases), false);
    assert.equal(isWakeEndPhrase('', phrases), false);
  });

  test('多个结束词', () => {
    assert.equal(isWakeEndPhrase('拜拜', ['退下吧', '拜拜']), true);
    assert.equal(isWakeEndPhrase('好的', ['退下吧', '拜拜']), false);
  });
});

describe('监听窗口配置 armTimeoutMs', () => {
  test('默认 30000ms；越界夹到 [5000, 300000]', () => {
    assert.equal(normalizeWakeConfig({}).armTimeoutMs, 30000);
    assert.equal(normalizeWakeConfig({ armTimeoutMs: 100 }).armTimeoutMs, 5000);
    assert.equal(normalizeWakeConfig({ armTimeoutMs: 999999 }).armTimeoutMs, 300000);
    assert.equal(wakeConfigValid({ armTimeoutMs: 30000 }), true);
    assert.equal(wakeConfigValid({ armTimeoutMs: 1000 }), false);
  });
});
