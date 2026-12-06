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

fn sink() -> &'static Mutex<Option<Xbox360Wired<Client>>> {
    SINK.get_or_init(|| Mutex::new(None))
}

fn lock() -> MutexGuard<'static, Option<Xbox360Wired<Client>>> {
    // 输入线程里一旦中毒就没有恢复的意义，直接放弃这次注入。
    sink().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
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
}
