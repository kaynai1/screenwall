/**
 * 网页端虚拟触屏手柄。
 *
 * 手机上没有实体手柄时，用左右摇杆 + ABXY + 十字键 + 肩键组成一只标准
 * Xbox 手柄，按 16ms 批量发给被控端。整个覆盖层默认 `pointer-events: none`，
 * 只有按钮/摇杆本身接收触摸，空白处的触摸仍然落到画布上，不妨碍远程鼠标。
 */

import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import { axisValue, PAD, type PadFrame } from "../input";

type Props = {
  onFrame: (frame: PadFrame) => void;
  /** 卸载时调用一次，把远端手柄清零。 */
  onRelease: () => void;
};

/** 屏幕手柄固定控制第 0 只虚拟手柄。 */
const ZERO_FRAME: PadFrame = { pad: 0, buttons: 0, axes: [0, 0, 0, 0], triggers: [0, 0] };

function HoldKey({
  label,
  className,
  onDown,
  onUp,
}: {
  label: React.ReactNode;
  className?: string;
  onDown: () => void;
  onUp: () => void;
}) {
  const [active, setActive] = useState(false);
  const pointer = useRef<number | null>(null);

  const down = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    pointer.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 合成事件没有真实指针，捕获失败也不影响按键。
    }
    setActive(true);
    onDown();
  };

  const up = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (pointer.current !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    pointer.current = null;
    setActive(false);
    onUp();
  };

  return (
    <button
      type="button"
      className={`vpad-btn ${className ?? ""} ${active ? "is-active" : ""}`}
      onPointerDown={down}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={up}
      onContextMenu={(event) => event.preventDefault()}
    >
      {label}
    </button>
  );
}

function Stick({
  label,
  onMove,
}: {
  label: string;
  /** 归一化坐标，范围 -1..1，Y 轴向下为正。 */
  onMove: (x: number, y: number) => void;
}) {
  const baseRef = useRef<HTMLDivElement | null>(null);
  const pointer = useRef<number | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const apply = (clientX: number, clientY: number) => {
    const base = baseRef.current;
    if (!base) return;
    const rect = base.getBoundingClientRect();
    const radius = Math.max(1, rect.width / 2);
    // 摇杆推到底只需要走 62% 的半径，操作起来更省力。
    const limit = radius * 0.62;
    let dx = clientX - (rect.left + radius);
    let dy = clientY - (rect.top + radius);
    const length = Math.hypot(dx, dy);
    if (length > limit) {
      dx = (dx / length) * limit;
      dy = (dy / length) * limit;
    }
    setOffset({ x: dx, y: dy });
    const norm = (value: number) => Math.max(-1, Math.min(1, value / limit));
    onMove(norm(dx), norm(dy));
  };

  const down = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    pointer.current = event.pointerId;
    // 先算位置：个别环境（合成事件、老浏览器）捕获指针会失败。
    apply(event.clientX, event.clientY);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 捕获失败时仍可继续拖动，只是手指移出元素后不再收到事件。
    }
  };

  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    if (pointer.current !== event.pointerId) return;
    event.preventDefault();
    apply(event.clientX, event.clientY);
  };

  const end = (event: React.PointerEvent<HTMLDivElement>) => {
    if (pointer.current !== event.pointerId) return;
    event.preventDefault();
    pointer.current = null;
    setOffset({ x: 0, y: 0 });
    onMove(0, 0);
  };

  return (
    <div
      ref={baseRef}
      className="vpad-stick"
      aria-label={label}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div
        className="vpad-knob"
        style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }}
      />
    </div>
  );
}

