import { useEffect, useState } from "react";
import {
  subscribeGroupFrame,
  subscribeWallFrame,
  subscribeWallState,
  type WallStateEvent,
} from "./api";

/**
 * 实时画帧的聚合通道。
 *
 * 屏幕墙 / 群控页以前每来一帧就把整页的 frames 状态换掉，设备一多就是
 * 每秒几十次整页 diff。这里在模块级只挂一次 Tauri 监听，按设备缓存最新
 * 帧，并且只通知订阅了这台设备的组件；卡片各自持有自己的帧状态。
 */

type FrameListener = (url: string | null) => void;

/* ------------------------------------------------------------ 屏幕墙通道 */

const wallFrames = new Map<string, string>();
const wallListeners = new Map<string, Set<FrameListener>>();
const wallHintListeners = new Set<(event: WallStateEvent) => void>();
let wallOffFrame: (() => void) | null = null;
let wallOffState: (() => void) | null = null;

function notifyWall(deviceId: string, url: string | null) {
  const listeners = wallListeners.get(deviceId);
  if (!listeners) return;
  // 复制一份再回调：监听器在回调里退订时不影响本次通知。
  for (const listener of Array.from(listeners)) listener(url);
}

function ensureWallStarted() {
  if (wallOffFrame) return;
  wallOffFrame = subscribeWallFrame((frame) => {
    if (wallFrames.get(frame.deviceId) === frame.dataUrl) return;
    wallFrames.set(frame.deviceId, frame.dataUrl);
    notifyWall(frame.deviceId, frame.dataUrl);
  });
  wallOffState = subscribeWallState((event) => {
    if (event.state === "error" || event.state === "closed") {
      // 预览会话异常时旧帧已经不可信，清掉缓存并让卡片回到占位。
      clearWallFrame(event.deviceId);
    }
    for (const listener of Array.from(wallHintListeners)) listener(event);
  });
}

function maybeStopWall() {
  if (wallListeners.size > 0 || wallHintListeners.size > 0) return;
  wallOffFrame?.();
  wallOffFrame = null;
  wallOffState?.();
  wallOffState = null;
  wallFrames.clear();
}

/** 读取某台设备当前缓存的缩略图；没有时返回 null。 */
export function getWallFrame(deviceId: string): string | null {
  return wallFrames.get(deviceId) ?? null;
}

/** 订阅一台设备的缩略图；事件只回调给这台设备的订阅者。 */
export function subscribeWallDeviceFrame(
  deviceId: string,
  listener: FrameListener,
): () => void {
  ensureWallStarted();
  let listeners = wallListeners.get(deviceId);
  if (!listeners) {
    listeners = new Set();
    wallListeners.set(deviceId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) wallListeners.delete(deviceId);
    maybeStopWall();
  };
}

/** 清掉某台设备的缓存并向它的订阅者推送空帧。 */
export function clearWallFrame(deviceId: string) {
  const hadFrame = wallFrames.delete(deviceId);
  if (hadFrame || wallListeners.has(deviceId)) notifyWall(deviceId, null);
}

/**
 * 设备列表变化时调用：只保留仍在预览列表里的设备，
 * 被移除 / 离线的设备立刻清缓存并通知空值。
 */
export function retainWallFrames(deviceIds: string[]) {
  const keep = new Set(deviceIds);
  for (const deviceId of Array.from(wallFrames.keys())) {
    if (!keep.has(deviceId)) clearWallFrame(deviceId);
  }
}

/** 订阅墙状态（live / error / closed），用于卡片上的不可用提示。 */
export function subscribeWallPreviewHint(
  listener: (event: WallStateEvent) => void,
): () => void {
  ensureWallStarted();
  wallHintListeners.add(listener);
  return () => {
    wallHintListeners.delete(listener);
    maybeStopWall();
  };
}

/* -------------------------------------------------------------- 群控通道 */

// 群控一次运行对应一个 token；缓存按 token + deviceId 隔离，换一批会话
// 不会读到上一轮的旧画面。
const groupFrames = new Map<string, string>();
const groupListeners = new Map<string, Set<FrameListener>>();
// 已停止 / 已重置的 token：等在途帧到齐前先静音，避免停止后又被点亮。
const groupMutedTokens = new Set<number>();
let groupOffFrame: (() => void) | null = null;

