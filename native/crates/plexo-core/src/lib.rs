use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use plexo_http::{
    ControlSignal, DownloadRequest, DownloadSnapshot, ENGINE_BACKEND, ENGINE_VERSION, HttpError,
    download_with_rate,
};
use thiserror::Error;
use tokio::{
    sync::{Mutex, watch},
    task::JoinHandle,
    time::sleep,
};

const MAX_ACTIVE_OPERATIONS: usize = 32;
const MAX_RETAINED_OPERATIONS: usize = 64;
const MAX_URL_LENGTH: usize = 16_384;
const MAX_PATH_LENGTH: usize = 32_768;
const MAX_CONNECTIONS: usize = 64;
const MAX_STREAMS_PER_NETWORK: usize = 32;
const MAX_NETWORKS: usize = 16;
const CANCEL_WAIT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OperationState {
    pub operation_id: String,
    pub status: String,
    pub completed: u64,
    pub total: u64,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
pub struct EngineInfo {
    pub backend: String,
    pub version: String,
    pub dns_interface_pinning_supported: bool,
    pub platforms: Vec<String>,
}

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("ERR_ENGINE_SHUTDOWN: the native engine is shut down")]
    Shutdown,
    #[error("ERR_OPERATION_CAPACITY: too many native operations are active")]
    Capacity,
    #[error("ERR_OPERATION_NOT_FOUND: operation {0} does not exist")]
    NotFound(String),
    #[error("ERR_INVALID_REQUEST: {0}")]
    InvalidRequest(String),
}

struct Operation {
    receiver: watch::Receiver<DownloadSnapshot>,
    progress: watch::Sender<DownloadSnapshot>,
    control: watch::Sender<ControlSignal>,
    join: Option<JoinHandle<()>>,
    request: Option<DownloadRequest>,
    /// Live HTTP speed limit in bytes per second (0 = unlimited); None for lifecycle probes.
    speed: Option<Arc<AtomicU64>>,
}

#[derive(Default)]
struct State {
    operations: BTreeMap<u64, Operation>,
    is_shutdown: bool,
}

#[derive(Clone, Default)]
pub struct PlexoEngine {
    next_id: Arc<AtomicU64>,
    state: Arc<Mutex<State>>,
}

impl PlexoEngine {
    pub fn info(&self) -> EngineInfo {
        EngineInfo {
            backend: ENGINE_BACKEND.to_string(),
            version: ENGINE_VERSION.to_string(),
            dns_interface_pinning_supported: plexo_network::DNS_INTERFACE_PINNING_SUPPORTED,
            platforms: vec!["win32-x64".into(), "linux-x64".into()],
        }
    }

    pub async fn initialize(&self) {
        self.state.lock().await.is_shutdown = false;
    }

