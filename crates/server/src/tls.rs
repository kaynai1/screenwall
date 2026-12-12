//! 监听层：可选的 TLS 终结，以及明文路径的 TCP_NODELAY。
//!
//! TLS 握手从 accept 循环里移出去了：一个只建 TCP、不发 ClientHello 的慢客户端
//! 以前会卡住整个接收循环，让全站新连接停摆。现在每次握手都是独立任务并带超时，
//! 完成的连接通过有界队列交给 axum；同时用信号量限制并发握手数，防止握手洪泛。

use std::fs::File;
use std::io::BufReader;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use rustls::ServerConfig;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Semaphore};
use tokio_rustls::server::TlsStream;
use tokio_rustls::TlsAcceptor;

/// 单次 TLS 握手的上限；超时就丢弃这条连接，不占着并发额度。
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// 已握手完成、等待 axum 取走的连接上限。
const HANDSHAKE_BACKLOG: usize = 256;
/// 同时进行的 TLS 握手上限。
const HANDSHAKE_CONCURRENCY: usize = 256;

/// 读取 PEM 证书链与私钥，构造 rustls 服务端配置。
///
/// 同时启用 rustls 的 ring 后端，避免依赖 aws-lc-rs 的本地编译链。
pub fn load_server_config(cert_path: &Path, key_path: &Path) -> Result<Arc<ServerConfig>> {
    let _ = rustls::crypto::ring::default_provider().install_default();

    let mut cert_reader = BufReader::new(
        File::open(cert_path)
            .with_context(|| format!("打开 TLS 证书 {} 失败", cert_path.display()))?,
    );
    let certs = rustls_pemfile::certs(&mut cert_reader)
        .collect::<std::result::Result<Vec<_>, _>>()
        .with_context(|| format!("解析 TLS 证书 {} 失败", cert_path.display()))?;
    if certs.is_empty() {
        bail!("TLS 证书 {} 中没有找到证书", cert_path.display());
    }

    let mut key_reader = BufReader::new(
        File::open(key_path)
            .with_context(|| format!("打开 TLS 私钥 {} 失败", key_path.display()))?,
    );
    let key = rustls_pemfile::private_key(&mut key_reader)
        .with_context(|| format!("解析 TLS 私钥 {} 失败", key_path.display()))?
        .with_context(|| format!("TLS 私钥 {} 中没有找到私钥", key_path.display()))?;

    let config = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .context("TLS 证书与私钥不匹配")?;
    Ok(Arc::new(config))
}

/// 在 TCP 监听层完成 TLS 握手；握手失败只丢弃该连接，不影响服务器。
pub struct TlsListener {
    local: SocketAddr,
    accepted: mpsc::Receiver<(TlsStream<TcpStream>, SocketAddr)>,
    accept_task: tokio::task::JoinHandle<()>,
}

impl TlsListener {
    pub fn new(inner: TcpListener, config: Arc<ServerConfig>) -> Self {
        let local = inner
            .local_addr()
            .unwrap_or_else(|_| SocketAddr::from(([0, 0, 0, 0], 0)));
        let acceptor = TlsAcceptor::from(config);
        let (tx, accepted) = mpsc::channel(HANDSHAKE_BACKLOG);
        let permits = Arc::new(Semaphore::new(HANDSHAKE_CONCURRENCY));
        let accept_task = tokio::spawn(async move {
            loop {
                let (stream, addr) = match inner.accept().await {
                    Ok(conn) => conn,
                    Err(error) => {
                        tracing::warn!("接受 TCP 连接失败: {error}");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let _ = stream.set_nodelay(true);
                // 握手并发已满时直接丢弃，避免攻击者用大量半开连接堆任务。
                let permit = match permits.clone().try_acquire_owned() {
                    Ok(permit) => permit,
                    Err(_) => {
                        tracing::warn!("TLS 握手并发已满，丢弃来自 {addr} 的连接");
                        continue;
                    }
                };
                let acceptor = acceptor.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    match tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await {
                        Ok(Ok(tls)) => {
                            // axum 侧的接收队列满时等一等，形成背压。
                            let _ = tx.send((tls, addr)).await;
                        }
                        Ok(Err(error)) => {
                            tracing::debug!("TLS 握手失败（{addr}）: {error}");
                        }
                        Err(_) => {
                            tracing::debug!("TLS 握手超时（{addr}）");
                        }
                    }
                });
            }
        });
        Self {
            local,
            accepted,
            accept_task,
        }
    }
}

impl Drop for TlsListener {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

/// 明文监听：统一设置 TCP_NODELAY，避免小包被 Nagle 拖到 40ms。
pub struct NoDelayListener {
    inner: TcpListener,
}

impl NoDelayListener {
    pub fn new(inner: TcpListener) -> Self {
        Self { inner }
    }
}

impl axum::serve::Listener for NoDelayListener {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            match self.inner.accept().await {
                Ok((stream, addr)) => {
                    let _ = stream.set_nodelay(true);
                    return (stream, addr);
                }
                Err(error) => {
                    tracing::warn!("接受 TCP 连接失败: {error}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

/// 客户端地址的 ConnectInfo 载体。
///
/// 用本地 newtype 而不是直接 `SocketAddr`：孤儿规则不允许为外来类型
/// `SocketAddr` 实现 axum 的 `Connected`，而 TLS 监听需要自定义实现。
#[derive(Debug, Clone, Copy)]
pub struct PeerAddr(pub SocketAddr);

impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, TcpListener>>
    for PeerAddr
{
    fn connect_info(stream: axum::serve::IncomingStream<'_, TcpListener>) -> Self {
        PeerAddr(*stream.remote_addr())
    }
}

impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, TlsListener>>
    for PeerAddr
{
    fn connect_info(stream: axum::serve::IncomingStream<'_, TlsListener>) -> Self {
        PeerAddr(*stream.remote_addr())
    }
}

impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, NoDelayListener>>
    for PeerAddr
{
    fn connect_info(stream: axum::serve::IncomingStream<'_, NoDelayListener>) -> Self {
        PeerAddr(*stream.remote_addr())
    }
}

impl axum::serve::Listener for TlsListener {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            match self.accepted.recv().await {
                Some(connection) => return connection,
                None => {
                    // accept 任务意外结束：慢一点重试，避免忙等。
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(self.local)
    }
}
