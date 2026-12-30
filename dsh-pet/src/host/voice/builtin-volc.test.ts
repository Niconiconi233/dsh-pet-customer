/**
 * 火山 TTS 实现的契约测试：请求形状、返回与失败。不联网，fetch 全程替身。
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createVolcTtsProvider, VOLC_TTS_ENDPOINT, VOLC_TTS_PROVIDER_ID } from './builtin-volc.ts';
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

test('声明：通过注册校验，格式 mp3，有音色', () => {
  const provider = createVolcTtsProvider({ config: () => ({}) });
  assert.doesNotThrow(() => validateVoiceProvider(provider));
  assert.equal(provider.id, VOLC_TTS_PROVIDER_ID);
  assert.equal(provider.format, 'mp3');
  assert.ok(provider.voices.length > 0);
});

test('未配置 AppID/Token：报错且不发请求', async () => {
  const stub = stubFetch(() => new Response('{}', { status: 200 }));
  try {
    const provider = createVolcTtsProvider({ config: () => ({ appId: '', token: '' }) });
    await assert.rejects(() => provider.synthesize({ text: '你好', voice: 'v', rate: 0 }), /火山 TTS 未配置/);
    assert.equal(stub.calls.length, 0);
  } finally {
    stub.restore();
  }
});

test('成功：解码 code=3000 的 base64 data；请求带 Bearer;token 与 rate→speed_ratio', async () => {
  const audio = Buffer.from([1, 2, 3]).toString('base64');
  const stub = stubFetch(
    () => new Response(JSON.stringify({ code: 3000, message: 'Success', data: audio }), { status: 200 }),
  );
  try {
    const provider = createVolcTtsProvider({ config: () => ({ appId: 'app', token: 'tok' }) });
    const bytes = await provider.synthesize({ text: '你好', voice: 'zh_female_cancan_mars_bigtts', rate: 10 });
    assert.deepEqual([...bytes], [1, 2, 3]);
    const call = stub.calls[0];
    assert.equal(call?.url, VOLC_TTS_ENDPOINT);
    const headers = call?.init.headers as Record<string, string>;
    assert.equal(headers.authorization, 'Bearer;tok');
    const body = JSON.parse(String(call?.init.body)) as Record<string, Record<string, unknown>>;
    assert.equal(body.app?.appid, 'app');
    assert.equal(body.app?.cluster, 'volcano_tts');
    assert.equal(body.audio?.voice_type, 'zh_female_cancan_mars_bigtts');
    assert.equal(body.audio?.encoding, 'mp3');
    assert.equal(body.audio?.speed_ratio, 1.1);
    assert.equal(body.request?.text, '你好');
    assert.equal(body.request?.operation, 'query');
    assert.equal(typeof body.request?.reqid, 'string');
  } finally {
    stub.restore();
  }
});

test('业务失败：code!==3000 抛错并带 message', async () => {
  const stub = stubFetch(() => new Response(JSON.stringify({ code: 3050, message: '音色不存在' }), { status: 200 }));
  try {
    const provider = createVolcTtsProvider({ config: () => ({ appId: 'a', token: 't' }) });
    await assert.rejects(() => provider.synthesize({ text: 'x', voice: 'v', rate: 0 }), /3050.*音色不存在/);
  } finally {
    stub.restore();
  }
});