    /// Starts a lifecycle probe for verifying the native runtime and cancellation bridge.
    /// This does no network or file I/O and is not the production download implementation.
    pub async fn start_probe(
        &self,
        duration_ms: u64,
        update_interval_ms: u64,
    ) -> Result<String, CoreError> {
        if duration_ms == 0 || update_interval_ms == 0 {
            return Err(CoreError::InvalidRequest(
                "duration and update interval must be positive".into(),
            ));
        }
        if duration_ms > 86_400_000 || update_interval_ms > duration_ms {
            return Err(CoreError::InvalidRequest(
                "probe duration or update interval is out of range".into(),
            ));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let operation_id = id.to_string();
        let initial = DownloadSnapshot {
            operation_id: operation_id.clone(),
            backend: ENGINE_BACKEND.into(),
            status: "queued".into(),
            total: Some(duration_ms),
            ..Default::default()
        };
        let (progress_tx, receiver) = watch::channel(initial);
        let (control, control_rx) = watch::channel(ControlSignal::Run);
        {
            let mut state = self.state.lock().await;
            if state.is_shutdown {
                return Err(CoreError::Shutdown);
            }
            ensure_capacity(&mut state, None)?;
            state.operations.insert(
                id,
                Operation {
                    receiver,
                    progress: progress_tx.clone(),
                    control,
                    join: None,
                    request: None,
                    speed: None,
                },
            );
        }
        let join = tokio::spawn(run_probe(
            operation_id,
            duration_ms,
            update_interval_ms,
            control_rx,
            progress_tx,
        ));
        if let Some(operation) = self.state.lock().await.operations.get_mut(&id) {
            operation.join = Some(join);
        }
        Ok(id.to_string())
    }

    pub async fn get_state(&self, operation_id: &str) -> Result<OperationState, CoreError> {
        let snapshot = self.snapshot(operation_id).await?;
        Ok(OperationState {
            operation_id: snapshot.operation_id,
            status: snapshot.status,
            completed: snapshot.received,
            total: snapshot.total.unwrap_or(0),
            error: snapshot.error,
        })
    }

    pub async fn snapshot(&self, operation_id: &str) -> Result<DownloadSnapshot, CoreError> {
        let id = parse_id(operation_id)?;
        let state = self.state.lock().await;
        let operation = state
            .operations
            .get(&id)
            .ok_or_else(|| CoreError::NotFound(operation_id.into()))?;
        Ok(operation.receiver.borrow().clone())
    }

    pub async fn start_http_download(
        &self,
        mut request: DownloadRequest,
    ) -> Result<String, CoreError> {
        validate_download_request(&request)?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let operation_id = id.to_string();
        request.operation_id = Some(operation_id.clone());
        let initial = queued_snapshot(&operation_id, &request);
        let (progress_tx, receiver) = watch::channel(initial);
        let (control, control_rx) = watch::channel(ControlSignal::Run);
        let speed = Arc::new(AtomicU64::new(
            request.speed_limit_bytes_per_sec.unwrap_or(0),
        ));
        {
            let mut state = self.state.lock().await;
            if state.is_shutdown {
                return Err(CoreError::Shutdown);
            }
            ensure_capacity(&mut state, None)?;
            state.operations.insert(
                id,
                Operation {
                    receiver,
                    progress: progress_tx.clone(),
                    control,
                    join: None,
                    request: Some(request.clone()),
                    speed: Some(speed.clone()),
                },
            );
        }
        let join = spawn_download_task(operation_id, request, control_rx, progress_tx, speed);
        if let Some(operation) = self.state.lock().await.operations.get_mut(&id) {
            operation.join = Some(join);
        }
        Ok(id.to_string())
    }

    /// Pauses a running operation. The engine checkpoints metadata before the pause completes,
    /// and the operation can later be resumed under the same operation id.
    pub async fn pause(&self, operation_id: &str) -> Result<(), CoreError> {
        let id = parse_id(operation_id)?;
        let (join, progress) = {
            let mut state = self.state.lock().await;
            let operation = state
                .operations
                .get_mut(&id)
                .ok_or_else(|| CoreError::NotFound(operation_id.into()))?;
            let status = operation.receiver.borrow().status.clone();
            if !matches!(status.as_str(), "queued" | "running") {
                return Ok(());
            }
            operation.control.send_replace(ControlSignal::Pause);
            (operation.join.take(), operation.progress.clone())
        };
        wait_for_join(join, &progress, ControlSignal::Pause).await;
        Ok(())
    }

    /// Resumes a paused (or failed/cancelled) operation with the same operation id. Resume
    /// revalidates persisted metadata and the remote resource before continuing.
    pub async fn resume(&self, operation_id: &str) -> Result<String, CoreError> {
        let id = parse_id(operation_id)?;
        let (request, progress_tx, control_rx, speed) = {
            let mut state = self.state.lock().await;
            if state.is_shutdown {
                return Err(CoreError::Shutdown);
            }
            let operation = state
                .operations
                .get_mut(&id)
                .ok_or_else(|| CoreError::NotFound(operation_id.into()))?;
            let status = operation.receiver.borrow().status.clone();
            if !matches!(status.as_str(), "paused" | "error" | "cancelled") {
                return Err(CoreError::InvalidRequest(format!(
                    "operation {operation_id} is {status} and cannot be resumed"
                )));
            }
            if operation.join.is_some() {
                return Err(CoreError::InvalidRequest(format!(
                    "operation {operation_id} is still stopping"
                )));
            }
            let mut request = operation.request.clone().ok_or_else(|| {
                CoreError::InvalidRequest("operation has no download request".into())
            })?;
            request.resume = true;
            request.operation_id = Some(operation_id.to_string());
            let initial = queued_snapshot(operation_id, &request);
            let (progress_tx, receiver) = watch::channel(initial);
            let (control, control_rx) = watch::channel(ControlSignal::Run);
            let speed = operation
                .speed
                .clone()
                .unwrap_or_else(|| Arc::new(AtomicU64::new(0)));
            operation.speed = Some(speed.clone());
            operation.receiver = receiver;
            operation.progress = progress_tx.clone();
            operation.control = control;
            (request, progress_tx, control_rx, speed)
        };
        let join = spawn_download_task(
            operation_id.to_string(),
            request,
            control_rx,
            progress_tx,
            speed,
        );
        if let Some(operation) = self.state.lock().await.operations.get_mut(&id) {
            operation.join = Some(join);
        }
        Ok(operation_id.to_string())
    }

    /// Updates the live speed limit (bytes per second; None/0 = unlimited) of an HTTP download.
    /// Workers observe the new rate on their next chunk, including while the operation is paused
    /// so the limit chosen before Resume applies.
    pub async fn update_http_download_speed_limit(
        &self,
        operation_id: &str,
        limit: Option<u64>,
    ) -> Result<(), CoreError> {
        if limit == Some(0) {
            return Err(CoreError::InvalidRequest(
                "speed limit must be positive".into(),
            ));
        }
        let id = parse_id(operation_id)?;
        let state = self.state.lock().await;
        let operation = state
            .operations
            .get(&id)
            .ok_or_else(|| CoreError::NotFound(operation_id.into()))?;
        let speed = operation.speed.as_ref().ok_or_else(|| {
            CoreError::InvalidRequest(format!("operation {operation_id} is not an HTTP download"))
        })?;
        speed.store(limit.unwrap_or(0), Ordering::Relaxed);
        Ok(())
    }

    pub async fn cancel(&self, operation_id: &str) -> Result<(), CoreError> {
        let id = parse_id(operation_id)?;
        let (join, progress) = {
            let mut state = self.state.lock().await;
            let operation = state
                .operations
                .get_mut(&id)
                .ok_or_else(|| CoreError::NotFound(operation_id.into()))?;
            operation.control.send_replace(ControlSignal::Cancel);
            (operation.join.take(), operation.progress.clone())
        };
        wait_for_join(join, &progress, ControlSignal::Cancel).await;
        Ok(())
    }

    pub async fn shutdown(&self) {
        let operations = {
            let mut state = self.state.lock().await;
            state.is_shutdown = true;
            std::mem::take(&mut state.operations)
        };
        let mut waiters = Vec::new();
        for (_, operation) in operations {
            operation.control.send_replace(ControlSignal::Cancel);
            if let Some(mut join) = operation.join {
                waiters.push(tokio::spawn(async move {
                    if tokio::time::timeout(CANCEL_WAIT, &mut join).await.is_err() {
                        join.abort();
                        let _ = join.await;
                    }
                }));
            }
        }
        for waiter in waiters {
            let _ = waiter.await;
        }
    }
}

fn parse_id(operation_id: &str) -> Result<u64, CoreError> {
    operation_id
        .parse()
        .map_err(|_| CoreError::NotFound(operation_id.into()))
}

fn validate_download_request(request: &DownloadRequest) -> Result<(), CoreError> {
    if request.url.is_empty() || request.url.len() > MAX_URL_LENGTH {
        return Err(CoreError::InvalidRequest(
            "URL is missing or exceeds its length limit".into(),
        ));
    }
    if request.staging_path.as_os_str().is_empty()
        || request.staging_path.to_string_lossy().len() > MAX_PATH_LENGTH
    {
        return Err(CoreError::InvalidRequest(
            "staging path is missing or exceeds its length limit".into(),
        ));
    }
    if let Some(destination) = &request.destination_path
        && (destination.as_os_str().is_empty()
            || destination.to_string_lossy().len() > MAX_PATH_LENGTH)
    {
        return Err(CoreError::InvalidRequest(
            "destination path is missing or exceeds its length limit".into(),
        ));
    }
    if request.finalize && request.destination_path.is_none() {
        return Err(CoreError::InvalidRequest(
            "finalize requires a destination path".into(),
        ));
    }
    if request.max_connections == 0 || request.max_connections > MAX_CONNECTIONS {
        return Err(CoreError::InvalidRequest(format!(
            "connection limit must be from 1 through {MAX_CONNECTIONS}"
        )));
    }
    if request.networks.len() > MAX_NETWORKS {
        return Err(CoreError::InvalidRequest(
            "too many network bindings were supplied".into(),
        ));
    }
    if let Some(streams) = request.streams_per_network
        && (streams == 0 || streams > MAX_STREAMS_PER_NETWORK)
    {
        return Err(CoreError::InvalidRequest(format!(
            "streams per network must be from 1 through {MAX_STREAMS_PER_NETWORK}"
        )));
    }
    if request.speed_limit_bytes_per_sec == Some(0) {
        return Err(CoreError::InvalidRequest(
            "speed limit must be positive".into(),
        ));
    }
    if request.connect_timeout_ms == 0 || request.stall_timeout_ms == 0 {
        return Err(CoreError::InvalidRequest(
            "connect and stall timeouts must be positive".into(),
        ));
    }
    if request.connect_timeout_ms > 600_000 || request.stall_timeout_ms > 600_000 {
        return Err(CoreError::InvalidRequest("timeouts are too large".into()));
    }
    if request.max_retries > 100 || request.retry_base_ms > 60_000 {
        return Err(CoreError::InvalidRequest(
            "retry settings are out of range".into(),
        ));
    }
    if request.max_redirects == 0 || request.max_redirects > 20 {
        return Err(CoreError::InvalidRequest(
            "redirect limit must be from 1 through 20".into(),
        ));
    }
    if request.checkpoint_interval_ms > 600_000 {
        return Err(CoreError::InvalidRequest(
            "checkpoint interval is too large".into(),
        ));
    }
    if let Some(expected) = &request.expected_sha256
        && (expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        return Err(CoreError::InvalidRequest(
            "expected SHA-256 must be 64 hexadecimal characters".into(),
        ));
    }
    if let Some(metadata) = &request.metadata_path
        && (metadata.as_os_str().is_empty() || metadata.to_string_lossy().len() > MAX_PATH_LENGTH)
    {
        return Err(CoreError::InvalidRequest(
            "metadata path is missing or exceeds its length limit".into(),
        ));
    }
    Ok(())
}

fn queued_snapshot(operation_id: &str, request: &DownloadRequest) -> DownloadSnapshot {
    DownloadSnapshot {
        operation_id: operation_id.to_string(),
        backend: ENGINE_BACKEND.into(),
        status: "queued".into(),
        resumed: false,
        staging_path: Some(request.staging_path.to_string_lossy().into_owned()),
        ..Default::default()
    }
}

fn is_active(status: &str) -> bool {
    matches!(status, "queued" | "running")
}

fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "cancelled" | "error")
}

