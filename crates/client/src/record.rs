//! 会话录制：画面由前端 `MediaRecorder` 编码成 WebM，这里按分块追加落盘。
//!
//! 前端用 `canvas.captureStream()` 录远端画面，每 2 秒把一块 WebM 字节编码成
//! base64 交给 [`Hub::append`]；大块数据分多次过 IPC，避免一次性把几分钟的
//! 录像塞进一条命令。
//!
//! 键鼠输入在 [`Hub::log_input`] 里追加到同名 `.inputs.jsonl`，每行是
//! `{"t": 毫秒, "events": [...]}`，与视频同一时间轴（从录制开始算）。
//! 录完得到两个文件：`Session-时间.webm` 和 `Session-时间.inputs.jsonl`。

use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;
use std::time::Instant;

use base64::Engine as _;
use screenwall_proto::InputEvent;
use serde::Serialize;

/// 单块上限：前端每 2 秒推一次，正常只有几百 KB；异常调用不该把内存吃光。
const MAX_CHUNK_BYTES: usize = 16 * 1024 * 1024;

/// 是否存在正在进行的录制，以及每个文件的句柄。
#[derive(Default)]
pub struct Hub {
    active: Option<Session>,
    /// 上一次录制的信息，会话被后端提前关掉后前端再调 stop 也能拿到路径。
    last: Option<RecordingInfo>,
    next_id: u64,
}

struct Session {
    info: RecordingInfo,
    webm: File,
    inputs: File,
    started: Instant,
    bytes: u64,
}

/// 返回给前端的录制信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingInfo {
    pub id: u64,
    /// 视频文件（WebM，MediaRecorder 的 VP8/VP9）。
    pub path: String,
    /// 输入日志（JSON Lines）。
    pub inputs_path: String,
}

impl Hub {
    /// 开始一次录制，返回文件位置；同一时间只允许一条。
    pub fn start(&mut self, device_id: &str, device_name: &str) -> Result<RecordingInfo, String> {
        self.start_in(recording_root(), device_id, device_name)
    }

    fn start_in(
        &mut self,
        dir: PathBuf,
        device_id: &str,
        device_name: &str,
    ) -> Result<RecordingInfo, String> {
        if self.active.is_some() {
            return Err("已有录制正在进行".into());
        }
        fs::create_dir_all(&dir).map_err(|error| format!("创建录制目录失败: {error}"))?;
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
        let mut path = dir.join(format!("Session-{stamp}.webm"));
        let mut index = 1;
        while path.exists() {
            path = dir.join(format!("Session-{stamp} ({index}).webm"));
            index += 1;
        }
        let inputs_path = path.with_extension("inputs.jsonl");
        let webm = File::create(&path).map_err(|error| format!("创建录像文件失败: {error}"))?;
        let mut inputs =
            File::create(&inputs_path).map_err(|error| format!("创建输入日志失败: {error}"))?;
        // 第一行记设备和版本，回放/取证时知道这是哪台机器。
        let meta = serde_json::json!({
            "t": 0,
            "deviceId": device_id,
            "deviceName": device_name,
            "app": format!("ScreenWall {}", env!("CARGO_PKG_VERSION")),
        });
        writeln!(inputs, "{meta}").map_err(|error| format!("写入输入日志失败: {error}"))?;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let info = RecordingInfo {
            id: self.next_id,
            path: path.to_string_lossy().to_string(),
            inputs_path: inputs_path.to_string_lossy().to_string(),
        };
        self.active = Some(Session {
            info: info.clone(),
            webm,
            inputs,
            started: Instant::now(),
            bytes: 0,
        });
        tracing::info!(path = %info.path, inputs = %info.inputs_path, "开始会话录制");
        Ok(info)
    }

    /// 追加一块 WebM 数据（base64）。`id` 不匹配说明前端还拿着旧录制。
    pub fn append(&mut self, id: u64, data: &str) -> Result<(), String> {
        let Some(session) = self.active.as_mut() else {
            return Err("没有进行中的录制".into());
        };
        if session.info.id != id {
            return Err("录制会话已切换".into());
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data.as_bytes())
            .map_err(|error| format!("录像数据损坏: {error}"))?;
        if bytes.is_empty() || bytes.len() > MAX_CHUNK_BYTES {
            return Err("录像分块大小异常".into());
        }
        session
            .webm
            .write_all(&bytes)
            .map_err(|error| format!("写入录像失败: {error}"))?;
        session.bytes += bytes.len() as u64;
        Ok(())
    }

