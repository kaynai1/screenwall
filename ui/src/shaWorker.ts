import { sha256 } from "js-sha256";

/**
 * 浏览器侧流式 SHA256。
 *
 * 大文件以前在主线程按 4 MiB 切片直接算，上传几个 GB 的文件时会把 WebView
 * 卡住。这里把计算放进 Worker：文件对象结构化克隆过去，Worker 逐片读取并
 * 回传进度；WebView 不支持 Worker 时退回主线程，但每算一片主动让出一帧。
 */

/** 每次读写的切片大小（4 MiB）。 */
const SLICE_BYTES = 4 * 1024 * 1024;

type HashRequest = { id: number; file: File };
type HashProgress = {
  id: number;
  type: "progress";
  done: number;
  total: number;
};
type HashDone = { id: number; type: "done"; hash: string };
type HashFailed = { id: number; type: "error"; message: string };
type HashResponse = HashProgress | HashDone | HashFailed;

type WorkerScope = {
  onmessage: ((event: MessageEvent<HashRequest>) => void) | null;
  postMessage: (message: HashResponse) => void;
};

/* ---------------------------------------------------------------- Worker 端 */

// Worker 里没有 window；用这个判断把主线程和 Worker 的顶层逻辑分开。
if (typeof window === "undefined") {
  const scope = self as unknown as WorkerScope;
  scope.onmessage = (event) => {
    const { id, file } = event.data;
    void (async () => {
      try {
        const hasher = sha256.create();
        for (let offset = 0; offset < file.size; offset += SLICE_BYTES) {
          const buffer = await file
            .slice(offset, offset + SLICE_BYTES)
            .arrayBuffer();
          hasher.update(new Uint8Array(buffer));
          scope.postMessage({
            id,
            type: "progress",
            done: Math.min(offset + SLICE_BYTES, file.size),
            total: file.size,
          });
        }
        scope.postMessage({ id, type: "done", hash: hasher.hex() });
      } catch (error) {
        scope.postMessage({
          id,
          type: "error",
          message: error instanceof Error ? error.message : "计算校验值失败",
        });
      }
    })();
  };
}

/* ---------------------------------------------------------------- 主线程侧 */

type PendingHash = {
  resolve: (hash: string) => void;
  reject: (error: Error) => void;
  onProgress?: (done: number, total: number) => void;
};

let worker: Worker | null = null;
let workerBroken = false;
let requestSeq = 0;
const pendingHashes = new Map<number, PendingHash>();

function failPendingHashes(message: string) {
  for (const item of pendingHashes.values()) {
    item.reject(new Error(message));
  }
  pendingHashes.clear();
}

function ensureWorker(): Worker | null {
  if (worker) return worker;
  if (workerBroken) return null;
  if (typeof window === "undefined" || typeof Worker === "undefined") {
    return null;
  }
  try {
    worker = new Worker(new URL("./shaWorker.ts", import.meta.url), {
      type: "module",
    });
    worker.onmessage = (event: MessageEvent<HashResponse>) => {
      const message = event.data;
      const item = pendingHashes.get(message.id);
      if (!item) return;
      if (message.type === "progress") {
        item.onProgress?.(message.done, message.total);
        return;
      }
      pendingHashes.delete(message.id);
      if (message.type === "done") item.resolve(message.hash);
      else item.reject(new Error(message.message));
    };
    worker.onerror = (event) => {
      // 整个 Worker 挂了：后续请求直接走主线程，别每次再等一遍超时。
      workerBroken = true;
      worker?.terminate();
      worker = null;
      failPendingHashes(event.message || "校验线程异常");
    };
  } catch {
    workerBroken = true;
    worker = null;
    return null;
  }
  return worker;
}

function hashInWorker(
  instance: Worker,
  file: File,
  onProgress?: (done: number, total: number) => void,
): Promise<string> {
  const id = ++requestSeq;
  return new Promise((resolve, reject) => {
    pendingHashes.set(id, { resolve, reject, onProgress });
    try {
      const request: HashRequest = { id, file };
      instance.postMessage(request);
    } catch (error) {
      pendingHashes.delete(id);
      reject(error instanceof Error ? error : new Error("发送校验任务失败"));
    }
  });
}

/** 主线程兜底：逐片计算，每片后让出一帧，至少不会整个界面僵住。 */
async function hashOnMainThread(
  file: File,
  onProgress?: (done: number, total: number) => void,
): Promise<string> {
  const hasher = sha256.create();
  for (let offset = 0; offset < file.size; offset += SLICE_BYTES) {
    const buffer = await file.slice(offset, offset + SLICE_BYTES).arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    onProgress?.(Math.min(offset + SLICE_BYTES, file.size), file.size);
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 0);
    });
  }
  return hasher.hex();
}

/**
 * 流式计算本地文件的 SHA256。优先走 Worker；Worker 不可用时退回主线程
 * 分片计算，进度回调的 (done, total) 语义保持一致。
 */
export async function hashLocalFile(
  file: File,
  onProgress?: (done: number, total: number) => void,
): Promise<string> {
  if (file.size === 0) {
    return sha256.create().hex();
  }
  const instance = ensureWorker();
  if (instance) {
    try {
      return await hashInWorker(instance, file, onProgress);
    } catch {
      // Worker 被 WebView 限制或中途异常：清掉标记后走主线程兜底。
      if (workerBroken) worker = null;
    }
  }
  return hashOnMainThread(file, onProgress);
}
