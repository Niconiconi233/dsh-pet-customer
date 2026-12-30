/**
 * TTS 服务商配置契约：默认值、归一与校验。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TTS_PROVIDERS_DEFAULTS, normalizeTtsProviders, ttsProvidersValid } from './tts-providers.ts';

describe('ttsProviders 配置', () => {
  test('缺省 → 全默认（cluster volcano_tts / model mimo-v2.5-tts）', () => {
    const cfg = normalizeTtsProviders(undefined);
    assert.deepEqual(cfg, TTS_PROVIDERS_DEFAULTS);
  });
  test('显式值保留，字符串 trim，空串回默认', () => {
    const cfg = normalizeTtsProviders({
      volc: { appId: ' a ', token: ' t ', cluster: ' c ' },
      xiaomi: { apiKey: ' k ', model: '' },
      breezeblue: { apiKey: ' b ', model: ' m ', voiceIds: [' voc_1 ', '', 'voc_2'] },
    });
    assert.deepEqual(cfg.volc, { appId: 'a', token: 't', cluster: 'c' });
    assert.deepEqual(cfg.xiaomi, { apiKey: 'k', model: 'mimo-v2.5-tts' });
    assert.deepEqual(cfg.breezeblue, { apiKey: 'b', model: 'm', voiceIds: ['voc_1', 'voc_2'] });
  });
  test('校验：类型/长度/数组项不对 → false', () => {
    assert.equal(ttsProvidersValid({}), true);
    assert.equal(ttsProvidersValid({ volc: { appId: 1 } }), false);
    assert.equal(ttsProvidersValid({ xiaomi: [] }), false);
    assert.equal(ttsProvidersValid({ breezeblue: { voiceIds: ['ok', 2] } }), false);
    assert.equal(ttsProvidersValid({ breezeblue: { voiceIds: 'x' } }), false);
    assert.equal(ttsProvidersValid([]), false);
  });
});