    /// 记录一批输入事件；没有在录制时是空操作。
    pub fn log_input(&mut self, events: &[InputEvent]) {
        let Some(session) = self.active.as_mut() else {
            return;
        };
        if events.is_empty() {
            return;
        }
        let record = serde_json::json!({
            "t": session.started.elapsed().as_millis() as u64,
            "events": events,
        });
        if writeln!(session.inputs, "{record}").is_err() {
            tracing::warn!("写入录制输入日志失败");
        }
    }

    /// 结束录制并刷盘；重复调用同一 id 会返回上次的结果。
    pub fn stop(&mut self, id: u64) -> Result<RecordingInfo, String> {
        if let Some(session) = self.active.take() {
            if session.info.id != id {
                self.active = Some(session);
                return Err("录制会话已切换".into());
            }
            let info = Self::finalize(session);
            // 记住上一次结果：同一 id 再 stop 一次（前端收尾重复调用）也返回路径。
            self.last = Some(info.clone());
            return Ok(info);
        }
        if let Some(last) = &self.last {
            if last.id == id {
                return Ok(last.clone());
            }
        }
        Err("没有进行中的录制".into())
    }

    /// 会话结束/退出时收尾；前端随后再调 stop 仍能拿到上一次的路径。
    pub fn reset(&mut self) {
        if let Some(session) = self.active.take() {
            self.last = Some(Self::finalize(session));
        }
    }

    fn finalize(mut session: Session) -> RecordingInfo {
        let _ = session.webm.flush();
        let _ = session.inputs.flush();
        let _ = session.webm.sync_all();
        let _ = session.inputs.sync_all();
        let info = session.info.clone();
        tracing::info!(
            path = %info.path,
            bytes = session.bytes,
            seconds = session.started.elapsed().as_secs(),
            "会话录制已保存"
        );
        info
    }
}

/// 录像默认放在 `%USERPROFILE%\Videos\ScreenWall`。
fn recording_root() -> PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join("Videos").join("ScreenWall")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "screenwall-record-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        dir
    }

    #[test]
    fn writes_chunks_and_input_log() {
        let dir = temp_dir("basic");
        let mut hub = Hub::default();
        let info = hub.start_in(dir.clone(), "dev-1", "测试机").unwrap();
        let chunk = base64::engine::general_purpose::STANDARD.encode(b"webm-bytes");
        hub.append(info.id, &chunk).unwrap();
        hub.log_input(&[InputEvent::Key {
            scan: 0x1e,
            down: true,
            ext: false,
        }]);
        let stopped = hub.stop(info.id).unwrap();
        assert_eq!(fs::read(&stopped.path).unwrap(), b"webm-bytes");
        let log = fs::read_to_string(&stopped.inputs_path).unwrap();
        assert!(log.contains("dev-1"));
        assert!(log.contains("\"k\":\"key\""));
        assert!(log.contains("\"scan\":30"));
        // 重复 stop 同一 id 返回上次结果。
        assert_eq!(hub.stop(info.id).unwrap().path, stopped.path);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_second_recording_and_wrong_id() {
        let dir = temp_dir("reject");
        let mut hub = Hub::default();
        let info = hub.start_in(dir.clone(), "dev", "机器").unwrap();
        assert!(hub.start_in(dir.clone(), "dev", "机器").is_err());
        let chunk = base64::engine::general_purpose::STANDARD.encode(b"x");
        assert!(hub.append(info.id + 1, &chunk).is_err());
        hub.reset();
        assert!(hub.append(info.id, &chunk).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_empty_chunk() {
        let dir = temp_dir("size");
        let mut hub = Hub::default();
        let info = hub.start_in(dir.clone(), "dev", "机器").unwrap();
        assert!(hub.append(info.id, "").is_err());
        let bytes = base64::engine::general_purpose::STANDARD.encode(vec![0u8; 1024]);
        assert!(hub.append(info.id, &bytes).is_ok());
        hub.reset();
        let _ = fs::remove_dir_all(&dir);
    }
}