function groupKey(token: number, deviceId: string): string {
  return `${token}\u0000${deviceId}`;
}

function groupTokenOf(key: string): number {
  const sep = key.indexOf("\u0000");
  return sep > 0 ? Number(key.slice(0, sep)) : 0;
}

function notifyGroup(key: string, url: string | null) {
  const listeners = groupListeners.get(key);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) listener(url);
}

function ensureGroupStarted() {
  if (groupOffFrame) return;
  groupOffFrame = subscribeGroupFrame((frame) => {
    if (groupMutedTokens.has(frame.token)) return;
    const key = groupKey(frame.token, frame.deviceId);
    // 没有卡片在看这路画面时直接丢弃，避免旧 token 的帧堆积。
    if (!groupListeners.has(key)) return;
    if (groupFrames.get(key) === frame.dataUrl) return;
    groupFrames.set(key, frame.dataUrl);
    notifyGroup(key, frame.dataUrl);
  });
}

function maybeStopGroup() {
  if (groupListeners.size > 0) return;
  groupOffFrame?.();
  groupOffFrame = null;
  groupFrames.clear();
  groupMutedTokens.clear();
}

export function getGroupFrame(deviceId: string, token: number): string | null {
  if (token <= 0) return null;
  return groupFrames.get(groupKey(token, deviceId)) ?? null;
}

export function subscribeGroupDeviceFrame(
  deviceId: string,
  token: number,
  listener: FrameListener,
): () => void {
  if (token <= 0) return () => {};
  ensureGroupStarted();
  // 新会话重新订阅时解除静音；token 由后端递增，不会和已停用的撞车。
  groupMutedTokens.delete(token);
  const key = groupKey(token, deviceId);
  let listeners = groupListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    groupListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      groupListeners.delete(key);
      groupFrames.delete(key);
    }
    maybeStopGroup();
  };
}

/** 某一台设备退出群控 / 画面断开时清掉它的帧。 */
export function clearGroupFrame(deviceId: string, token: number) {
  if (token <= 0) return;
  const key = groupKey(token, deviceId);
  groupFrames.delete(key);
  notifyGroup(key, null);
}

/** 停止 / 重置群控时清空全部缓存，并静音旧 token 的在途帧。 */
export function clearGroupFrames() {
  for (const key of Array.from(groupFrames.keys())) {
    groupFrames.delete(key);
    notifyGroup(key, null);
  }
  // 缓存里没有、但监听器还留着上一帧的情况也一起通知空值。
  for (const key of Array.from(groupListeners.keys())) {
    groupMutedTokens.add(groupTokenOf(key));
    notifyGroup(key, null);
  }
}

/* ------------------------------------------------------------------ hooks */

/**
 * 卡片订阅自己设备的墙缩略图。`enabled` 为 false 时退订并清掉本地帧，
 * 隐藏页面 / 切走页面时就不会再处理帧事件。
 */
export function useWallFrame(deviceId: string, enabled: boolean): string | null {
  const [frame, setFrame] = useState<string | null>(() =>
    enabled ? getWallFrame(deviceId) : null,
  );

  useEffect(() => {
    if (!enabled) {
      setFrame(null);
      return;
    }
    setFrame(getWallFrame(deviceId));
    return subscribeWallDeviceFrame(deviceId, setFrame);
  }, [deviceId, enabled]);

  return frame;
}

/** 群控卡片按当前 token 订阅自己设备的帧。 */
export function useGroupFrame(
  deviceId: string,
  token: number,
  enabled: boolean,
): string | null {
  const [frame, setFrame] = useState<string | null>(() =>
    enabled ? getGroupFrame(deviceId, token) : null,
  );

  useEffect(() => {
    if (!enabled || token <= 0) {
      setFrame(null);
      return;
    }
    setFrame(getGroupFrame(deviceId, token));
    return subscribeGroupDeviceFrame(deviceId, token, setFrame);
  }, [deviceId, token, enabled]);

  return frame;
}
