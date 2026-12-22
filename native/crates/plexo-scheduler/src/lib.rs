use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use tokio::sync::watch;

/// Latest-only progress state. `watch` stores one snapshot and coalesces updates for slow readers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProgressSnapshot {
    pub operation_id: String,
    pub status: String,
    pub completed: u64,
    pub total: u64,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ProgressPublisher {
    sender: watch::Sender<ProgressSnapshot>,
}

impl ProgressPublisher {
    pub fn new(initial: ProgressSnapshot) -> (Self, watch::Receiver<ProgressSnapshot>) {
        let (sender, receiver) = watch::channel(initial);
        (Self { sender }, receiver)
    }

    pub fn publish(&self, snapshot: ProgressSnapshot) {
        self.sender.send_replace(snapshot);
    }
}

pub const MIB: u64 = 1024 * 1024;
pub const DEFAULT_MAX_BLOCK_BYTES: u64 = 4 * MIB;
pub const MIN_BLOCK_BYTES: u64 = MIB;
pub const START_STREAMS_PER_NETWORK: usize = 8;
pub const MAX_STREAMS_PER_NETWORK: usize = 32;
const BLOCKS_PER_STREAM: u64 = 2;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PlannedBlock {
    pub index: usize,
    pub range_start: u64,
    pub range_end: Option<u64>,
}

