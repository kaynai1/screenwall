/**
 * 浏览器键鼠 / 触摸输入 → 协议 `input` 事件。
 *
 * 扫描码表与 `ui/src/input.ts` 保持一致（Windows Set 1）。
 */

export type ScanMapping = { scan: number; ext: boolean };

/** 一帧完整的手柄状态；被控端收到后整帧覆盖对应序号的虚拟手柄。 */
export type PadFrame = {
  /** 虚拟手柄序号 0..=3（XInput 上限四只）。 */
  pad: number;
  buttons: number;
  axes: [number, number, number, number];
  triggers: [number, number];
};

/** 一只中位手柄（所有键松开、摇杆回中）。 */
export function zeroPad(pad = 0): PadFrame {
  return { pad, buttons: 0, axes: [0, 0, 0, 0], triggers: [0, 0] };
}

export type InputEvent =
  | { k: "move"; abs?: [number, number]; rel?: [number, number] }
  | { k: "button"; button: "left" | "right" | "middle"; down: boolean; abs?: [number, number] }
  | { k: "wheel"; delta: [number, number] }
  | { k: "key"; scan: number; down: boolean; ext?: boolean }
  | { k: "text"; text: string }
  | ({ k: "pad" } & PadFrame)
  | { k: "releaseAll" };

/** 手柄按钮位图，与 `XINPUT_GAMEPAD.wButtons` 一致（见 crates/proto）。 */
export const PAD = {
  A: 0x1000,
  B: 0x2000,
  X: 0x4000,
  Y: 0x8000,
  LB: 0x0100,
  RB: 0x0200,
  BACK: 0x0020,
  START: 0x0010,
  LTHUMB: 0x0040,
  RTHUMB: 0x0080,
  UP: 0x0001,
  DOWN: 0x0002,
  LEFT: 0x0004,
  RIGHT: 0x0008,
  GUIDE: 0x0400,
} as const;

/** 浏览器 "standard" 布局的按钮序号 → XInput 位。 */
const GAMEPAD_BUTTONS: Array<[number, number]> = [
  [0, PAD.A],
  [1, PAD.B],
  [2, PAD.X],
  [3, PAD.Y],
  [4, PAD.LB],
  [5, PAD.RB],
  [8, PAD.BACK],
  [9, PAD.START],
  [10, PAD.LTHUMB],
  [11, PAD.RTHUMB],
  [12, PAD.UP],
  [13, PAD.DOWN],
  [14, PAD.LEFT],
  [15, PAD.RIGHT],
  [16, PAD.GUIDE],
];

const AXIS_DEADZONE = 0.08;

/** 摇杆 -1..1 → i16；死区内归零，避免虚拟手柄自己漂移。 */
export function axisValue(value: number, invert = false): number {
  const normalized = invert ? -value : value;
  if (!Number.isFinite(normalized) || Math.abs(normalized) < AXIS_DEADZONE) return 0;
  const clamped = Math.max(-1, Math.min(1, normalized));
  return Math.round(clamped * 32767);
}

/** 把浏览器手柄转成一帧协议状态；对端会整帧覆盖对应序号的虚拟手柄。 */
export function readGamepad(pad: Gamepad, slot = pad.index): InputEvent {
  let buttons = 0;
  for (const [index, bit] of GAMEPAD_BUTTONS) {
    if (pad.buttons[index]?.pressed) buttons |= bit;
  }
  const trigger = (index: number): number => {
    const button = pad.buttons[index];
    if (!button) return 0;
    const value = Number.isFinite(button.value) && button.value > 0 ? button.value : button.pressed ? 1 : 0;
    return Math.round(Math.max(0, Math.min(1, value)) * 255);
  };
  return {
    k: "pad",
    // 浏览器把最多四只手柄放在固定序号上，正好对应 XInput 的 0..=3。
    pad: Math.max(0, Math.min(3, slot)),
    buttons,
    // XInput 的 Y 轴向上为正，浏览器标准布局向下为正，所以要反过来。
    axes: [
      axisValue(pad.axes[0] ?? 0),
      axisValue(pad.axes[1] ?? 0, true),
      axisValue(pad.axes[2] ?? 0),
      axisValue(pad.axes[3] ?? 0, true),
    ],
    triggers: [trigger(6), trigger(7)],
  };
}

