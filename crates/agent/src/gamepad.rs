//! 手柄注入：把 `InputEvent::Pad` 通过 ViGEmBus 虚拟成 Xbox 360 手柄。
//!
//! ViGEmBus 是可选依赖（内核驱动，需单独安装）。驱动不可用时本模块
//! [`available`] 返回 `false`，能力协商里不会声明 `input.gamepad`，
//! 主控端据此把手柄按钮降级成键盘/鼠标或直接提示不可用。
//!
//! 最多同时虚拟 [`MAX_PADS`] 只（XInput 上限），协议里的 `pad` 序号决定
//! 更新哪一只。虚拟手柄在第一次收到对应序号的状态时创建并插入，之后一直保留；
//! 会话结束时只把手柄状态清零（[`release`]），不反复插拔（每次插拔 Windows
//! 都会响设备提示音）。进程退出时 `Xbox360Wired` 的 `Drop` 会把手柄拔掉。

use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use screenwall_proto::caps::{Capabilities, INPUT_GAMEPAD};
use screenwall_proto::messages::pad::MAX_PADS;
use vigem_client::{Client, TargetId, XButtons, XGamepad, Xbox360Wired};

type Target = Xbox360Wired<Client>;

/// 驱动是否可用（只探测一次）。
static AVAILABLE: OnceLock<bool> = OnceLock::new();
/// 每个序号一只虚拟手柄；`None` = 还没创建。
static SINK: OnceLock<Mutex<[Option<Target>; MAX_PADS]>> = OnceLock::new();
/// 游戏写入各虚拟手柄的震动状态。
static RUMBLE: OnceLock<Mutex<RumbleState>> = OnceLock::new();

struct RumbleState {
    /// 每只虚拟手柄的 (左马达, 右马达)。
    motors: [[u8; 2]; MAX_PADS],
    /// 自上次取走后是否变化。
    changed: [bool; MAX_PADS],
}

impl RumbleState {
    const fn new() -> Self {
        Self {
            motors: [[0, 0]; MAX_PADS],
            changed: [false; MAX_PADS],
        }
    }
}

fn sink() -> &'static Mutex<[Option<Target>; MAX_PADS]> {
    SINK.get_or_init(|| Mutex::new(std::array::from_fn(|_| None)))
}