impl PlannedBlock {
    pub fn length(&self) -> Option<u64> {
        self.range_end
            .map(|end| end.saturating_sub(self.range_start).saturating_add(1))
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DownloadPlan {
    pub block_size_bytes: u64,
    pub blocks: Vec<PlannedBlock>,
}

/// Cuts a file into blocks. A server without range support (or an unknown size) gets a single
/// open-ended request. The block cap keeps a slow last connection from holding a large file up.
pub fn plan_download(
    total_bytes: Option<u64>,
    splittable: bool,
    network_count: usize,
    max_block_bytes: Option<u64>,
) -> DownloadPlan {
    let network_count = network_count.max(1) as u64;
    let total = total_bytes.unwrap_or(0);
    if !splittable || total == 0 {
        return DownloadPlan {
            block_size_bytes: total,
            blocks: vec![PlannedBlock {
                index: 0,
                range_start: 0,
                range_end: None,
            }],
        };
    }
    let max_block = max_block_bytes.unwrap_or(DEFAULT_MAX_BLOCK_BYTES).max(1);
    let target_blocks = network_count
        .saturating_mul(START_STREAMS_PER_NETWORK as u64)
        .saturating_mul(BLOCKS_PER_STREAM);
    let per_block = total.div_ceil(target_blocks.max(1));
    let block_size = per_block.clamp(MIN_BLOCK_BYTES.min(max_block), max_block);
    let count = total.div_ceil(block_size);
    let blocks = (0..count)
        .map(|index| {
            let start = index * block_size;
            PlannedBlock {
                index: index as usize,
                range_start: start,
                range_end: Some((start + block_size).min(total) - 1),
            }
        })
        .collect();
    DownloadPlan {
        block_size_bytes: block_size,
        blocks,
    }
}

/// Starting stream count per network, bounded by the amount of pending work.
pub fn starting_streams(waiting: usize, network_count: usize, requested: Option<usize>) -> usize {
    let per_network = waiting.div_ceil(network_count.max(1));
    let requested = requested.unwrap_or(START_STREAMS_PER_NETWORK);
    requested
        .clamp(1, MAX_STREAMS_PER_NETWORK)
        .min(per_network)
        .max(1)
}

/// Sizes a network's stream count from observed outcomes instead of pinning every download to
/// its configured maximum. It grows after every connection was served without refusal, halves
/// when the server refuses or the disk pushes back, and never exceeds `max` or drops below 1.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdaptiveLimiter {
    limit: usize,
    min: usize,
    max: usize,
    consecutive_clean: u32,
    grow_after: u32,
}

impl AdaptiveLimiter {
    pub fn new(max: usize, initial: usize) -> Self {
        let max = max.max(1);
        let min = 1;
        Self {
            limit: initial.clamp(min, max),
            min,
            max,
            consecutive_clean: 0,
            grow_after: 2,
        }
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    pub fn max(&self) -> usize {
        self.max
    }

    /// `active` connections were all served (`served == active`) with no refusals.
    pub fn observe(&mut self, active: usize, served: usize, refused: usize) {
        if refused > 0 {
            self.consecutive_clean = 0;
            self.limit = (self.limit / 2).max(self.min);
            return;
        }
        if active > 0 && served >= active {
            self.consecutive_clean = self.consecutive_clean.saturating_add(1);
            if self.consecutive_clean >= self.grow_after && self.limit < self.max {
                self.consecutive_clean = 0;
                self.limit = (self.limit * 2).min(self.max);
            }
        } else {
            self.consecutive_clean = 0;
        }
    }

    pub fn backpressure(&mut self) {
        self.consecutive_clean = 0;
        self.limit = self.limit.saturating_sub(1).max(self.min);
    }

    pub fn reset_clean(&mut self) {
        self.consecutive_clean = 0;
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum BlockStatus {
    Pending,
    Downloading,
    Completed,
    Failed,
}

impl BlockStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Downloading => "downloading",
            Self::Completed => "completed",
            Self::Failed => "error",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value {
            "completed" => Self::Completed,
            "downloading" => Self::Downloading,
            "error" | "failed" => Self::Failed,
            _ => Self::Pending,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SegmentState {
    pub index: usize,
    pub range_start: u64,
    pub range_end: Option<u64>,
    pub bytes_downloaded: u64,
    pub status: BlockStatus,
    pub attempts: u32,
    pub interface_id: Option<String>,
    /// Earliest time (Unix ms) at which a retry may be claimed. Not persisted.
    #[serde(default)]
    pub not_before_ms: u64,
}

impl SegmentState {
    pub fn length(&self) -> Option<u64> {
        self.range_end
            .map(|end| end.saturating_sub(self.range_start).saturating_add(1))
    }

    pub fn remaining(&self) -> Option<u64> {
        self.length()
            .map(|length| length.saturating_sub(self.bytes_downloaded))
    }

    pub fn is_complete(&self) -> bool {
        self.status == BlockStatus::Completed
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claim {
    pub index: usize,
    /// Absolute byte offset where this request starts.
    pub range_start: u64,
    /// Inclusive end, or None to read to end of file.
    pub range_end: Option<u64>,
    pub attempt: u32,
}

#[derive(Clone, Debug)]
pub struct SchedulerMetrics {
    pub total_blocks: usize,
    pub completed_blocks: usize,
    pub received_bytes: u64,
    pub total_bytes: Option<u64>,
    pub retries: u64,
    pub active_blocks: usize,
}

/// Shared block table. Claims are handed out one per block, so two workers never write the same
/// range at the same time. Partial progress is kept only as a prefix of a block, which is why a
/// retry resumes after it instead of re-fetching the whole block.
#[derive(Clone, Debug)]
pub struct BlockScheduler {
    segments: Vec<SegmentState>,
    total_bytes: Option<u64>,
    supports_ranges: bool,
    retries: u64,
    received: u64,
}

impl BlockScheduler {
    pub fn new(
        plan: &DownloadPlan,
        total_bytes: Option<u64>,
        supports_ranges: bool,
        restored: Vec<SegmentState>,
    ) -> Self {
        let mut segments = if restored.len() == plan.blocks.len()
            && restored.iter().enumerate().all(|(position, segment)| {
                segment.index == position
                    && plan.blocks.get(position).is_some_and(|planned| {
                        planned.range_start == segment.range_start
                            && planned.range_end == segment.range_end
                    })
            }) {
            restored
        } else {
            plan.blocks
                .iter()
                .map(|block| SegmentState {
                    index: block.index,
                    range_start: block.range_start,
                    range_end: block.range_end,
                    bytes_downloaded: 0,
                    status: BlockStatus::Pending,
                    attempts: 0,
                    interface_id: None,
                    not_before_ms: 0,
                })
                .collect()
        };
        if supports_ranges {
            // A segment paused right after writing its last byte may be persisted as
            // "downloading" with bytes_downloaded == length. Treat it as completed so
            // resume never emits an inverted Range (start > end) and triggers HTTP 416.
            for segment in &mut segments {
                if let Some(length) = segment.length()
                    && segment.bytes_downloaded >= length
                {
                    segment.bytes_downloaded = length;
                    segment.status = BlockStatus::Completed;
                }
            }
        }
        let received = segments
            .iter()
            .map(|segment| segment.bytes_downloaded)
            .sum();
        Self {
            segments,
            total_bytes,
            supports_ranges,
            retries: 0,
            received,
        }
    }

    pub fn total_bytes(&self) -> Option<u64> {
        self.total_bytes
    }

    pub fn supports_ranges(&self) -> bool {
        self.supports_ranges
    }

    pub fn segments(&self) -> &[SegmentState] {
        &self.segments
    }

    pub fn received(&self) -> u64 {
        self.received
    }

    pub fn is_complete(&self) -> bool {
        self.segments.iter().all(SegmentState::is_complete)
    }

    /// The next block needing work. A pending retry with a saved prefix resumes after it.
    pub fn claim_next(&mut self, interface_id: &str) -> Option<Claim> {
        self.claim_next_at(interface_id, 0)
    }

    /// Claims the next pending block that is not waiting for its retry backoff to elapse.
    pub fn claim_next_at(&mut self, interface_id: &str, now_ms: u64) -> Option<Claim> {
        // Fresh blocks go before retries so one flaky block cannot monopolize a connection while
        // untouched work is waiting.
        for fresh_only in [true, false] {
            for segment in &mut self.segments {
                if segment.status != BlockStatus::Pending {
                    continue;
                }
                if segment.not_before_ms > now_ms {
                    continue;
                }
                if fresh_only && segment.attempts > 0 {
                    continue;
                }
                if !self.supports_ranges {
                    // Without ranges the server can only restart from byte zero. Progress is not
                    // trusted until a full body is written.
                    segment.bytes_downloaded = 0;
                } else if let Some(length) = segment.length()
                    && segment.bytes_downloaded >= length
                {
                    // Guard against claiming an already-full ranged block (e.g. a worker
                    // interrupted right after durably writing the final byte).
                    segment.bytes_downloaded = length;
                    segment.status = BlockStatus::Completed;
                    continue;
                }
                segment.status = BlockStatus::Downloading;
                // A fresh block belongs to this claim's network. A retried block with a retained
                // prefix keeps the network that delivered those bytes, so its attribution is not
                // silently moved to whichever network resumed it.
                if segment.bytes_downloaded == 0 || segment.interface_id.is_none() {
                    segment.interface_id = Some(interface_id.to_string());
                }
                segment.not_before_ms = 0;
                segment.attempts = segment.attempts.saturating_add(1);
                let range_start = segment.range_start + segment.bytes_downloaded;
                let claim = Claim {
                    index: segment.index,
                    range_start,
                    range_end: segment.range_end,
                    attempt: segment.attempts,
                };
                if !self.supports_ranges {
                    self.received = self.segments.iter().map(|item| item.bytes_downloaded).sum();
                }
                return Some(claim);
            }
        }
        None
    }

    /// Records bytes that were durably written at the block's next offset.
    pub fn record_progress(&mut self, index: usize, bytes_written: u64) -> u64 {
        let Some(segment) = self.segments.get_mut(index) else {
            return self.received;
        };
        let before = segment.bytes_downloaded;
        let length = segment.length().unwrap_or(u64::MAX);
        let next = before.saturating_add(bytes_written).min(length);
        segment.bytes_downloaded = next;
        segment.status = BlockStatus::Downloading;
        self.received = self.received.saturating_add(next - before);
        self.received
    }

    pub fn complete_block(&mut self, index: usize) -> bool {
        let Some(segment) = self.segments.get_mut(index) else {
            return false;
        };
        if let Some(length) = segment.length()
            && segment.bytes_downloaded != length
        {
            return false;
        }
        segment.status = BlockStatus::Completed;
        true
    }

    /// Puts a block back in the queue after a failed attempt. Returns the attempt count used for
    /// backoff. `reset_progress` is used when the server cannot resume a partial block.
    pub fn release_retry(&mut self, index: usize, reset_progress: bool) -> Option<u32> {
        let segment = self.segments.get_mut(index)?;
        if segment.status == BlockStatus::Completed {
            return None;
        }
        if reset_progress && segment.bytes_downloaded > 0 {
            self.received = self.received.saturating_sub(segment.bytes_downloaded);
            segment.bytes_downloaded = 0;
        }
        segment.status = BlockStatus::Pending;
        // Keep the last network on the pending block: it attributes a retained prefix and lets
        // snapshots show which network is retrying/probing even before any byte arrived.
        segment.not_before_ms = 0;
        self.retries = self.retries.saturating_add(1);
        Some(segment.attempts)
    }

    /// Returns a slow block to the queue without counting a retry. Its durable prefix stays so
    /// the next connection resumes at the frontier.
    pub fn refresh_block(&mut self, index: usize, until_ms: u64) -> bool {
        let Some(segment) = self.segments.get_mut(index) else {
            return false;
        };
        if segment.status == BlockStatus::Completed {
            return false;
        }
        segment.status = BlockStatus::Pending;
        segment.not_before_ms = until_ms;
        // A refresh is an optimization, not a failed attempt: it must not consume the block's
        // retry budget (the engine separately caps refreshes at two per block).
        segment.attempts = segment.attempts.saturating_sub(1);
        true
    }

    /// Returns a block refused by a busy server (429/503 with Retry-After) to the queue without
    /// counting a scheduler retry. The claim already counted the attempt, so a busy window that
    /// lasts past the engine's grace period leaves the normal retry budget exhausted as intended.
    /// The server-requested wait is carried by `until_ms` and enforced network-wide by the engine.
    pub fn requeue_busy(&mut self, index: usize, reset_progress: bool, until_ms: u64) -> bool {
        let Some(segment) = self.segments.get_mut(index) else {
            return false;
        };
        if segment.status == BlockStatus::Completed {
            return false;
        }
        if reset_progress && segment.bytes_downloaded > 0 {
            self.received = self.received.saturating_sub(segment.bytes_downloaded);
            segment.bytes_downloaded = 0;
        }
        segment.status = BlockStatus::Pending;
        segment.not_before_ms = until_ms;
        true
    }

    /// Releases a block and keeps it out of the claim pool until `until_ms`.
    pub fn defer_retry(
        &mut self,
        index: usize,
        reset_progress: bool,
        until_ms: u64,
    ) -> Option<u32> {
        let attempts = self.release_retry(index, reset_progress)?;
        if let Some(segment) = self.segments.get_mut(index) {
            segment.not_before_ms = until_ms;
        }
        Some(attempts)
    }

    /// Hands a failed block and the failed network's other pending blocks to the remaining
    /// networks: clears their attempt counts and backoff so they get a fresh retry budget.
    pub fn failover_blocks(&mut self, index: usize, interface_id: &str) {
        for segment in &mut self.segments {
            let failed_block = segment.index == index;
            let from_failed_network = segment.status == BlockStatus::Pending
                && segment.interface_id.as_deref() == Some(interface_id);
            if segment.status != BlockStatus::Completed && (failed_block || from_failed_network) {
                segment.attempts = 0;
                segment.not_before_ms = 0;
            }
        }
    }

    /// Whether any block is still pending and ready to be claimed right now.
    pub fn has_ready_pending(&self, now_ms: u64) -> bool {
        self.segments.iter().any(|segment| {
            segment.status == BlockStatus::Pending && segment.not_before_ms <= now_ms
        })
    }

    pub fn fail_block(&mut self, index: usize) {
        if let Some(segment) = self.segments.get_mut(index) {
            segment.status = BlockStatus::Failed;
        }
    }

    /// Returns every in-flight block to the pending queue without counting a retry. Used after
    /// aborting workers (pause, version change, cancellation) so no block stays stuck in
    /// `Downloading`.
    pub fn requeue_active(&mut self, reset_progress: bool) {
        for segment in &mut self.segments {
            if segment.status != BlockStatus::Downloading {
                continue;
            }
            if reset_progress && segment.bytes_downloaded > 0 {
                self.received = self.received.saturating_sub(segment.bytes_downloaded);
                segment.bytes_downloaded = 0;
            }
            segment.status = BlockStatus::Pending;
            segment.not_before_ms = 0;
        }
    }

    pub fn fail_all_pending(&mut self, except: Option<usize>) {
        for segment in &mut self.segments {
            if Some(segment.index) != except && !segment.is_complete() {
                segment.status = BlockStatus::Failed;
            }
        }
    }

    /// Switches to one whole-file request after a server ignores or corrupts range requests.
    pub fn reset_for_single(&mut self, total_bytes: Option<u64>) {
        self.total_bytes = total_bytes;
        self.supports_ranges = false;
        self.received = 0;
        self.segments = vec![SegmentState {
            index: 0,
            range_start: 0,
            range_end: None,
            bytes_downloaded: 0,
            status: BlockStatus::Pending,
            attempts: 0,
            interface_id: None,
            not_before_ms: 0,
        }];
    }

    pub fn metrics(&self) -> SchedulerMetrics {
        SchedulerMetrics {
            total_blocks: self.segments.len(),
            completed_blocks: self
                .segments
                .iter()
                .filter(|segment| segment.is_complete())
                .count(),
            received_bytes: self.received,
            total_bytes: self.total_bytes,
            retries: self.retries,
            active_blocks: self
                .segments
                .iter()
                .filter(|segment| segment.status == BlockStatus::Downloading)
                .count(),
        }
    }
}

static JITTER_STATE: AtomicU64 = AtomicU64::new(0x9e37_79b9_7f4a_7c15);

/// Doubling backoff with ±20% jitter so connections failing together do not retry in lockstep.
pub fn retry_delay_ms(attempt: u32, base_ms: u64, max_ms: u64) -> u64 {
    let exponent = attempt.saturating_sub(1).min(16);
    let exact = base_ms.saturating_mul(1u64 << exponent).min(max_ms);
    let seed = JITTER_STATE.fetch_add(0x2545_f491_4f6c_dd1d, Ordering::Relaxed);
    let mut value = seed ^ (seed >> 29);
    value ^= value << 13;
    value ^= value >> 7;
    let factor = 0.8 + 0.4 * ((value % 10_000) as f64 / 10_000.0);
    ((exact as f64 * factor) as u64).min(max_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn slow_readers_observe_the_latest_snapshot_without_a_growing_queue() {
        let initial = ProgressSnapshot {
            operation_id: "1".into(),
            status: "running".into(),
            completed: 0,
            total: 100,
            error: None,
        };
        let (publisher, receiver) = ProgressPublisher::new(initial);
        for completed in 1..=100 {
            publisher.publish(ProgressSnapshot {
                operation_id: "1".into(),
                status: "running".into(),
                completed,
                total: 100,
                error: None,
            });
        }
        assert_eq!(receiver.borrow().completed, 100);
    }

    #[test]
    fn plans_bounded_blocks_and_single_request_fallbacks() {
        let plan = plan_download(Some(64 * MIB), true, 1, None);
        assert_eq!(plan.blocks.len(), 16);
        assert_eq!(plan.block_size_bytes, 4 * MIB);
        assert_eq!(plan.blocks.last().unwrap().range_end, Some(64 * MIB - 1));
        let single = plan_download(Some(64 * MIB), false, 4, None);
        assert_eq!(single.blocks.len(), 1);
        assert_eq!(single.blocks[0].range_end, None);
        let unknown = plan_download(None, true, 4, None);
        assert_eq!(unknown.blocks.len(), 1);
        let small = plan_download(Some(100), true, 4, None);
        assert_eq!(small.blocks.len(), 1);
        assert_eq!(small.blocks[0].range_end, Some(99));
    }

    #[test]
    fn adaptive_limiter_grows_after_clean_windows_and_shrinks_on_refusal_or_disk() {
        let mut limiter = AdaptiveLimiter::new(16, 4);
        assert_eq!(limiter.limit(), 4);
        limiter.observe(4, 4, 0);
        assert_eq!(limiter.limit(), 4);
        limiter.observe(4, 4, 0);
        assert_eq!(limiter.limit(), 8);
        limiter.observe(8, 8, 1);
        assert_eq!(limiter.limit(), 4);
        limiter.observe(4, 4, 0);
        limiter.observe(4, 4, 0);
        assert_eq!(limiter.limit(), 8);
        limiter.backpressure();
        assert_eq!(limiter.limit(), 7);
    }

    #[test]
    fn claims_never_overlap_and_retries_resume_from_written_prefix() {
        let plan = plan_download(Some(30), true, 1, Some(10));
        let mut scheduler = BlockScheduler::new(&plan, Some(30), true, Vec::new());
        let first = scheduler.claim_next("net-a").unwrap();
        assert_eq!(
            (first.index, first.range_start, first.range_end),
            (0, 0, Some(9))
        );
        assert_eq!(scheduler.record_progress(0, 4), 4);
        assert_eq!(scheduler.claim_next("net-a").unwrap().index, 1);
        // Releasing block 0 lets a retry resume at byte 4, not byte 0.
        scheduler.release_retry(0, false);
        let third = scheduler.claim_next("net-b").unwrap();
        assert_eq!(
            (third.index, third.range_start, third.range_end),
            (2, 20, Some(29))
        );
        let retry = scheduler.claim_next("net-b").unwrap();
        assert_eq!((retry.index, retry.range_start), (0, 4));
        assert_eq!(scheduler.record_progress(0, 6), 10);
        assert!(scheduler.complete_block(0));
        assert_eq!(scheduler.metrics().completed_blocks, 1);
        assert_eq!(scheduler.metrics().retries, 1);
    }

    #[test]
    fn slow_refresh_and_busy_requeue_keep_prefix_without_counting_retries() {
        let plan = plan_download(Some(10), true, 1, Some(10));
        let mut scheduler = BlockScheduler::new(&plan, Some(10), true, Vec::new());
        let first = scheduler.claim_next("net-a").unwrap();
        assert_eq!((first.attempt, first.range_start), (1, 0));
        scheduler.record_progress(0, 4);
        assert!(scheduler.refresh_block(0, 100));
        assert_eq!(scheduler.metrics().retries, 0);
        assert_eq!(scheduler.received(), 4);
        assert!(scheduler.claim_next_at("net-a", 99).is_none());
        let second = scheduler.claim_next_at("net-a", 100).unwrap();
        // A refresh does not consume the block's retry budget.
        assert_eq!((second.attempt, second.range_start), (1, 4));
        scheduler.record_progress(0, 2);
        assert!(scheduler.requeue_busy(0, false, 500));
        assert_eq!(scheduler.metrics().retries, 0);
        assert_eq!(scheduler.received(), 6);
        assert!(scheduler.claim_next_at("net-a", 499).is_none());
        let third = scheduler.claim_next_at("net-a", 500).unwrap();
        // Busy refusals keep their claim attempts so a server that stays busy past the grace
        // period exhausts the retry budget instead of looping forever.
        assert_eq!((third.attempt, third.range_start), (2, 6));
        assert_eq!(scheduler.record_progress(0, 4), 10);
        assert!(scheduler.complete_block(0));
        assert!(!scheduler.refresh_block(0, 600));
    }

    #[test]
    fn failover_from_a_failed_network_resets_only_its_blocks() {
        let plan = plan_download(Some(30), true, 1, Some(10));
        let mut scheduler = BlockScheduler::new(&plan, Some(30), true, Vec::new());
        assert_eq!(scheduler.claim_next("net-a").unwrap().index, 0);
        scheduler.defer_retry(0, false, 500);
        assert_eq!(scheduler.claim_next("net-a").unwrap().index, 1);
        assert_eq!(scheduler.claim_next("net-b").unwrap().index, 2);
        scheduler.failover_blocks(1, "net-a");
        // The failed block and the failed network's pending retry get a fresh budget and no
        // backoff; a block actively downloading on another network is untouched.
        assert_eq!(scheduler.segments()[0].attempts, 0);
        assert_eq!(scheduler.segments()[0].not_before_ms, 0);
        assert_eq!(scheduler.segments()[1].attempts, 0);
        assert_eq!(scheduler.segments()[2].status, BlockStatus::Downloading);
        assert_eq!(scheduler.segments()[2].attempts, 1);
        assert_eq!(scheduler.claim_next_at("net-b", 0).unwrap().attempt, 1);
    }

    #[test]
    fn single_mode_resets_blocks_and_retry_delay_is_bounded() {
        let plan = plan_download(Some(20), true, 1, Some(10));
        let mut scheduler = BlockScheduler::new(&plan, Some(20), true, Vec::new());
        scheduler.record_progress(0, 5);
        scheduler.reset_for_single(Some(20));
        assert_eq!(scheduler.segments().len(), 1);
        assert_eq!(scheduler.segments()[0].range_end, None);
        assert_eq!(scheduler.received(), 0);
        for attempt in 1..=10 {
            let delay = retry_delay_ms(attempt, 250, 15_000);
            assert!(delay <= 15_000);
        }
    }

    #[test]
    fn full_pending_segment_is_completed_instead_of_claiming_inverted_range() {
        let plan = plan_download(Some(20), true, 1, Some(10));
        let restored = vec![
            SegmentState {
                index: 0,
                range_start: 0,
                range_end: Some(9),
                bytes_downloaded: 10,
                status: BlockStatus::Pending,
                attempts: 1,
                interface_id: Some("net-a".into()),
                not_before_ms: 0,
            },
            SegmentState {
                index: 1,
                range_start: 10,
                range_end: Some(19),
                bytes_downloaded: 0,
                status: BlockStatus::Pending,
                attempts: 0,
                interface_id: None,
                not_before_ms: 0,
            },
        ];
        let mut scheduler = BlockScheduler::new(&plan, Some(20), true, restored);
        assert_eq!(scheduler.segments()[0].status, BlockStatus::Completed);
        let claim = scheduler.claim_next("net-b").unwrap();
        assert_eq!(claim.index, 1);
        assert_eq!(claim.range_start, 10);
        assert_eq!(claim.range_end, Some(19));

        // Also cover a block that hits 100% progress and is released before complete_block runs.
        scheduler.record_progress(1, 10);
        scheduler.release_retry(1, false);
        assert!(scheduler.claim_next("net-b").is_none());
        assert!(scheduler.is_complete());
    }
}