/** 当前连着的第一个手柄；没有就返回 null。 */
export function firstGamepad(): Gamepad | null {
  if (typeof navigator === "undefined" || typeof navigator.getGamepads !== "function") return null;
  for (const pad of navigator.getGamepads()) {
    if (pad?.connected) return pad;
  }
  return null;
}

export const SCAN_CODES: Record<string, ScanMapping> = {
  Escape: { scan: 0x01, ext: false },
  Digit1: { scan: 0x02, ext: false },
  Digit2: { scan: 0x03, ext: false },
  Digit3: { scan: 0x04, ext: false },
  Digit4: { scan: 0x05, ext: false },
  Digit5: { scan: 0x06, ext: false },
  Digit6: { scan: 0x07, ext: false },
  Digit7: { scan: 0x08, ext: false },
  Digit8: { scan: 0x09, ext: false },
  Digit9: { scan: 0x0a, ext: false },
  Digit0: { scan: 0x0b, ext: false },
  Minus: { scan: 0x0c, ext: false },
  Equal: { scan: 0x0d, ext: false },
  Backspace: { scan: 0x0e, ext: false },
  Tab: { scan: 0x0f, ext: false },
  KeyQ: { scan: 0x10, ext: false },
  KeyW: { scan: 0x11, ext: false },
  KeyE: { scan: 0x12, ext: false },
  KeyR: { scan: 0x13, ext: false },
  KeyT: { scan: 0x14, ext: false },
  KeyY: { scan: 0x15, ext: false },
  KeyU: { scan: 0x16, ext: false },
  KeyI: { scan: 0x17, ext: false },
  KeyO: { scan: 0x18, ext: false },
  KeyP: { scan: 0x19, ext: false },
  BracketLeft: { scan: 0x1a, ext: false },
  BracketRight: { scan: 0x1b, ext: false },
  Enter: { scan: 0x1c, ext: false },
  ControlLeft: { scan: 0x1d, ext: false },
  KeyA: { scan: 0x1e, ext: false },
  KeyS: { scan: 0x1f, ext: false },
  KeyD: { scan: 0x20, ext: false },
  KeyF: { scan: 0x21, ext: false },
  KeyG: { scan: 0x22, ext: false },
  KeyH: { scan: 0x23, ext: false },
  KeyJ: { scan: 0x24, ext: false },
  KeyK: { scan: 0x25, ext: false },
  KeyL: { scan: 0x26, ext: false },
  Semicolon: { scan: 0x27, ext: false },
  Quote: { scan: 0x28, ext: false },
  Backquote: { scan: 0x29, ext: false },
  ShiftLeft: { scan: 0x2a, ext: false },
  Backslash: { scan: 0x2b, ext: false },
  KeyZ: { scan: 0x2c, ext: false },
  KeyX: { scan: 0x2d, ext: false },
  KeyC: { scan: 0x2e, ext: false },
  KeyV: { scan: 0x2f, ext: false },
  KeyB: { scan: 0x30, ext: false },
  KeyN: { scan: 0x31, ext: false },
  KeyM: { scan: 0x32, ext: false },
  Comma: { scan: 0x33, ext: false },
  Period: { scan: 0x34, ext: false },
  Slash: { scan: 0x35, ext: false },
  ShiftRight: { scan: 0x36, ext: false },
  NumpadMultiply: { scan: 0x37, ext: false },
  AltLeft: { scan: 0x38, ext: false },
  Space: { scan: 0x39, ext: false },
  CapsLock: { scan: 0x3a, ext: false },
  F1: { scan: 0x3b, ext: false },
  F2: { scan: 0x3c, ext: false },
  F3: { scan: 0x3d, ext: false },
  F4: { scan: 0x3e, ext: false },
  F5: { scan: 0x3f, ext: false },
  F6: { scan: 0x40, ext: false },
  F7: { scan: 0x41, ext: false },
  F8: { scan: 0x42, ext: false },
  F9: { scan: 0x43, ext: false },
  F10: { scan: 0x44, ext: false },
  ScrollLock: { scan: 0x46, ext: false },
  Numpad7: { scan: 0x47, ext: false },
  Numpad8: { scan: 0x48, ext: false },
  Numpad9: { scan: 0x49, ext: false },
  NumpadSubtract: { scan: 0x4a, ext: false },
  Numpad4: { scan: 0x4b, ext: false },
  Numpad5: { scan: 0x4c, ext: false },
  Numpad6: { scan: 0x4d, ext: false },
  NumpadAdd: { scan: 0x4e, ext: false },
  Numpad1: { scan: 0x4f, ext: false },
  Numpad2: { scan: 0x50, ext: false },
  Numpad3: { scan: 0x51, ext: false },
  Numpad0: { scan: 0x52, ext: false },
  NumpadDecimal: { scan: 0x53, ext: false },
  IntlBackslash: { scan: 0x56, ext: false },
  F11: { scan: 0x57, ext: false },
  F12: { scan: 0x58, ext: false },
  NumpadEqual: { scan: 0x59, ext: false },
  IntlRo: { scan: 0x73, ext: false },
  IntlYen: { scan: 0x7d, ext: false },
  NumpadEnter: { scan: 0x1c, ext: true },
  ControlRight: { scan: 0x1d, ext: true },
  NumpadDivide: { scan: 0x35, ext: true },
  PrintScreen: { scan: 0x37, ext: true },
  AltRight: { scan: 0x38, ext: true },
  NumLock: { scan: 0x45, ext: true },
  Home: { scan: 0x47, ext: true },
  ArrowUp: { scan: 0x48, ext: true },
  PageUp: { scan: 0x49, ext: true },
  ArrowLeft: { scan: 0x4b, ext: true },
  ArrowRight: { scan: 0x4d, ext: true },
  End: { scan: 0x4f, ext: true },
  ArrowDown: { scan: 0x50, ext: true },
  PageDown: { scan: 0x51, ext: true },
  Insert: { scan: 0x52, ext: true },
  Delete: { scan: 0x53, ext: true },
  MetaLeft: { scan: 0x5b, ext: true },
  MetaRight: { scan: 0x5c, ext: true },
  ContextMenu: { scan: 0x5d, ext: true },
};

