/**
 * 语音唤醒路由：状态 / 下载模型 / 喂音频帧 / 关闭会话。
 *
 * 音频帧以 base64 PCM16（16k 单声道小端）提交；单帧上限 2 秒（128KB 原始字节），
 * 只在本机宿主内存中推理，不落盘、不进日志。
 * @module dsh-pet/src/host/routes/wake
 */
import { readAllConfig } from '../config.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import type { RouteResult } from '../http.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from './result.ts';

/** 单帧原始字节上限（16k × 2B × 2s）。 */
const MAX_FRAME_BYTES = 16000 * 2 * 2;

/** 会话 id 形状：客户端生成，限长防滥用。 */
const SESSION_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** base64 → Int16Array（小端）。非 2 字节对齐返回 null。 */
function decodePcm(base64: string): Int16Array | null {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0 || bytes.byteLength > MAX_FRAME_BYTES) return null;
  const out = new Int16Array(bytes.byteLength / 2);
  for (let i = 0; i < out.length; i++) out[i] = bytes.readInt16LE(i * 2);
  return out;
}

/** 唤醒领域：未命中返回 undefined，命中返回应答。 */
export async function handleWakeRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  const { body, method, rest, url } = input;
  if (rest === 'wake/status') {
    if (method !== 'GET') return methodNotAllowed();
    return okResult(await deps.wake.status());
  }
  if (rest === 'wake/model/download') {
    if (method !== 'POST') return methodNotAllowed();
    return okResult(await deps.wake.downloadModel());
  }
  if (rest === 'wake/audio') {
    if (method !== 'POST') return methodNotAllowed();
    const session = String(url.searchParams.get('session') ?? '');
    if (!SESSION_PATTERN.test(session)) return failResult('bad-request', 'session 缺失或形状不合法');
    let parsed: unknown;
    try {
      parsed = JSON.parse(body ?? 'null');
    } catch {
      return invalidJson();
    }
    const o = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    if (typeof o.pcm !== 'string') return failResult('bad-request', 'pcm 必须是 base64 字符串');
    const pcm = decodePcm(o.pcm);
    if (pcm === null) return failResult('bad-request', 'pcm 不是合法的 16k PCM16，或单帧超过 2 秒');
    const who = deps.requirePet(url.searchParams, () => readAllConfig(deps.configPaths));
    if (!who.ok) return who.res;
    const result = await deps.wake.feed({ session, petId: who.petId, pcm });
    if (!result.ok) {
      const reason =
        result.reason === 'model-missing'
          ? 'wake-model-missing'
          : result.reason === 'session-conflict'
            ? 'wake-session-conflict'
            : 'wake-engine-unavailable';
      return failResult(reason, result.message);
    }
    return okResult({
      ok: true,
      hit: result.hit,
      ...(result.keyword === undefined ? {} : { keyword: result.keyword }),
    });
  }
  if (rest === 'wake/session/close') {
    if (method !== 'POST') return methodNotAllowed();
    const session = String(url.searchParams.get('session') ?? '');
    if (SESSION_PATTERN.test(session)) deps.wake.closeSession(session);
    return okResult({ ok: true });
  }
  if (rest === 'wake/ack') {
    if (method !== 'POST') return methodNotAllowed();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body ?? 'null');
    } catch {
      return invalidJson();
    }
    const o = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    if (o.kind !== 'greeting' && o.kind !== 'bye') return failResult('bad-request', 'kind 必须是 greeting 或 bye');
    const who = deps.requirePet(url.searchParams, () => readAllConfig(deps.configPaths));
    if (!who.ok) return who.res;
    const surface = String(url.searchParams.get('surface') ?? '');
    return okResult(deps.wake.ack({ petId: who.petId, kind: o.kind, surface }));
  }
  return undefined;
}