fn ensure_capacity(state: &mut State, exclude: Option<u64>) -> Result<(), CoreError> {
    let active = state
        .operations
        .iter()
        .filter(|(id, operation)| {
            Some(**id) != exclude && is_active(&operation.receiver.borrow().status)
        })
        .count();
    if active >= MAX_ACTIVE_OPERATIONS {
        return Err(CoreError::Capacity);
    }
    while state.operations.len() >= MAX_RETAINED_OPERATIONS {
        // Prefer forgetting terminal operations, then paused/idle ones. A queued or running
        // operation is never evicted: dropping its JoinHandle would detach the task, leaving it
        // writing the staging file and holding the staging lock with no way to cancel it.
        let evict = state
            .operations
            .iter()
            .filter_map(|(id, operation)| {
                let status = operation.receiver.borrow().status.clone();
                if is_terminal(&status) {
                    Some((0u8, *id))
                } else if !is_active(&status) {
                    Some((1u8, *id))
                } else {
                    None
                }
            })
            .min();
        let Some((_, id)) = evict else {
            return Err(CoreError::Capacity);
        };
        if let Some(operation) = state.operations.remove(&id) {
            operation.control.send_replace(ControlSignal::Cancel);
            if let Some(join) = operation.join {
                join.abort();
            }
        }
    }
    Ok(())
}