/** 视口坐标 → 远端 0..1 归一化坐标（按 contain 扣掉留白）。 */
export function pointToNormalized(
  rect: { width: number; height: number; left: number; top: number },
  clientX: number,
  clientY: number,
  frameW: number,
  frameH: number,
): [number, number] | null {
  if (rect.width <= 0 || rect.height <= 0 || frameW <= 0 || frameH <= 0) return null;
  const scale = Math.min(rect.width / frameW, rect.height / frameH);
  const displayW = frameW * scale;
  const displayH = frameH * scale;
  const offsetX = rect.left + (rect.width - displayW) / 2;
  const offsetY = rect.top + (rect.height - displayH) / 2;
  const x = (clientX - offsetX) / displayW;
  const y = (clientY - offsetY) / displayH;
  if (x < -0.02 || y < -0.02 || x > 1.02 || y > 1.02) return null;
  const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
  return [round(x), round(y)];
}

/** 滚轮像素增量 → Windows WHEEL_DELTA 刻度（向下为负）。 */
export function wheelNotches(value: number): number {
  if (!value) return 0;
  const steps = Math.trunc(value / 100);
  return (steps === 0 ? Math.sign(value) : steps) * 120;
}

/** 按 16ms 批量发送，连续 move 只保留最后一个，避免把 WS 打满。 */
export class InputBatcher {
  private queue: InputEvent[] = [];
  private timer: number | null = null;
  private readonly send: (events: InputEvent[]) => void;

  constructor(send: (events: InputEvent[]) => void) {
    this.send = send;
  }

  push(event: InputEvent): void {
    if (this.queue.length > 0) {
      const last = this.queue[this.queue.length - 1];
      // 两种事件都是完整状态：同一批里只保留最后一帧，摇杆拖动不会堆积。
      // 手柄必须同序号才能合并，否则多只手柄的帧会互相覆盖。
      const mergeable =
        (last.k === "move" && event.k === "move") ||
        (last.k === "pad" && event.k === "pad" && last.pad === event.pad);
      if (mergeable) {
        this.queue[this.queue.length - 1] = event;
        this.schedule();
        return;
      }
    }
    this.queue.push(event);
    this.schedule();
  }

  /** 立即发掉队列（点击、按键这类不该等的输入）。 */
  flush(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return;
    const events = this.queue;
    this.queue = [];
    this.send(events);
  }

  private schedule(): void {
    if (this.timer !== null) return;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 16);
  }
}
