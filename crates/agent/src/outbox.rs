//! 视频帧出站槽：只保留最新一帧。
//!
//! 编码线程按 30-60 fps 往连接里送帧，写任务却可能被对端 TCP 窗口卡住。
//! 如果视频帧和普通消息共用无界队列，几秒就能堆出几十上百 MB，表现为延迟
//! 越来越大、内存飙升。这里给视频单独一个「单槽」：新帧直接覆盖还没发出的
//! 旧帧，写任务永远只拿到最新画面；控制消息仍走原来的无界通道，不会被丢。

use std::sync::{Arc, Mutex};

use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Message as WsMessage;

/// 每个连接一个；`put` 由编码线程调用，`take` 由写任务调用。
pub struct VideoOutbox {
    slot: Mutex<Option<WsMessage>>,
    notify: Notify,
}

impl VideoOutbox {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            slot: Mutex::new(None),
            notify: Notify::new(),
        })
    }

    /// 放入最新一帧；上一帧还没发出去就被覆盖（拥塞时宁可丢帧也不排队）。
    pub fn put(&self, message: WsMessage) {
        let replaced = {
            let mut slot = self.slot.lock().unwrap_or_else(|error| error.into_inner());
            slot.replace(message).is_some()
        };
        if replaced {
            tracing::debug!("视频帧拥塞，覆盖尚未发出的旧帧");
        }
        self.notify.notify_one();
    }

    /// 等下一帧。返回的永远是当前最新的一帧。
    pub async fn take(&self) -> WsMessage {
        loop {
            // 先登记通知再检查槽位，避免 put 恰好发生在检查之后、await 之前。
            let notified = self.notify.notified();
            if let Some(message) = self
                .slot
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take()
            {
                return message;
            }
            notified.await;
        }
    }
}
