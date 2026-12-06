/**
 * 浏览器剪贴板里的图片。
 *
 * 被控端用 `ClipboardSync.image`（base64 PNG）同步图片；网页端这边：
 * - 读：`navigator.clipboard.read()` 拿到 `image/*`，统一转成 PNG；
 * - 写：`navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])`。
 *
 * 两个 API 都要求 HTTPS（localhost 除外）；写图片还需要用户手势或剪贴板写权限，
 * 失败时由控制页弹出预览面板兜底（可手动「复制图片」或下载）。
 */

/** 与被控端 `clipboard::MAX_IMAGE_BYTES` 保持一致，超过的图片不走控制通道。 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** 一次读取到的剪贴板内容；文本优先，没有文本时才看图片。 */
export type ClipboardPayload = {
  text: string;
  /** base64(PNG)，没有图片时为 `null`。 */
  image: string | null;
};

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

export function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

/** 任意图片格式转 PNG；已经是 PNG 且不超限时原样返回。 */
export async function blobToPng(blob: Blob): Promise<Blob | null> {
  if (blob.type === "image/png") {
    return blob.size > 0 && blob.size <= MAX_IMAGE_BYTES ? blob : null;
  }
  try {
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0);
      const png = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(resolve, "image/png");
      });
      return png && png.size > 0 && png.size <= MAX_IMAGE_BYTES ? png : null;
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}

/** 图片 Blob（截图、文件粘贴）转 base64 PNG。 */
export async function imageBlobToBase64(blob: Blob): Promise<string | null> {
  const png = await blobToPng(blob);
  if (!png) return null;
  return bytesToBase64(new Uint8Array(await png.arrayBuffer()));
}

/**
 * 读取本机剪贴板：有文本发文本，没有文本再看图片。
 *
 * 浏览器允许在同一份 `ClipboardItem` 里同时放文本和图片（Excel/Word 复制时
 * 就是这样），这里优先文本，避免把表格发成一张图。
 */
export async function readClipboardPayload(): Promise<ClipboardPayload> {
  const clipboard = navigator.clipboard;
  if (clipboard?.read) {
    try {
      const items = await clipboard.read();
      for (const item of items) {
        if (!item.types.includes("text/plain")) continue;
        const text = await (await item.getType("text/plain")).text();
        if (text) return { text, image: null };
      }
      for (const item of items) {
        const type = item.types.find((value) => value.startsWith("image/"));
        if (!type) continue;
        const image = await imageBlobToBase64(await item.getType(type));
        if (image) return { text: "", image };
      }
      return { text: "", image: null };
    } catch (error) {
      // 部分浏览器只允许 `readText`：读不到图片时退回文本，别让粘贴整个失效。
      if (!clipboard.readText) throw error;
      return { text: await clipboard.readText(), image: null };
    }
  }
  if (clipboard?.readText) {
    return { text: await clipboard.readText(), image: null };
  }
  throw new Error("浏览器不支持读取剪贴板");
}

/** 只读图片，用于自动同步轮询（文本轮询走 `readText`）。 */
export async function readClipboardImage(): Promise<string | null> {
  const clipboard = navigator.clipboard;
  if (!clipboard?.read) return null;
  const items = await clipboard.read();
  for (const item of items) {
    const type = item.types.find((value) => value.startsWith("image/"));
    if (!type) continue;
    return imageBlobToBase64(await item.getType(type));
  }
  return null;
}

/** 把 base64 PNG 写进本机剪贴板；浏览器不支持时抛错，由调用方兜底。 */
export async function writeClipboardImage(base64: string): Promise<void> {
  const clipboard = navigator.clipboard;
  if (!clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("浏览器不支持写入图片剪贴板");
  }
  const bytes = base64ToBytes(base64);
  const blob = new Blob([bytes as BlobPart], { type: "image/png" });
  await clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export function imageDataUrl(base64: string): string {
  return `data:image/png;base64,${base64}`;
}
