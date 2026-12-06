//! 手柄注入：把 `InputEvent::Pad` 通过 ViGEmBus 虚拟成一只 Xbox 360 手柄。
//!
//! ViGEmBus 是可选依赖（内核驱动，需单独安装）。驱动不可用时本模块
//! [`available`] 返回 `false`，能力协商里不会声明 `input.gamepad`，
//! 主控端据此把手柄按钮降级成键盘/鼠标或直接提示不可用。
//!
//! 虚拟手柄在第一次收到手柄状态时创建并插入，之后一直保留；会话结束时
//! 只把手柄状态清零（[`release`]），不反复插拔（每次插拔 Windows 都会响
//! 设备提示音）。进程退出时 `Xbox360Wired` 的 `Drop` 会把手柄拔掉。

use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use screenwall_proto::caps::{Capabilities, INPUT_GAMEPAD};
use vigem_client::{Client, TargetId, XButtons, XGamepad, Xbox360Wired};

/// 驱动是否可用（只探测一次）。
static AVAILABLE: OnceLock<bool> = OnceLock::new();
/// 当前虚拟手柄；`None` = 还没创建。
static SINK: OnceLock<Mutex<Option<Xbox360Wired<Client>>>> = OnceLock::new();
/// 游戏写入虚拟手柄的震动状态：(左马达, 右马达, 自上次取走后是否变化)。
static RUMBLE: OnceLock<Mutex<([u8; 2], bool)>> = OnceLock::new();

fn sink() -> &'static Mutex<Option<Xbox360Wired<Client>>> {
    SINK.get_or_init(|| Mutex::new(None))
}

fn lock() -> MutexGuard<'static, Option<Xbox360Wired<Client>>> {
    // 输入线程里一旦中毒就没有恢复的意义，直接放弃这次注入。
    sink().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn rumble_slot() -> MutexGuard<'static, ([u8; 2], bool)> {
    RUMBLE
        .get_or_init(|| Mutex::new(([0, 0], false)))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 取走上一次通知以来的震动变化；没变化返回 `None`。
///
/// 会话循环按 30Hz 轮询，只有游戏真的改了马达强度才会发消息。
pub fn take_rumble() -> Option<[u8; 2]> {
    let mut state = rumble_slot();
    if state.1 {
        state.1 = false;
        Some(state.0)
    } else {
        None
    }
}

/// 当前震动强度；新会话握手时补发一次，避免游戏一直保持同一强度时主控端收不到。
pub fn current_rumble() -> [u8; 2] {
    rumble_slot().0
}

fn record_rumble(left: u8, right: u8) {
    let mut state = rumble_slot();
    if state.0 != [left, right] {
        state.0 = [left, right];
        state.1 = true;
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

/// 创建并插入虚拟手柄。
///
/// `wait_ready` 会等驱动把设备挂好（首次通常几十到几百毫秒），只在
/// 第一次收到手柄状态时执行。挂好后再空推几帧，把 `wait_ready` 之后的
/// 短暂未就绪窗口消化掉，避免第一帧手柄输入被丢掉。
fn ensure() -> anyhow::Result<()> {
    let mut slot = lock();
    if slot.is_some() {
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
    // 拿不到通知不影响按键，只是这次没有震动回传。
    match target.request_notification() {
        Ok(notification) => {
            notification.spawn_thread(|_, note| {
                record_rumble(note.large_motor, note.small_motor);
            });
        }
        Err(error) => tracing::debug!(%error, "虚拟手柄震动通知不可用"),
    }
    tracing::info!("虚拟手柄已插入（ViGEmBus Xbox 360）");
    *slot = Some(target);
    Ok(())
}

/// 用一帧完整状态覆盖虚拟手柄。
pub fn update(buttons: u16, axes: [i16; 4], triggers: [u8; 2]) -> anyhow::Result<()> {
    ensure()?;
    let mut slot = lock();
    let Some(target) = slot.as_mut() else {
        return Ok(());
    };
    let pad = XGamepad {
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
        match target.update(&pad) {
            Ok(()) => return Ok(()),
            Err(vigem_client::Error::WinError(NOT_READY)) if attempt < 2 => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// 清零手柄状态（松开所有键、摇杆回中）。没有虚拟手柄时是空操作。
pub fn release() {
    let mut slot = lock();
    if let Some(target) = slot.as_mut() {
        if let Err(error) = target.update(&XGamepad::default()) {
            tracing::debug!(%error, "手柄状态清零失败");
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
        update(pad::A | pad::START, [12000, -12000, 0, 0], [255, 0]).expect("第一帧注入");
        release();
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
        update(0, [0; 4], [0, 0]).expect("插入虚拟手柄");
        std::thread::sleep(Duration::from_millis(200));

        let mut before = [0u32; 4];
        for slot in 0..4u32 {
            let mut state = XINPUT_STATE::default();
            if unsafe { XInputGetState(slot, &mut state) } == 0 {
                before[slot as usize] = state.dwPacketNumber;
            }
        }

        update(pad::A, [0; 4], [0, 0]).expect("推一帧按键");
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
            if let Some(value) = take_rumble() {
                if value != [0, 0] {
                    got = Some(value);
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let _ = unsafe { XInputSetState(slot, &XINPUT_VIBRATION::default()) };
        release();
        assert!(got.is_some(), "没有收到虚拟手柄的震动通知");
    }
}