fn spawn_download_task(
    _operation_id: String,
    request: DownloadRequest,
    control_rx: watch::Receiver<ControlSignal>,
    progress_tx: watch::Sender<DownloadSnapshot>,
    speed: Arc<AtomicU64>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut control_watch = control_rx.clone();
        let task_progress = progress_tx.clone();
        let mut future = Box::pin(download_with_rate(
            request,
            control_rx,
            task_progress,
            speed,
        ));
        let outcome = loop {
            tokio::select! {
                result = &mut future => break DownloadOutcome::Finished(result),
                changed = control_watch.changed() => {
                    if changed.is_err() {
                        break DownloadOutcome::Finished(Err(HttpError::cancelled()));
                    }
                    let signal = *control_watch.borrow();
                    // Before the transfer loop starts (probe/metadata setup) the engine does not
                    // observe control signals, so drop the future immediately to cancel network I/O.
                    if signal != ControlSignal::Run && progress_tx.borrow().status == "queued" {
                        break DownloadOutcome::Stopped(signal);
                    }
                }
            }
        };
        match outcome {
            DownloadOutcome::Finished(result) => match result {
                Ok(_) => {
                    let snapshot = progress_tx.borrow().clone();
                    if snapshot.status != "completed" {
                        let mut snapshot = snapshot;
                        snapshot.status = "completed".into();
                        snapshot.error = None;
                        snapshot.error_code = None;
                        progress_tx.send_replace(snapshot);
                    }
                }
                Err(error) => {
                    let mut snapshot = progress_tx.borrow().clone();
                    match error.code.as_str() {
                        "ERR_CANCELLED" => snapshot.status = "cancelled".into(),
                        "ERR_PAUSED" => snapshot.status = "paused".into(),
                        _ => snapshot.status = "error".into(),
                    }
                    snapshot.error = Some(error.to_string());
                    snapshot.error_code = Some(error.code);
                    progress_tx.send_replace(snapshot);
                }
            },
            DownloadOutcome::Stopped(signal) => {
                drop(future);
                let mut snapshot = progress_tx.borrow().clone();
                match signal {
                    ControlSignal::Pause => {
                        snapshot.status = "paused".into();
                        snapshot.error = Some(HttpError::paused().to_string());
                        snapshot.error_code = Some("ERR_PAUSED".into());
                    }
                    _ => {
                        snapshot.status = "cancelled".into();
                        snapshot.error = Some(HttpError::cancelled().to_string());
                        snapshot.error_code = Some("ERR_CANCELLED".into());
                    }
                }
                progress_tx.send_replace(snapshot);
            }
        }
    })
}