fn lock() -> MutexGuard<'static, [Option<Target>; MAX_PADS]> {
    // 输入线程里一旦中毒就没有恢复的意义，直接放弃这次注入。
    sink().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn rumble_slot() -> MutexGuard<'static, RumbleState> {
    RUMBLE
        .get_or_init(|| Mutex::new(RumbleState::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn pad_index(pad: u8) -> usize {
    usize::from(pad).min(MAX_PADS - 1)
}

/// 取走上一次通知以来某只手柄的震动变化；没变化返回 `None`。
///
/// 会话循环按 30Hz 轮询，只有游戏真的改了马达强度才会发消息。
pub fn take_rumble() -> Option<(u8, [u8; 2])> {
    let mut state = rumble_slot();
    for index in 0..MAX_PADS {
        if state.changed[index] {
            state.changed[index] = false;
            return Some((index as u8, state.motors[index]));
        }
    }
    None
}

/// 某只手柄当前的震动强度；新会话握手时补发一次，避免游戏一直保持同一强度时主控端收不到。
pub fn current_rumble(pad: u8) -> [u8; 2] {
    rumble_slot().motors[pad_index(pad)]
}

fn record_rumble(index: usize, left: u8, right: u8) {
    let mut state = rumble_slot();
    if state.motors[index] != [left, right] {
        state.motors[index] = [left, right];
        state.changed[index] = true;
    }
}

/// ViGEmBus 驱动可用时才声明手柄能力。
pub fn available() -> bool {
    *AVAILABLE.get_or_init(|| Client::connect().is_ok())
}

/// 去掉运行环境不满足的手柄能力（没装 ViGEmBus 就不声明 `input.gamepad`）。
pub fn restrict(caps: Capabilities) -> Capabilities {
    if available() {
        caps
    } else {
        caps.without(INPUT_GAMEPAD)
    }
}

/// ViGEmBus 1.21 在 `wait_ready` 刚返回时仍可能短暂拒绝更新（`ERROR_NO_MORE_ITEMS`，
/// 259）；等一下重试即可，不能当成致命错误。
const NOT_READY: u32 = 259;

/// 创建并插入第 `index` 只虚拟手柄。
///
/// `wait_ready` 会等驱动把设备挂好（首次通常几十到几百毫秒），只在
/// 第一次收到该序号的手柄状态时执行。挂好后再空推几帧，把 `wait_ready` 之后的
/// 短暂未就绪窗口消化掉，避免第一帧手柄输入被丢掉。
fn ensure(index: usize) -> anyhow::Result<()> {
    let mut slots = lock();
    if slots[index].is_some() {
        return Ok(());
    }
    let client = Client::connect()?;
    let mut target = Xbox360Wired::new(client, TargetId::XBOX360_WIRED);
    target.plugin()?;
    target.wait_ready()?;
    let mut ready = false;
    for _ in 0..12 {
        match target.update(&XGamepad::default()) {
            Ok(()) => {
                ready = true;
                break;
            }
            Err(vigem_client::Error::WinError(NOT_READY)) => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => return Err(error.into()),
        }
    }
    if !ready {
        anyhow::bail!("虚拟手柄未就绪");
    }
    // 游戏通过 XInputSetState 写震动，ViGEmBus 用通知把左右马达强度送回来。
    // 拿不到通知不影响按键，只是这只手柄没有震动回传。
    match target.request_notification() {
        Ok(notification) => {
            notification.spawn_thread(move |_, note| {
                record_rumble(index, note.large_motor, note.small_motor);
            });
        }
        Err(error) => tracing::debug!(pad = index, %error, "虚拟手柄震动通知不可用"),
    }
    tracing::info!(pad = index, "虚拟手柄已插入（ViGEmBus Xbox 360）");
    slots[index] = Some(target);
    Ok(())
}

/// 用一帧完整状态覆盖第 `pad` 只虚拟手柄。
pub fn update(pad: u8, buttons: u16, axes: [i16; 4], triggers: [u8; 2]) -> anyhow::Result<()> {
    let index = pad_index(pad);
    ensure(index)?;
    let mut slots = lock();
    let Some(target) = slots[index].as_mut() else {
        return Ok(());
    };
    let state = XGamepad {
        buttons: XButtons(buttons),
        left_trigger: triggers[0],
        right_trigger: triggers[1],
        thumb_lx: axes[0],
        thumb_ly: axes[1],
        thumb_rx: axes[2],
        thumb_ry: axes[3],
    };
    // 之后偶发一次 259 也重试两下，仍失败就放手：下一次手柄事件会重建。
    for attempt in 0..3 {
        match target.update(&state) {
            Ok(()) => return Ok(()),
            Err(vigem_client::Error::WinError(NOT_READY)) if attempt < 2 => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// 清零所有虚拟手柄（松开所有键、摇杆回中）。没有虚拟手柄时是空操作。
pub fn release() {
    let mut slots = lock();
    for (index, slot) in slots.iter_mut().enumerate() {
        if let Some(target) = slot.as_mut() {
            if let Err(error) = target.update(&XGamepad::default()) {
                tracing::debug!(pad = index, %error, "手柄状态清零失败");
            }
        }
    }
}

/// 会话结束时调用：先清零，避免对端断线后按键卡住。
pub fn on_session_closed() {
    release();
}

#[cfg(test)]
mod tests {
    use super::*;
    use screenwall_proto::messages::pad;

    /// 真机冒烟：安装 ViGEmBus 后插入一只虚拟手柄、推一帧、再清零。
    /// 默认忽略，CI 与开发机没有驱动时 `cargo test` 不会碰内核驱动。
    #[test]
    #[ignore = "需要安装 ViGEmBus 驱动"]
    fn virtual_pad_accepts_state() {
        if !available() {
            eprintln!("ViGEmBus 不可用，跳过");
            return;
        }
        update(0, pad::A | pad::START, [12000, -12000, 0, 0], [255, 0]).expect("第一帧注入");
        release();
    }

    /// 多手柄：两只虚拟手柄各自收到不同的按键。
    #[test]
    #[ignore = "需要安装 ViGEmBus 驱动"]
    fn virtual_pads_accept_state() {
        use windows::Win32::UI::Input::XboxController::{XInputGetState, XINPUT_STATE};

        if !available() {
            eprintln!("ViGEmBus 不可用，跳过");
            return;
        }
        update(0, 0, [0; 4], [0, 0]).expect("插入第一只虚拟手柄");
        update(1, 0, [0; 4], [0, 0]).expect("插入第二只虚拟手柄");
        std::thread::sleep(Duration::from_millis(250));

        let mut before = [0u32; 4];
        for slot in 0..4u32 {
            let mut state = XINPUT_STATE::default();
            if unsafe { XInputGetState(slot, &mut state) } == 0 {
                before[slot as usize] = state.dwPacketNumber;
            }
        }

        update(0, pad::A, [0; 4], [0, 0]).expect("推第一只");
        update(1, pad::B, [0; 4], [0, 0]).expect("推第二只");

        let mut seen = Vec::new();
        for _ in 0..20 {
            seen.clear();
            for slot in 0..4u32 {
                let mut state = XINPUT_STATE::default();
                if unsafe { XInputGetState(slot, &mut state) } == 0
                    && state.dwPacketNumber != before[slot as usize]
                {
                    seen.push(state.Gamepad.wButtons.0);
                }
            }
            let has_a = seen.iter().any(|buttons| buttons & pad::A != 0);
            let has_b = seen.iter().any(|buttons| buttons & pad::B != 0);
            if has_a && has_b {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        release();
        assert!(
            seen.iter().any(|buttons| buttons & pad::A != 0)
                && seen.iter().any(|buttons| buttons & pad::B != 0),
            "两只虚拟手柄没有分别收到 A/B：{seen:?}"
        );
    }

    /// 震动回传闭环：游戏侧 XInputSetState → ViGEmBus 通知 → `take_rumble`。
    ///
    /// 先用 packet number 的变化认出虚拟手柄所在的 XInput 槽位，避免误震真实手柄。
    #[test]
    #[ignore = "需要安装 ViGEmBus 驱动"]
    fn virtual_pad_reports_rumble() {
        use windows::Win32::UI::Input::XboxController::{
            XInputGetState, XInputSetState, XINPUT_STATE, XINPUT_VIBRATION,
        };

        if !available() {
            eprintln!("ViGEmBus 不可用，跳过");
            return;
        }
        update(0, 0, [0; 4], [0, 0]).expect("插入虚拟手柄");
        std::thread::sleep(Duration::from_millis(200));

        let mut before = [0u32; 4];
        for slot in 0..4u32 {
            let mut state = XINPUT_STATE::default();
            if unsafe { XInputGetState(slot, &mut state) } == 0 {
                before[slot as usize] = state.dwPacketNumber;
            }
        }

        update(0, pad::A, [0; 4], [0, 0]).expect("推一帧按键");
        let mut virtual_slot = None;
        for _ in 0..20 {
            for slot in 0..4u32 {
                let mut state = XINPUT_STATE::default();
                if unsafe { XInputGetState(slot, &mut state) } == 0
                    && state.dwPacketNumber != before[slot as usize]
                {
                    virtual_slot = Some(slot);
                }
            }
            if virtual_slot.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let slot = virtual_slot.expect("未找到虚拟手柄的 XInput 槽位");

        while take_rumble().is_some() {}
        let vibration = XINPUT_VIBRATION {
            wLeftMotorSpeed: 30_000,
            wRightMotorSpeed: 15_000,
        };
        let result = unsafe { XInputSetState(slot, &vibration) };
        assert_eq!(result, 0, "XInputSetState 失败：{result}");

        let mut got = None;
        for _ in 0..40 {
            if let Some((pad, value)) = take_rumble() {
                if value != [0, 0] {
                    got = Some((pad, value));
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let _ = unsafe { XInputSetState(slot, &XINPUT_VIBRATION::default()) };
        release();
        let (pad, value) = got.expect("没有收到虚拟手柄的震动通知");
        assert_eq!(pad, 0, "震动应回传到第 0 只手柄");
        assert!(value != [0, 0]);
    }
}
