/**
 * 唤醒模型管理：检查/下载/校验 sherpa-onnx KWS 模型文件（落用户数据目录，不进 npm 包）。
 *
 * 下载只在本机进行、只在用户打开唤醒或点「下载模型」时触发；单个文件下完先写 .part 再改名，
 * sha256 不符即删掉重来。同一时刻只允许一个下载任务（并发调用共享同一个 Promise）。
 * 不负责加载引擎（归 ./index），也不生成 keywords 文件（归 ./index 写入）。
 * @module dsh-pet/src/host/wake/model
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileLogger } from '../log-file.ts';

/** 模型 id（目录名的一部分，改动即换缓存目录）。 */
export const WAKE_MODEL_ID = 'kws-zipformer-zh-en-3m-2025-12-20';

/** 模型来源（ModelScope 上的 Apache-2.0 仓库；GitHub Release 的完整包过大，不逐文件走它）。 */
const MODEL_BASE_URL = 'https://modelscope.cn/models/pkufool/icefall-kws-zipformer-zh-en-3M-2025-12-20/resolve/master/';

/** 需要的模型文件：本地名、远端路径、字节数与 sha256（实际下载后校验）。 */
export const WAKE_MODEL_FILES: readonly {
  readonly name: string;
  readonly remote: string;
  readonly size: number;
  readonly sha256: string;
}[] = [
  {
    name: 'encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx',
    remote: 'onnx/encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx',
    size: 4_599_656,
    sha256: '408bbd740838c42d5bf6d1c5b80b3c88b616c7860b92d980328b5b068c76ae48',
  },
  {
    name: 'decoder-epoch-13-avg-2-chunk-16-left-64.onnx',
    remote: 'onnx/decoder-epoch-13-avg-2-chunk-16-left-64.onnx',
    size: 759_829,
    sha256: '63a22dd60f40fff082ac3e09afa507f6787da36df76ded2fbe145fa233e22c21',
  },
  {
    name: 'joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx',
    remote: 'onnx/joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx',
    size: 86_629,
    sha256: '190d4067b4cc20b72a42a1916e69d92052000fb7051a427ebb1bc72a69207dc1',
  },
  {
    name: 'tokens.txt',
    remote: 'data/lang_phone/tokens.txt',
    size: 1_928,
    sha256: '2d3f32311f9b692b964da3c90e830258d3e78e013cb0c992dbfb15cd5a1a71b0',
  },
];

/** 模型目录（`$DSH_HOME/dsh-pet/wake-model/<id>/`）。 */
export function wakeModelDir(userRoot: string): string {
  return join(userRoot, 'wake-model', WAKE_MODEL_ID);
}

/** 模型是否齐全：四个文件都在且大小匹配（不每次算 sha，下载时才算）。 */
export async function wakeModelReady(dir: string): Promise<boolean> {
  for (const f of WAKE_MODEL_FILES) {
    try {
      const s = await stat(join(dir, f.name));
      if (!s.isFile() || s.size !== f.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** 下载状态（给设置页展示）。 */
export interface WakeModelStatus {
  readonly dir: string;
  readonly ready: boolean;
  readonly downloading: boolean;
  readonly error?: string;
}

/** 模型管理器。 */
export interface WakeModelManager {
  readonly dir: string;
  /** 读状态（不触发下载）。 */
  status(): Promise<WakeModelStatus>;
  /** 触发一次下载（已齐全直接返回；并发调用共享同一个任务）。 */
  ensure(): Promise<WakeModelStatus>;
}

/**
 * 造模型管理器。
 *
 * @param opts - 用户数据根与日志出口。
 * @returns 模型管理器。
 */
export function createWakeModelManager(opts: { userRoot: string; log: FileLogger }): WakeModelManager {
  const dir = wakeModelDir(opts.userRoot);
  let inflight: Promise<WakeModelStatus> | null = null;
  let lastError: string | undefined;

  const status = async (): Promise<WakeModelStatus> => {
    const ready = await wakeModelReady(dir);
    return {
      dir,
      ready,
      downloading: inflight !== null,
      ...(lastError !== undefined && !ready ? { error: lastError } : {}),
    };
  };

  /** 下载单个文件；已存在且大小对就跳过。返回是否新写入。 */
  const fetchOne = async (f: (typeof WAKE_MODEL_FILES)[number]): Promise<void> => {
    const target = join(dir, f.name);
    try {
      const s = await stat(target);
      if (s.isFile() && s.size === f.size) return;
    } catch {
      /* 不存在：继续下载 */
    }
    const url = MODEL_BASE_URL + f.remote;
    opts.log.info(`[dsh-pet] 唤醒模型下载中：${f.name}（${f.size} 字节）`);
    const res = await fetch(url, { signal: AbortSignal.timeout(180_000), redirect: 'follow' });
    if (!res.ok) throw new Error(`下载 ${f.name} 失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength !== f.size) throw new Error(`下载 ${f.name} 大小不符：${buf.byteLength} ≠ ${f.size}`);
    const hash = createHash('sha256').update(buf).digest('hex');
    if (hash !== f.sha256) throw new Error(`下载 ${f.name} sha256 不符：${hash}`);
    const part = target + '.part';
    await writeFile(part, buf);
    await rename(part, target);
  };

  const run = async (): Promise<WakeModelStatus> => {
    try {
      await mkdir(dir, { recursive: true });
      for (const f of WAKE_MODEL_FILES) await fetchOne(f);
      lastError = undefined;
      opts.log.info(`[dsh-pet] 唤醒模型就绪：${dir}`);
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      opts.log.warn(`[dsh-pet] 唤醒模型下载失败：${lastError}`);
    } finally {
      inflight = null;
    }
    const ready = await wakeModelReady(dir);
    return { dir, ready, downloading: false, ...(lastError !== undefined && !ready ? { error: lastError } : {}) };
  };

  const ensure = async (): Promise<WakeModelStatus> => {
    if (await wakeModelReady(dir)) {
      lastError = undefined;
      return { dir, ready: true, downloading: false };
    }
    if (inflight === null) inflight = run();
    return inflight;
  };

  return { dir, status, ensure };
}

/** 测试用：读文件内容的 sha256（下载校验的同一算法）。 */
export async function sha256OfFile(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

/** 测试用：清掉模型目录（不动别的数据）。 */
export async function removeWakeModel(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
