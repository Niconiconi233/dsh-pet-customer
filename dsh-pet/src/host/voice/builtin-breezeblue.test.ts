/**
 * BreezeBlue TTS 契约测试：请求形状、动态音色与失败。不联网，fetch 全程替身。
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  BREEZEBLUE_DEFAULT_VOICE_ID,
  BREEZEBLUE_TTS_PROVIDER_ID,
  createBreezeblueTtsProvider,
} from './builtin-breezeblue.ts';
import { resetVoiceProviders } from './registry.ts';
import { validateVoiceProvider } from './types.ts';

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}
function stubFetch(respond: () => Response): { calls: FetchCall[]; restore: () => void } {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}
afterEach(() => resetVoiceProviders());

test('声明：动态音色来自配置；未配置时用示例音色', () => {
  let ids: string[] = [];
  const provider = createBreezeblueTtsProvider({ config: () => ({ voiceIds: ids }) });
  assert.doesNotThrow(() => validateVoiceProvider(provider));
  assert.equal(provider.id, BREEZEBLUE_TTS_PROVIDER_ID);
  assert.deepEqual(
    provider.voices.map((v) => v.id),
    [BREEZEBLUE_DEFAULT_VOICE_ID],
  );
  ids = ['voc_aaa', 'voc_bbb'];
  assert.deepEqual(
    provider.voices.map((v) => v.id),
    ['voc_aaa', 'voc_bbb'],
  );
});

test('带 instructions：body 带 BreezeBlue instructions 与 voice_settings.guidance_scale', async () => {
  const stub = stubFetch(() => new Response(new Uint8Array([1]), { status: 200 }));
  try {
    const provider = createBreezeblueTtsProvider({ config: () => ({ apiKey: 'bk' }) });
    assert.equal(provider.acceptsInstructions, true);
    await provider.synthesize({
      text: '你好',
      voice: 'voc_x',
      rate: 0,
      instructions: '用开心、活泼的语气说，语速稍快。',
    });
    const body = JSON.parse(String(stub.calls[0]?.init.body)) as Record<string, unknown>;
    assert.equal(body.instructions, '用开心、活泼的语气说，语速稍快。');
    assert.deepEqual(body.voice_settings, { guidance_scale: 2 });
  } finally {
    stub.restore();
  }
});

test('未配置 API Key：报错且不发请求', async () => {
  const stub = stubFetch(() => new Response(new Uint8Array([1]), { status: 200 }));
  try {
    const provider = createBreezeblueTtsProvider({ config: () => ({ apiKey: '' }) });
    await assert.rejects(() => provider.synthesize({ text: '你好', voice: 'voc_x', rate: 0 }), /BreezeBlue TTS 未配置/);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('成功：返回音频字节；URL 带 voice_id 与 output_format=mp3，请求头 xi-api-key，body 含 text/model_id', async () => {
  const stub = stubFetch(() => new Response(new Uint8Array([4, 5]), { status: 200 }));
  try {
    const provider = createBreezeblueTtsProvider({ config: () => ({ apiKey: 'bk', model: 'breeze-tts-2' }) });
    const bytes = await provider.synthesize({ text: '你好', voice: 'voc_x', rate: 0 });
    assert.deepEqual([...bytes], [4, 5]);
    const call = stub.calls[0];
    assert.equal(call?.url, 'https://api.breeze.blue/v1/text-to-speech/voc_x?output_format=mp3');
    const headers = call?.init.headers as Record<string, string>;
    assert.equal(headers['xi-api-key'], 'bk');
    assert.deepEqual(JSON.parse(String(call?.init.body)), { text: '你好', model_id: 'breeze-tts-2' });
  } finally {
    stub.restore();
  }
});

test('HTTP 失败：抛错带状态码', async () => {
  const stub = stubFetch(() => new Response('unauthorized', { status: 401 }));
  try {
    const provider = createBreezeblueTtsProvider({ config: () => ({ apiKey: 'bad' }) });
    await assert.rejects(() => provider.synthesize({ text: 'x', voice: 'voc_x', rate: 0 }), /breezeblue tts HTTP 401/);
  } finally {
    stub.restore();
  }
});
