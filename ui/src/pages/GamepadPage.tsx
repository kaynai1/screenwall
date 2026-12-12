import { useEffect, useRef, useState } from "react";
import { Gamepad2, RefreshCw } from "lucide-react";
import {
  DEFAULT_PAD_MAPPING,
  getPadDiagnostics,
  setPadMapping,
  type PadDiagnostics,
  type PadMapping,
} from "../api";
import { EmptyState } from "../components/ui";
import { errorLine } from "../errors";
import type { PageProps } from "../types";
import "./GamepadPage.css";

/** XInput 位图，与 `crates/proto/src/messages.rs` 的 pad 常量一致。 */
const BUTTONS: { bit: number; label: string; wide?: boolean }[] = [
  { bit: 0x1000, label: "A" },
  { bit: 0x2000, label: "B" },
  { bit: 0x4000, label: "X" },
  { bit: 0x8000, label: "Y" },
  { bit: 0x0100, label: "LB" },
  { bit: 0x0200, label: "RB" },
  { bit: 0x0010, label: "START", wide: true },
  { bit: 0x0020, label: "BACK", wide: true },
  { bit: 0x0400, label: "GUIDE", wide: true },
  { bit: 0x0040, label: "L3" },
  { bit: 0x0080, label: "R3" },
  { bit: 0x0001, label: "↑" },
  { bit: 0x0002, label: "↓" },
  { bit: 0x0004, label: "←" },
  { bit: 0x0008, label: "→" },
];

type MappingKey = keyof PadMapping;

const MAPPINGS: { key: MappingKey; label: string; hint: string }[] = [
  { key: "swapAb", label: "交换 A / B", hint: "Switch 与部分杂牌手柄的标签与 Xbox 相反" },
  { key: "swapXy", label: "交换 X / Y", hint: "同上，X/Y 标反时使用" },
  { key: "invertLeftX", label: "左摇杆 X 反转", hint: "左右方向反了" },
  { key: "invertLeftY", label: "左摇杆 Y 反转", hint: "上下方向反了" },
  { key: "invertRightX", label: "右摇杆 X 反转", hint: "视角左右方向反了" },
  { key: "invertRightY", label: "右摇杆 Y 反转", hint: "视角上下方向反了" },
];

function powerText(pad: PadDiagnostics): string {
  switch (pad.power) {
    case "wired":
      return "有线";
    case "charged":
      return "已充满";
    case "charging":
      return pad.level !== null ? `充电中 ${pad.level}%` : "充电中";
    case "discharging":
      return pad.level !== null ? `${pad.level}%` : "电池供电";
    default:
      return "未知";
  }
}

function sourceText(pad: PadDiagnostics): string {
  switch (pad.mappingSource) {
    case "sdl":
      return pad.mapName ? `SDL 映射 · ${pad.mapName}` : "SDL 映射";
    case "driver":
      return "驱动默认布局";
    default:
      return "未识别布局";
  }
}

/** 摇杆：-32767..32767，从中心向两侧填充。 */
function StickBar({
  label,
  raw,
  value,
}: {
  label: string;
  raw: number;
  value: number;
}) {
  const ratio = Math.max(-1, Math.min(1, value / 32767));
  const width = Math.abs(ratio) * 50;
  const left = ratio >= 0 ? 50 : 50 - width;
  return (
    <div className="pad-axis">
      <span className="pad-axis-label">{label}</span>
      <span className="pad-axis-track">
        <i className="pad-axis-zero" aria-hidden="true" />
        <i
          className={`pad-axis-fill ${ratio < 0 ? "is-neg" : ""}`}
          style={{ left: `${left}%`, width: `${width}%` }}
        />
      </span>
      <span className="pad-axis-value">
        {raw !== value ? (
          <>
            <s>{raw}</s>
            <b>{value}</b>
          </>
        ) : (
          value
        )}
      </span>
    </div>
  );
}

