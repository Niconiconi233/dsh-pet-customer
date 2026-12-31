/**
 * 小米 MiMo TTS 契约测试：请求形状、返回与失败。不联网，fetch 全程替身。
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createXiaomiTtsProvider, XIAOMI_TTS_ENDPOINT, XIAOMI_TTS_PROVIDER_ID } from './builtin-xiaomi.ts';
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

test('声明：格式 wav，音色含中文预设', () => {
  const provider = createXiaomiTtsProvider({ config: () => ({}) });
  assert.doesNotThrow(() => validateVoiceProvider(provider));
  assert.equal(provider.id, XIAOMI_TTS_PROVIDER_ID);
  assert.equal(provider.format, 'wav');
  assert.ok(provider.voices.some((v) => v.id === '冰糖'));
});

test('未配置 API Key：报错且不发请求', async () => {
  const stub = stubFetch(() => new Response('{}', { status: 200 }));
  try {
    const provider = createXiaomiTtsProvider({ config: () => ({}) });
    await assert.rejects(() => provider.synthesize({ text: '你好', voice: '冰糖', rate: 0 }), /小米 MiMo TTS 未配置/);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('成功：解析 choices[0].message.audio.data 的 base64；请求带 api-key / model / assistant 文本 / audio', async () => {
  const audio = Buffer.from([9, 8, 7]).toString('base64');
  const stub = stubFetch(
    () => new Response(JSON.stringify({ choices: [{ message: { audio: { data: audio } } }] }), { status: 200 }),
  );
  try {
    const provider = createXiaomiTtsProvider({ config: () => ({ apiKey: 'k' }) });
    const bytes = await provider.synthesize({ text: '你好', voice: '茉莉', rate: 0 });
    assert.deepEqual([...bytes], [9, 8, 7]);
    const call = stub.calls[0];
    assert.equal(call?.url, XIAOMI_TTS_ENDPOINT);
    const headers = call?.init.headers as Record<string, string>;
    assert.equal(headers['api-key'], 'k');
    const body = JSON.parse(String(call?.init.body)) as {
      model: string;
      messages: { role: string; content: string }[];
      audio: { format: string; voice: string };
    };
    assert.equal(body.model, 'mimo-v2.5-tts');
    assert.deepEqual(body.messages, [{ role: 'assistant', content: '你好' }]);
    assert.deepEqual(body.audio, { format: 'wav', voice: '茉莉' });
  } finally {
    stub.restore();
  }
});

test('带 instructions：user 消息放表演指令、assistant 放正文', async () => {
  const audio = Buffer.from([1]).toString('base64');
  const stub = stubFetch(
    () => new Response(JSON.stringify({ choices: [{ message: { audio: { data: audio } } }] }), { status: 200 }),
  );
  try {
    const provider = createXiaomiTtsProvider({ config: () => ({ apiKey: 'k' }) });
    assert.equal(provider.acceptsInstructions, true);
    await provider.synthesize({ text: '你好', voice: '冰糖', rate: 0, instructions: '用温柔的语气说。' });
    const body = JSON.parse(String(stub.calls[0]?.init.body)) as { messages: { role: string; content: string }[] };
    assert.deepEqual(body.messages, [
      { role: 'user', content: '用温柔的语气说。' },
      { role: 'assistant', content: '你好' },
    ]);
  } finally {
    stub.restore();
  }
});

test('响应缺音频：抛错', async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ choices: [{ message: {} }] }), { status: 200 }));
  try {
    const provider = createXiaomiTtsProvider({ config: () => ({ apiKey: 'k' }) });
    await assert.rejects(() => provider.synthesize({ text: 'x', voice: '茉莉', rate: 0 }), /缺少音频/);
  } finally {
    stub.restore();
  }
});