enum DownloadOutcome {
    Finished(Result<plexo_http::DownloadResult, HttpError>),
    Stopped(ControlSignal),
}

async fn wait_for_join(
    join: Option<JoinHandle<()>>,
    progress: &watch::Sender<DownloadSnapshot>,
    signal: ControlSignal,
) {
    wait_for_join_with_timeout(join, progress, signal, CANCEL_WAIT).await;
}

async fn wait_for_join_with_timeout(
    join: Option<JoinHandle<()>>,
    progress: &watch::Sender<DownloadSnapshot>,
    signal: ControlSignal,
    timeout: Duration,
) {
    let Some(mut join) = join else {
        terminalize_after_forced_stop(progress, signal);
        return;
    };
    if tokio::time::timeout(timeout, &mut join).await.is_err() {
        join.abort();
        let _ = join.await;
        terminalize_after_forced_stop(progress, signal);
    }
}

/// A task that had to be aborted could not publish its own terminal state. Publish it here so
/// callers polling the snapshot never wait forever on a stale `running`/`queued` state.
fn terminalize_after_forced_stop(
    progress: &watch::Sender<DownloadSnapshot>,
    signal: ControlSignal,
) {
    let mut snapshot = progress.borrow().clone();
    if !is_active(&snapshot.status) {
        return;
    }
    match signal {
        ControlSignal::Pause => {
            snapshot.status = "paused".into();
            snapshot.error = Some(HttpError::paused().to_string());
            snapshot.error_code = Some("ERR_PAUSED".into());
        }
        ControlSignal::Cancel | ControlSignal::Run => {
            snapshot.status = "cancelled".into();
            snapshot.error = Some(HttpError::cancelled().to_string());
            snapshot.error_code = Some("ERR_CANCELLED".into());
        }
    }
    progress.send_replace(snapshot);
}