/** 扳机：0..255，从左侧填充；不受按键/摇杆映射影响。 */
function TriggerBar({ label, value }: { label: string; value: number }) {
  const ratio = Math.max(0, Math.min(1, value / 255));
  return (
    <div className="pad-axis">
      <span className="pad-axis-label">{label}</span>
      <span className="pad-axis-track">
        <i
          className="pad-axis-fill is-trigger"
          style={{ left: 0, width: `${ratio * 100}%` }}
        />
      </span>
      <span className="pad-axis-value">{value}</span>
    </div>
  );
}

export default function GamepadPage({ active, notify }: PageProps) {
  const [pads, setPads] = useState<PadDiagnostics[] | null>(null);
  // 映射改动先记在这里，轮询回来后以它为准，避免开关被旧快照闪回去。
  const [overrides, setOverrides] = useState<Record<number, PadMapping>>({});
  const [busySlot, setBusySlot] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 上一次快照：手柄没动时轮询结果完全相同，不必 setState 重渲染。
  const lastPadsRef = useRef<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const tick = async () => {
      try {
        const next = await getPadDiagnostics();
        if (!alive) return;
        const snapshot = JSON.stringify(next);
        if (snapshot !== lastPadsRef.current) {
          lastPadsRef.current = snapshot;
          setPads(next);
        }
        setError(null);
      } catch (reason) {
        if (alive) setError(errorLine(reason));
      }
    };
    void tick();
    // 诊断页只是看输入，250ms 足够跟手，比 100ms 少 60% 的 IPC。
    const timer = window.setInterval(tick, 250);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [active]);

  function mappingOf(pad: PadDiagnostics): PadMapping {
    return overrides[pad.slot] ?? pad.mapping;
  }

  async function saveMapping(pad: PadDiagnostics, next: PadMapping) {
    if (busySlot !== null) return;
    setBusySlot(pad.slot);
    setOverrides((current) => ({ ...current, [pad.slot]: next }));
    try {
      const saved = await setPadMapping(pad.slot, next);
      setOverrides((current) => ({ ...current, [pad.slot]: saved }));
      setPads((current) =>
        current
          ? current.map((item) =>
              item.slot === pad.slot ? { ...item, mapping: saved } : item,
            )
          : current,
      );
    } catch (reason) {
      setOverrides((current) => {
        const copy = { ...current };
        delete copy[pad.slot];
        return copy;
      });
      notify(errorLine(reason), "error");
    } finally {
      setBusySlot(null);
    }
  }

  function toggle(pad: PadDiagnostics, key: MappingKey) {
    const current = mappingOf(pad);
    void saveMapping(pad, { ...current, [key]: !current[key] });
  }

  function reset(pad: PadDiagnostics) {
    void saveMapping(pad, { ...DEFAULT_PAD_MAPPING });
  }

  const anyMapping = (pad: PadDiagnostics) =>
    Object.values(mappingOf(pad)).some(Boolean);

  return (
    <div className="pad-page">
      <div className="pad-page-head">
        <div>
          <h2>手柄诊断</h2>
          <p>
            这里读的是主控端本机手柄。被控端收到的是映射后的 Xbox 360
            输入；网页虚拟触屏手柄固定按 Xbox 布局，不走这些修正。
            这一页是只读的：请按手柄上的按键或推摇杆，下面的灯和数值会跟着动；
            点这里的图标不会发送输入。
          </p>
        </div>
        <span className="pad-count">
          <Gamepad2 size={15} />
          {pads === null
            ? "正在读取…"
            : pads.length === 0
              ? "未检测到手柄"
              : `已连接 ${pads.length} 只`}
        </span>
      </div>

      {error && (
        <p className="notice notice-error pad-error" role="alert">
          {error}
        </p>
      )}

      {pads !== null && pads.length === 0 && (
        <EmptyState
          icon={<Gamepad2 size={28} />}
          title="没有检测到手柄"
          hint="用 USB 或蓝牙接上手柄后会自动出现，不需要重开会话。最多同时转发四只。"
          action={
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setPads(null);
                void getPadDiagnostics()
                  .then(setPads)
                  .catch((reason) => {
                    setPads([]);
                    setError(errorLine(reason));
                  });
              }}
            >
              <RefreshCw size={14} />
              重新检测
            </button>
          }
        />
      )}

      {pads === null && <div className="pad-loading">正在读取手柄状态…</div>}

      {pads?.map((pad) => {
        const mapping = mappingOf(pad);
        const canReset = anyMapping(pad);
        return (
          <article className="pad-card" key={pad.slot}>
            <header className="pad-card-head">
              <span className="pad-slot">手柄 {pad.slot + 1}</span>
              <div className="pad-title">
                <h3>{pad.name}</h3>
                <p>
                  {pad.osName !== pad.name ? `${pad.osName} · ` : ""}
                  {sourceText(pad)}
                </p>
              </div>
              <span className="pad-uuid" title={pad.uuid}>
                {pad.uuid}
              </span>
            </header>

            <div className="pad-meta">
              <span>电量：{powerText(pad)}</span>
              <span>震动：{pad.ffSupported ? "支持" : "不支持"}</span>
              {pad.vendorId !== null && (
                <span>
                  VID 0x{pad.vendorId.toString(16).toUpperCase().padStart(4, "0")}
                  {pad.productId !== null &&
                    ` · PID 0x${pad.productId
                      .toString(16)
                      .toUpperCase()
                      .padStart(4, "0")}`}
                </span>
              )}
              <span className="pad-meta-spacer" />
              <span className={`badge ${pad.mappingSource === "sdl" ? "badge-amber" : ""}`}>
                {pad.mappingSource === "sdl"
                  ? "SDL"
                  : pad.mappingSource === "driver"
                    ? "驱动"
                    : "未知"}
              </span>
            </div>

            <section className="pad-block">
              <div className="pad-block-head">
                <h4>实时输入</h4>
                <span>蓝色 = 正在发送 · 虚线 = 原始按下但被映射改掉</span>
              </div>
              <div className="pad-buttons">
                {BUTTONS.map((button) => {
                  const raw = (pad.buttons & button.bit) !== 0;
                  const sent = (pad.mappedButtons & button.bit) !== 0;
                  return (
                    <span
                      key={button.bit}
                      className={`pad-btn ${sent ? "is-sent" : ""} ${
                        raw && !sent ? "is-raw" : ""
                      } ${button.wide ? "is-wide" : ""}`}
                    >
                      {button.label}
                    </span>
                  );
                })}
              </div>
              <div className="pad-axes">
                <StickBar
                  label="左摇杆 X"
                  raw={pad.axes[0]}
                  value={pad.mappedAxes[0]}
                />
                <StickBar
                  label="左摇杆 Y"
                  raw={pad.axes[1]}
                  value={pad.mappedAxes[1]}
                />
                <StickBar
                  label="右摇杆 X"
                  raw={pad.axes[2]}
                  value={pad.mappedAxes[2]}
                />
                <StickBar
                  label="右摇杆 Y"
                  raw={pad.axes[3]}
                  value={pad.mappedAxes[3]}
                />
                <TriggerBar label="LT" value={pad.triggers[0]} />
                <TriggerBar label="RT" value={pad.triggers[1]} />
              </div>
            </section>

            <section className="pad-block">
              <div className="pad-block-head">
                <h4>映射修正</h4>
                <span>只影响这只手柄，点一下立即保存并生效</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm pad-reset"
                  onClick={() => reset(pad)}
                  disabled={!canReset || busySlot !== null}
                >
                  还原
                </button>
              </div>
              <div className="pad-mapping-grid">
                {MAPPINGS.map((item) => {
                  const on = mapping[item.key];
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`pad-toggle ${on ? "is-on" : ""}`}
                      aria-pressed={on}
                      title={item.hint}
                      disabled={busySlot !== null}
                      onClick={() => toggle(pad, item.key)}
                    >
                      <span>{item.label}</span>
                      <i aria-hidden="true" />
                    </button>
                  );
                })}
              </div>
            </section>
          </article>
        );
      })}
    </div>
  );
}