export default function VirtualPad({ onFrame, onRelease }: Props) {
  const frame = useRef<PadFrame>({ ...ZERO_FRAME, axes: [...ZERO_FRAME.axes], triggers: [...ZERO_FRAME.triggers] });
  /** 至少碰过一次手柄才需要在卸载时清零，避免开发模式重复挂载时空发。 */
  const touched = useRef(false);

  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;
  const releaseRef = useRef(onRelease);
  releaseRef.current = onRelease;

  useEffect(
    () => () => {
      if (touched.current) releaseRef.current();
    },
    [],
  );

  const emit = () => {
    const current = frame.current;
    onFrameRef.current({
      pad: current.pad,
      buttons: current.buttons,
      axes: [...current.axes],
      triggers: [...current.triggers],
    });
  };

  const setButton = (bit: number, down: boolean) => {
    const before = frame.current.buttons;
    const after = down ? before | bit : before & ~bit;
    if (after === before) return;
    frame.current.buttons = after;
    touched.current = true;
    emit();
  };

  const setTrigger = (index: 0 | 1, value: number) => {
    if (frame.current.triggers[index] === value) return;
    frame.current.triggers[index] = value;
    touched.current = true;
    emit();
  };

  const setStick = (index: 0 | 2, x: number, y: number) => {
    const nextX = axisValue(x);
    const nextY = axisValue(y);
    if (frame.current.axes[index] === nextX && frame.current.axes[index + 1] === nextY) return;
    frame.current.axes[index] = nextX;
    frame.current.axes[index + 1] = nextY;
    touched.current = true;
    emit();
  };

  return (
    <div className="vpad" aria-label="虚拟手柄">
      <div className="vpad-shoulders is-left">
        <HoldKey
          label="LT"
          className="vpad-trigger"
          onDown={() => setTrigger(0, 255)}
          onUp={() => setTrigger(0, 0)}
        />
        <HoldKey
          label="LB"
          className="vpad-bumper"
          onDown={() => setButton(PAD.LB, true)}
          onUp={() => setButton(PAD.LB, false)}
        />
      </div>
      <div className="vpad-shoulders is-right">
        <HoldKey
          label="RB"
          className="vpad-bumper"
          onDown={() => setButton(PAD.RB, true)}
          onUp={() => setButton(PAD.RB, false)}
        />
        <HoldKey
          label="RT"
          className="vpad-trigger"
          onDown={() => setTrigger(1, 255)}
          onUp={() => setTrigger(1, 0)}
        />
      </div>

      <div className="vpad-cluster is-left">
        <Stick label="左摇杆" onMove={(x, y) => setStick(0, x, -y)} />
        <div className="vpad-dpad">
          <HoldKey
            label="▲"
            className="vpad-dpad-key is-up"
            onDown={() => setButton(PAD.UP, true)}
            onUp={() => setButton(PAD.UP, false)}
          />
          <HoldKey
            label="◀"
            className="vpad-dpad-key is-left"
            onDown={() => setButton(PAD.LEFT, true)}
            onUp={() => setButton(PAD.LEFT, false)}
          />
          <HoldKey
            label="▶"
            className="vpad-dpad-key is-right"
            onDown={() => setButton(PAD.RIGHT, true)}
            onUp={() => setButton(PAD.RIGHT, false)}
          />
          <HoldKey
            label="▼"
            className="vpad-dpad-key is-down"
            onDown={() => setButton(PAD.DOWN, true)}
            onUp={() => setButton(PAD.DOWN, false)}
          />
        </div>
      </div>

      <div className="vpad-cluster is-right">
        <Stick label="右摇杆" onMove={(x, y) => setStick(2, x, -y)} />
        <div className="vpad-face">
          <HoldKey
            label="Y"
            className="vpad-face-key is-y"
            onDown={() => setButton(PAD.Y, true)}
            onUp={() => setButton(PAD.Y, false)}
          />
          <HoldKey
            label="X"
            className="vpad-face-key is-x"
            onDown={() => setButton(PAD.X, true)}
            onUp={() => setButton(PAD.X, false)}
          />
          <HoldKey
            label="B"
            className="vpad-face-key is-b"
            onDown={() => setButton(PAD.B, true)}
            onUp={() => setButton(PAD.B, false)}
          />
          <HoldKey
            label="A"
            className="vpad-face-key is-a"
            onDown={() => setButton(PAD.A, true)}
            onUp={() => setButton(PAD.A, false)}
          />
        </div>
      </div>

      <div className="vpad-center">
        <HoldKey
          label="BACK"
          className="vpad-small"
          onDown={() => setButton(PAD.BACK, true)}
          onUp={() => setButton(PAD.BACK, false)}
        />
        <HoldKey
          label="START"
          className="vpad-small"
          onDown={() => setButton(PAD.START, true)}
          onUp={() => setButton(PAD.START, false)}
        />
      </div>
    </div>
  );
}