async fn run_probe(
    operation_id: String,
    duration_ms: u64,
    update_interval_ms: u64,
    mut control: watch::Receiver<ControlSignal>,
    progress_tx: watch::Sender<DownloadSnapshot>,
) {
    let mut snapshot = progress_tx.borrow().clone();
    snapshot.status = "running".into();
    snapshot.error = None;
    snapshot.error_code = None;
    progress_tx.send_replace(snapshot);
    let start = tokio::time::Instant::now();
    let interval = Duration::from_millis(update_interval_ms.min(duration_ms).max(1));
    loop {
        tokio::select! {
            _ = sleep(interval) => {
                let completed = start.elapsed().as_millis().min(duration_ms as u128) as u64;
                let finished = completed >= duration_ms;
                let mut snapshot = progress_tx.borrow().clone();
                snapshot.status = if finished { "completed".into() } else { "running".into() };
                snapshot.received = if finished { duration_ms } else { completed };
                snapshot.total = Some(duration_ms);
                progress_tx.send_replace(snapshot);
                if finished { break; }
            }
            changed = control.changed() => {
                if changed.is_err() || *control.borrow() == ControlSignal::Cancel {
                    let mut snapshot = progress_tx.borrow().clone();
                    snapshot.status = "cancelled".into();
                    snapshot.received = start.elapsed().as_millis().min(duration_ms as u128) as u64;
                    snapshot.total = Some(duration_ms);
                    snapshot.error = Some(HttpError::cancelled().to_string());
                    snapshot.error_code = Some("ERR_CANCELLED".into());
                    progress_tx.send_replace(snapshot);
                    break;
                }
            }
        }
    }
    let _ = operation_id;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn probe_completes_and_reports_a_terminal_state() {
        let engine = PlexoEngine::default();
        engine.initialize().await;
        let id = engine.start_probe(30, 5).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if engine.get_state(&id).await.unwrap().status == "completed" {
                    break;
                }
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(engine.get_state(&id).await.unwrap().completed, 30);
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn cancellation_is_cooperative_and_shutdown_cleans_up_tasks() {
        let engine = PlexoEngine::default();
        engine.initialize().await;
        let id = engine.start_probe(10_000, 10).await.unwrap();
        engine.cancel(&id).await.unwrap();
        assert_eq!(engine.get_state(&id).await.unwrap().status, "cancelled");
        let running = engine.start_probe(10_000, 10).await.unwrap();
        engine.shutdown().await;
        assert!(matches!(
            engine.start_probe(1, 1).await,
            Err(CoreError::Shutdown)
        ));
        assert!(matches!(
            engine.get_state(&running).await,
            Err(CoreError::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn validates_download_request_limits() {
        let engine = PlexoEngine::default();
        engine.initialize().await;
        let mut request = DownloadRequest::new("http://example.test/file", "x.part".into(), 1);
        request.max_connections = 0;
        assert!(matches!(
            engine.start_http_download(request).await,
            Err(CoreError::InvalidRequest(_))
        ));
        let mut request = DownloadRequest::new("http://example.test/file", "x.part".into(), 1);
        request.finalize = true;
        assert!(matches!(
            engine.start_http_download(request).await,
            Err(CoreError::InvalidRequest(_))
        ));
        let mut request = DownloadRequest::new("http://example.test/file", "x.part".into(), 1);
        request.expected_sha256 = Some("not-a-hash".into());
        assert!(matches!(
            engine.start_http_download(request).await,
            Err(CoreError::InvalidRequest(_))
        ));
        engine.shutdown().await;
    }

    fn dummy_operation(status: &str) -> Operation {
        let snapshot = DownloadSnapshot {
            operation_id: "op".into(),
            status: status.into(),
            ..Default::default()
        };
        let (progress, receiver) = watch::channel(snapshot);
        let (control, _control_rx) = watch::channel(ControlSignal::Run);
        Operation {
            receiver,
            progress,
            control,
            join: None,
            request: None,
            speed: None,
        }
    }

    #[tokio::test]
    async fn live_speed_limit_updates_reach_an_existing_http_operation() {
        let engine = PlexoEngine::default();
        let rate = Arc::new(AtomicU64::new(64 * 1024));
        let mut operation = dummy_operation("paused");
        operation.speed = Some(rate.clone());
        engine.state.lock().await.operations.insert(1, operation);
        engine
            .update_http_download_speed_limit("1", Some(512 * 1024))
            .await
            .unwrap();
        assert_eq!(rate.load(Ordering::Relaxed), 512 * 1024);
        engine
            .update_http_download_speed_limit("1", None)
            .await
            .unwrap();
        assert_eq!(rate.load(Ordering::Relaxed), 0);
        assert!(matches!(
            engine.update_http_download_speed_limit("1", Some(0)).await,
            Err(CoreError::InvalidRequest(_))
        ));
        assert!(matches!(
            engine.update_http_download_speed_limit("99", Some(1)).await,
            Err(CoreError::NotFound(_))
        ));
        engine
            .state
            .lock()
            .await
            .operations
            .insert(2, dummy_operation("running"));
        assert!(matches!(
            engine.update_http_download_speed_limit("2", Some(1)).await,
            Err(CoreError::InvalidRequest(_))
        ));
    }

    #[tokio::test]
    async fn forced_stop_publishes_terminal_state_when_a_task_must_be_aborted() {
        let initial = DownloadSnapshot {
            operation_id: "op".into(),
            status: "running".into(),
            ..Default::default()
        };
        let (progress, receiver) = watch::channel(initial);
        let join = tokio::spawn(async {
            // Simulates a task stuck in a non-cooperative await past the stop timeout.
            tokio::time::sleep(Duration::from_secs(60)).await;
        });
        wait_for_join_with_timeout(
            Some(join),
            &progress,
            ControlSignal::Cancel,
            Duration::from_millis(20),
        )
        .await;
        let snapshot = receiver.borrow().clone();
        assert_eq!(snapshot.status, "cancelled");
        assert_eq!(snapshot.error_code.as_deref(), Some("ERR_CANCELLED"));

        let initial = DownloadSnapshot {
            operation_id: "op2".into(),
            status: "queued".into(),
            ..Default::default()
        };
        let (progress, receiver) = watch::channel(initial);
        wait_for_join_with_timeout(
            None,
            &progress,
            ControlSignal::Pause,
            Duration::from_millis(1),
        )
        .await;
        let snapshot = receiver.borrow().clone();
        assert_eq!(snapshot.status, "paused");
        assert_eq!(snapshot.error_code.as_deref(), Some("ERR_PAUSED"));

        // A task that already published a terminal snapshot is left untouched.
        let initial = DownloadSnapshot {
            operation_id: "op3".into(),
            status: "completed".into(),
            ..Default::default()
        };
        let (progress, receiver) = watch::channel(initial);
        wait_for_join_with_timeout(
            None,
            &progress,
            ControlSignal::Cancel,
            Duration::from_millis(1),
        )
        .await;
        assert_eq!(receiver.borrow().status, "completed");
    }

    #[tokio::test]
    async fn retained_operation_eviction_prefers_terminal_then_paused_and_never_drops_active() {
        let mut state = State::default();
        // 10 active + 54 idle, exactly at the retention limit, with no terminal operations yet.
        let mut active_ids = Vec::new();
        for index in 0..64u64 {
            let status = if index < 10 { "running" } else { "paused" };
            if index < 10 {
                active_ids.push(index + 1);
            }
            state.operations.insert(index + 1, dummy_operation(status));
        }
        ensure_capacity(&mut state, None).unwrap();
        assert!(state.operations.len() < MAX_RETAINED_OPERATIONS);
        for id in &active_ids {
            assert!(
                state.operations.contains_key(id),
                "active operation {id} was evicted"
            );
        }
        let removed: Vec<u64> = (1..=64)
            .filter(|id| !state.operations.contains_key(id))
            .collect();
        // The oldest idle (paused) operation is evicted first, never a running one.
        assert_eq!(removed, vec![11]);

        // Terminal operations are evicted before idle non-terminal ones.
        let mut state = State::default();
        for index in 0..63u64 {
            state.operations.insert(
                index + 1,
                dummy_operation(if index == 0 { "completed" } else { "paused" }),
            );
        }
        state.operations.insert(64, dummy_operation("running"));
        ensure_capacity(&mut state, None).unwrap();
        assert!(!state.operations.contains_key(&1));
        assert!(state.operations.contains_key(&2));
        assert!(state.operations.contains_key(&64));
    }
}
