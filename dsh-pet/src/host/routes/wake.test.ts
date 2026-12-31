/**
 * 唤醒路由契约：状态/下载/喂帧/关会话的匹配、方法限制与失败映射。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { handleWakeRoutes } from './wake.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import type { WakeFeedResult, WakeService, WakeStatus } from '../wake/index.ts';

/** 一拍状态。 */
const status: WakeStatus = {
  ok: true,
  model: { dir: '/tmp/wake', ready: true, downloading: false },
  engine: 'ready',
  activeSessions: 0,
  config: {
    enabled: true,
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
  },
};

/** 只填这条路由用到的依赖。 */
function deps(feed: WakeFeedResult = { ok: true, hit: true, keyword: '大肥鱼' }): {
  deps: PetRouteDeps;
  calls: Array<{ session: string; petId: string; samples: number }>;
  acks: Array<{ petId: string; kind: string; surface: string }>;
} {
  const calls: Array<{ session: string; petId: string; samples: number }> = [];
  const acks: Array<{ petId: string; kind: string; surface: string }> = [];
  const wake: WakeService = {
    status: async () => status,
    downloadModel: async () => status,
    feed: async (input) => {
      calls.push({ session: input.session, petId: input.petId, samples: input.pcm.length });
      return feed;
    },
    closeSession: () => {},
    ack: (input) => {
      acks.push({ petId: input.petId, kind: input.kind, surface: input.surface });
      return { ok: true, text: input.kind === 'greeting' ? '爸爸我在' : '好的', voice: input.surface === 'desktop' };
    },
    dispose: () => {},
  };
  const d = {
    wake,
    configPaths: {},
    requirePet: () => ({ ok: true, petId: 'main', entry: 'main', conf: {}, pet: {} }),
  } as unknown as PetRouteDeps;
  return { deps: d, calls, acks };
}

/** 一条路由输入。 */
function input(rest: string, method = 'GET', search = '', body?: string): RouteInput {
  return { url: new URL('http://localhost/' + rest + search), rest, method, ...(body === undefined ? {} : { body }) };
}

/** 16 个样本的 PCM16 base64。 */
function pcmBase64(samples: number[]): string {
  const pcm = new Int16Array(samples);
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
}

describe('handleWakeRoutes', () => {
  test('GET /wake/status → 转发服务状态', async () => {
    const { deps: d } = deps();
    const res = await handleWakeRoutes(d, input('wake/status'));
    assert.equal(res?.kind, 'json');
    const body = (res as { obj: WakeStatus }).obj;
    assert.equal(body.engine, 'ready');
    assert.equal(body.config.phrase, '大肥鱼');
  });

  test('POST /wake/model/download → 触发下载并返回状态；GET 不允许', async () => {
    const { deps: d } = deps();
    const res = await handleWakeRoutes(d, input('wake/model/download', 'POST'));
    assert.equal((res as { obj: { ok: boolean } }).obj.ok, true);
    const bad = await handleWakeRoutes(d, input('wake/model/download', 'GET'));
    assert.equal((bad as { status: number }).status, 405);
  });

  test('POST /wake/audio → 解码 PCM 并转给服务；命中带回 keyword', async () => {
    const { deps: d, calls } = deps();
    const res = await handleWakeRoutes(
      d,
      input('wake/audio', 'POST', '?session=wake-abc&pet=main', JSON.stringify({ pcm: pcmBase64([1, -2, 3]) })),
    );
    const body = (res as { obj: { ok: boolean; hit: boolean; keyword?: string } }).obj;
    assert.equal(body.ok, true);
    assert.equal(body.hit, true);
    assert.equal(body.keyword, '大肥鱼');
    assert.deepEqual(calls, [{ session: 'wake-abc', petId: 'main', samples: 3 }]);
  });

  test('session 形状不对 / pcm 不是 base64 字符串 → bad-request', async () => {
    const { deps: d } = deps();
    const badSession = await handleWakeRoutes(
      d,
      input('wake/audio', 'POST', '?session=bad%20id&pet=main', JSON.stringify({ pcm: pcmBase64([1]) })),
    );
    assert.equal((badSession as { obj: { reason: string } }).obj.reason, 'bad-request');
    const badPcm = await handleWakeRoutes(
      d,
      input('wake/audio', 'POST', '?session=wake-abc&pet=main', JSON.stringify({ pcm: 42 })),
    );
    assert.equal((badPcm as { obj: { reason: string } }).obj.reason, 'bad-request');
  });

  test('服务失败原因映射：model-missing → wake-model-missing', async () => {
    const { deps: d } = deps({ ok: false, reason: 'model-missing', message: '未下载' });
    const res = await handleWakeRoutes(
      d,
      input('wake/audio', 'POST', '?session=wake-abc&pet=main', JSON.stringify({ pcm: pcmBase64([1]) })),
    );
    assert.equal((res as { obj: { reason: string } }).obj.reason, 'wake-model-missing');
  });

  test('POST /wake/ack：greeting/bye 转发给服务并带上 surface；kind 非法 → bad-request', async () => {
    const { deps: d, acks } = deps();
    const res = await handleWakeRoutes(
      d,
      input('wake/ack', 'POST', '?pet=main&surface=desktop', JSON.stringify({ kind: 'greeting' })),
    );
    assert.equal((res as { obj: { ok: boolean; text: string } }).obj.ok, true);
    assert.equal((res as { obj: { text: string } }).obj.text, '爸爸我在');
    assert.deepEqual(acks, [{ petId: 'main', kind: 'greeting', surface: 'desktop' }]);
    const bad = await handleWakeRoutes(
      d,
      input('wake/ack', 'POST', '?pet=main&surface=web', JSON.stringify({ kind: 'x' })),
    );
    assert.equal((bad as { obj: { reason: string } }).obj.reason, 'bad-request');
    const badMethod = await handleWakeRoutes(d, input('wake/ack', 'GET', '?pet=main'));
    assert.equal((badMethod as { status: number }).status, 405);
  });

  test('POST /wake/session/close → ok；其余路径不认领', async () => {
    const { deps: d } = deps();
    const res = await handleWakeRoutes(d, input('wake/session/close', 'POST', '?session=wake-abc'));
    assert.equal((res as { obj: { ok: boolean } }).obj.ok, true);
    assert.equal(await handleWakeRoutes(d, input('wake/unknown')), undefined);
  });
});
