#![allow(clippy::too_many_arguments)]

use std::{
    ffi::OsString,
    fs::{File, OpenOptions, TryLockError},
    io::{self, Read, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

pub const METADATA_VERSION: u32 = 1;

/// Derives an operation-owned staging path without replacing the requested destination.
pub fn staging_path(destination: &Path, operation_id: &str) -> Option<PathBuf> {
    if operation_id.is_empty() || !operation_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let file_name = destination.file_name()?.to_string_lossy();
    Some(destination.with_file_name(format!(".{file_name}.plexo-{operation_id}.part")))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StorageErrorCode {
    Locked,
    InvalidMetadata,
    DiskFull,
    PermissionDenied,
    Io,
    DestinationExists,
    InvalidState,
}

impl StorageErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Locked => "ERR_STAGING_LOCKED",
            Self::InvalidMetadata => "ERR_INVALID_METADATA",
            Self::DiskFull => "ERR_DISK_FULL",
            Self::PermissionDenied => "ERR_PERMISSION_DENIED",
            Self::Io => "ERR_STORAGE_IO",
            Self::DestinationExists => "ERR_DESTINATION_EXISTS",
            Self::InvalidState => "ERR_INVALID_STATE",
        }
    }
}

impl std::fmt::Display for StorageErrorCode {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Debug, Error)]
#[error("{code}: {detail}")]
pub struct StorageError {
    pub code: StorageErrorCode,
    pub detail: String,
}

impl StorageError {
    pub fn new(code: StorageErrorCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }
}

fn classify_io(error: &io::Error, context: &str) -> StorageError {
    let code = match error.kind() {
        io::ErrorKind::PermissionDenied => StorageErrorCode::PermissionDenied,
        _ => match error.raw_os_error() {
            // ENOSPC on Unix; ERROR_DISK_FULL / ERROR_HANDLE_DISK_FULL on Windows.
            Some(28) | Some(112) | Some(39) => StorageErrorCode::DiskFull,
            Some(13) | Some(1) | Some(5) => StorageErrorCode::PermissionDenied,
            _ => StorageErrorCode::Io,
        },
    };
    StorageError::new(code, format!("{context}: {error}"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct BlockMeta {
    pub index: usize,
    pub range_start: u64,
    pub range_end: Option<u64>,
    pub bytes_downloaded: u64,
    /// "pending" | "downloading" | "completed"
    pub status: String,
    pub attempts: u32,
    pub interface_id: Option<String>,
}

impl BlockMeta {
    pub fn length(&self) -> Option<u64> {
        self.range_end
            .map(|end| end.saturating_sub(self.range_start).saturating_add(1))
    }

    pub fn is_complete(&self) -> bool {
        self.status == "completed"
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ValidationMeta {
    pub expected_sha256: Option<String>,
    pub sha256: Option<String>,
    pub verified: bool,
}

/// Everything needed to validate a partial file and resume it after a crash. Atomic writes
/// mean a reader sees either the previous or the next complete document.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DownloadMeta {
    pub version: u32,
    pub operation_id: String,
    pub url: String,
    pub requested_url: Option<String>,
    pub destination: Option<String>,
    pub staging_path: String,
    pub total_bytes: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub supports_ranges: bool,
    pub block_size_bytes: u64,
    pub total_blocks: usize,
    pub blocks: Vec<BlockMeta>,
    pub validation: ValidationMeta,
    /// Serialized request configuration (interfaces, proxy, browser context, limits). Kept so a
    /// recovered download can be validated against the configuration that produced it.
    pub config: serde_json::Value,
    pub complete: bool,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

impl DownloadMeta {
    pub fn new(
        operation_id: String,
        url: String,
        staging_path: PathBuf,
        total_bytes: Option<u64>,
        supports_ranges: bool,
        block_size_bytes: u64,
        blocks: Vec<BlockMeta>,
        config: serde_json::Value,
    ) -> Self {
        let now = now_ms();
        Self {
            version: METADATA_VERSION,
            operation_id,
            url,
            requested_url: None,
            destination: None,
            staging_path: staging_path.to_string_lossy().into_owned(),
            total_bytes,
            etag: None,
            last_modified: None,
            supports_ranges,
            block_size_bytes,
            total_blocks: blocks.len(),
            blocks,
            validation: ValidationMeta::default(),
            config,
            complete: false,
            created_at_ms: now,
            updated_at_ms: now,
        }
    }

    /// Checks structural invariants before any of the saved progress is trusted.
    pub fn validate(&self, staging: Option<&Path>) -> Result<(), StorageError> {
        let invalid = |detail: &str| {
            Err(StorageError::new(
                StorageErrorCode::InvalidMetadata,
                detail.to_string(),
            ))
        };
        if self.version != METADATA_VERSION {
            return invalid("unsupported metadata version");
        }
        if self.operation_id.is_empty() || self.operation_id.len() > 128 {
            return invalid("operation id is missing or too long");
        }
        if self.url.is_empty() || self.url.len() > 16_384 {
            return invalid("saved URL is missing or too long");
        }
        if let Some(expected) = staging
            && Path::new(&self.staging_path) != expected
        {
            return invalid("metadata belongs to a different staging file");
        }
        if self.blocks.is_empty() || self.blocks.len() != self.total_blocks {
            return invalid("block table does not match total_blocks");
        }
        if let Some(total) = self.total_bytes
            && total > 0
            && self.block_size_bytes == 0
        {
            return invalid("block size is zero for a non-empty file");
        }
        let mut next_start: Option<u64> = Some(0);
        for (position, block) in self.blocks.iter().enumerate() {
            if block.index != position {
                return invalid("block indexes are not contiguous");
            }
            if let Some(expected_start) = next_start
                && block.range_start != expected_start
            {
                return invalid("blocks are not contiguous from byte zero");
            }
            let Some(end) = block.range_end else {
                // An open-ended block is the normal shape of a non-range (single request)
                // download. It is only meaningful as the sole block; a known total still bounds
                // how many bytes may have been written.
                if self.blocks.len() != 1 {
                    return invalid("open-ended block must be the only block");
                }
                if let Some(total) = self.total_bytes {
                    if total > 0 && !self.supports_ranges {
                        if block.bytes_downloaded > total {
                            return invalid("block progress exceeds the expected file size");
                        }
                        if block.is_complete() && block.bytes_downloaded != total {
                            return invalid(
                                "completed download does not cover the expected file size",
                            );
                        }
                    } else if total == 0 {
                        if block.bytes_downloaded != 0 {
                            return invalid("empty file block has bytes");
                        }
                    } else if self.total_bytes.is_some() {
                        return invalid("open-ended block in a file of known size");
                    }
                }
                if block.status != "completed"
                    && block.status != "pending"
                    && block.status != "downloading"
                {
                    return invalid("unknown block status");
                }
                next_start = None;
                continue;
            };
            if end < block.range_start {
                return invalid("block end precedes its start");
            }
            let length = end - block.range_start + 1;
            if block.bytes_downloaded > length {
                return invalid("block progress exceeds its range");
            }
            if block.is_complete() && block.bytes_downloaded != length {
                return invalid("completed block does not cover its range");
            }
            if block.status != "completed"
                && block.status != "pending"
                && block.status != "downloading"
            {
                return invalid("unknown block status");
            }
            if let Some(total) = self.total_bytes
                && end >= total
            {
                return invalid("block extends past the expected file size");
            }
            next_start = Some(end + 1);
        }
        match self.total_bytes {
            Some(0) => {
                if self.blocks.len() != 1 {
                    return invalid("empty file must have exactly one block");
                }
            }
            Some(total) => {
                let last = self.blocks.last();
                let open_single = self.blocks.len() == 1
                    && last.is_some_and(|block| block.range_end.is_none())
                    && (!self.supports_ranges || total == 0);
                if !open_single && last.and_then(|block| block.range_end) != Some(total - 1) {
                    return invalid("blocks do not cover the expected file size");
                }
            }
            None => {
                if self.blocks.len() != 1 || self.blocks[0].range_end.is_some() {
                    return invalid("unknown-size file must be one open-ended block");
                }
            }
        }
        Ok(())
    }

    pub fn completed_bytes(&self) -> u64 {
        self.blocks.iter().map(|block| block.bytes_downloaded).sum()
    }
}

/// Default metadata path beside the staging file. Callers that own a private manifest directory
/// can pass an explicit path instead so hidden files are not placed beside the download.
pub fn default_metadata_path(staging: &Path) -> PathBuf {
    let mut name = staging.as_os_str().to_os_string();
    name.push(".meta.json");
    PathBuf::from(name)
}

pub fn lock_path_for(metadata_path: &Path) -> PathBuf {
    let mut name = metadata_path.as_os_str().to_os_string();
    name.push(".lock");
    PathBuf::from(name)
}

pub fn load_metadata(path: &Path) -> Result<Option<DownloadMeta>, StorageError> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(classify_io(&error, "could not read download metadata")),
    };
    let meta: DownloadMeta = serde_json::from_slice(&bytes).map_err(|error| {
        StorageError::new(
            StorageErrorCode::InvalidMetadata,
            format!("download metadata is not valid JSON: {error}"),
        )
    })?;
    Ok(Some(meta))
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Writes metadata through a synced temporary file and an atomic rename. A crash leaves either
/// the previous metadata or the new metadata, never a truncated document.
pub fn save_metadata_atomic(path: &Path, meta: &DownloadMeta) -> Result<(), StorageError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|error| classify_io(&error, "could not create metadata directory"))?;
    }
    let bytes = serde_json::to_vec_pretty(meta).map_err(|error| {
        StorageError::new(
            StorageErrorCode::InvalidMetadata,
            format!("could not serialize metadata: {error}"),
        )
    })?;
    let mut temporary = path.as_os_str().to_os_string();
    temporary.push(format!(
        ".tmp.{}.{}",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let temporary = PathBuf::from(temporary);
    let write_result = (|| -> io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temporary);
        return Err(classify_io(&error, "could not persist download metadata"));
    }
    Ok(())
}

pub fn remove_metadata(path: &Path) -> Result<(), StorageError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(classify_io(&error, "could not remove download metadata")),
    }
}

/// Exclusive OS-level lock on a download's staging file. The lock is released automatically if
/// the process exits, so a crash never leaves a permanently wedged download.
pub struct StagingLock {
    _file: File,
    path: PathBuf,
}

impl StagingLock {
    pub fn acquire(metadata_path: &Path) -> Result<Self, StorageError> {
        let path = lock_path_for(metadata_path);
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|error| classify_io(&error, "could not create lock directory"))?;
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|error| classify_io(&error, "could not open staging lock"))?;
        match file.try_lock() {
            Ok(()) => Ok(Self { _file: file, path }),
            Err(TryLockError::WouldBlock) => Err(StorageError::new(
                StorageErrorCode::Locked,
                format!("another writer holds {}", path.display()),
            )),
            Err(TryLockError::Error(error)) => {
                Err(classify_io(&error, "could not acquire staging lock"))
            }
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// A positional writer for one segment. Each writer owns its own descriptor and offset, so
/// independent segments write concurrently without sharing a seek position.
pub struct StagingWriter {
    file: tokio::fs::File,
    position: u64,
}

impl StagingWriter {
    pub async fn write_chunk(&mut self, data: &[u8]) -> Result<(), StorageError> {
        use tokio::io::AsyncWriteExt;
        self.file
            .write_all(data)
            .await
            .map_err(|error| classify_io(&error, "could not write staging data"))?;
        self.position += data.len() as u64;
        Ok(())
    }

    pub async fn flush(&mut self) -> Result<(), StorageError> {
        use tokio::io::AsyncWriteExt;
        self.file
            .flush()
            .await
            .map_err(|error| classify_io(&error, "could not flush staging data"))
    }

    pub fn position(&self) -> u64 {
        self.position
    }
}

/// Owns the staging file and exposes bounded positional I/O.
#[derive(Clone, Debug)]
pub struct StagingFile {
    path: PathBuf,
}

impl StagingFile {
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Creates or resumes the staging file. A known total preallocates the file so disk space is
    /// reserved up front and segments can be written at arbitrary offsets.
    pub async fn open(
        path: &Path,
        total_bytes: Option<u64>,
        truncate: bool,
    ) -> Result<Self, StorageError> {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|error| classify_io(&error, "could not create staging directory"))?;
        }
        let file = tokio::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(truncate)
            .open(path)
            .await
            .map_err(|error| classify_io(&error, "could not open staging file"))?;
        if let Some(total) = total_bytes {
            file.set_len(total)
                .await
                .map_err(|error| classify_io(&error, "could not size staging file"))?;
        }
        Ok(Self {
            path: path.to_path_buf(),
        })
    }

    pub async fn writer_at(&self, offset: u64) -> Result<StagingWriter, StorageError> {
        use tokio::io::AsyncSeekExt;
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .open(&self.path)
            .await
            .map_err(|error| classify_io(&error, "could not open staging writer"))?;
        file.seek(SeekFrom::Start(offset))
            .await
            .map_err(|error| classify_io(&error, "could not seek staging writer"))?;
        Ok(StagingWriter {
            file,
            position: offset,
        })
    }

    pub async fn truncate(&self, length: u64) -> Result<(), StorageError> {
        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .open(&self.path)
            .await
            .map_err(|error| classify_io(&error, "could not open staging file for truncation"))?;
        file.set_len(length)
            .await
            .map_err(|error| classify_io(&error, "could not truncate staging file"))
    }

    pub async fn read_at(&self, offset: u64, length: usize) -> Result<Vec<u8>, StorageError> {
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        let mut file = tokio::fs::File::open(&self.path)
            .await
            .map_err(|error| classify_io(&error, "could not open staging file for reading"))?;
        file.seek(SeekFrom::Start(offset))
            .await
            .map_err(|error| classify_io(&error, "could not seek staging file"))?;
        let mut buffer = vec![0u8; length];
        let mut filled = 0;
        while filled < length {
            let read = file
                .read(&mut buffer[filled..])
                .await
                .map_err(|error| classify_io(&error, "could not read staging file"))?;
            if read == 0 {
                break;
            }
            filled += read;
        }
        buffer.truncate(filled);
        Ok(buffer)
    }

    pub async fn sync_all(&self) -> Result<(), StorageError> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || -> io::Result<()> {
            let file = OpenOptions::new().write(true).open(path)?;
            file.sync_all()
        })
        .await
        .map_err(|error| StorageError::new(StorageErrorCode::Io, error.to_string()))?
        .map_err(|error| classify_io(&error, "could not sync staging file"))
    }

    pub async fn file_len(&self) -> Result<u64, StorageError> {
        tokio::fs::metadata(&self.path)
            .await
            .map(|metadata| metadata.len())
            .map_err(|error| classify_io(&error, "could not stat staging file"))
    }

    /// Computes the SHA-256 of the whole staging file in bounded blocks. Used only when the
    /// caller asked for hash validation, so ordinary downloads do not pay for a second read.
    pub async fn sha256(&self) -> Result<String, StorageError> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || -> Result<String, StorageError> {
            let mut file = File::open(&path)
                .map_err(|error| classify_io(&error, "could not open file for hashing"))?;
            let mut hasher = Sha256::new();
            let mut buffer = vec![0u8; 1024 * 1024];
            loop {
                let read = file
                    .read(&mut buffer)
                    .map_err(|error| classify_io(&error, "could not read file for hashing"))?;
                if read == 0 {
                    break;
                }
                hasher.update(&buffer[..read]);
            }
            Ok(hex::encode(hasher.finalize()))
        })
        .await
        .map_err(|error| StorageError::new(StorageErrorCode::Io, error.to_string()))?
    }

    pub async fn remove(&self) -> Result<(), StorageError> {
        match tokio::fs::remove_file(&self.path).await {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(classify_io(&error, "could not remove staging file")),
        }
    }
}

/// Finds a free destination name beside `destination`, preserving the original name when free.
pub fn unique_destination(destination: &Path) -> PathBuf {
    if !destination.exists() {
        return destination.to_path_buf();
    }
    let parent = destination.parent().unwrap_or_else(|| Path::new(""));
    let file_name = destination
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "download".into());
    let (stem, extension) = match file_name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem.to_string(), format!(".{extension}")),
        _ => (file_name, String::new()),
    };
    for suffix in 1u64.. {
        let candidate = parent.join(format!("{stem} ({suffix}){extension}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!()
}

/// Publishes a fully synced staging file under a non-conflicting name without copying it.
/// Uses a hard link first so an existing destination can never be overwritten.
pub async fn publish_unique(staging: &Path, destination: &Path) -> Result<PathBuf, StorageError> {
    let source = staging.to_path_buf();
    let destination = destination.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<PathBuf, StorageError> {
        if let Some(parent) = destination.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent)
                .map_err(|error| classify_io(&error, "could not create destination directory"))?;
        }
        let source_file = OpenOptions::new()
            .write(true)
            .open(&source)
            .map_err(|error| classify_io(&error, "could not open staging file for finalization"))?;
        source_file.sync_all().map_err(|error| {
            classify_io(&error, "could not sync staging file before finalization")
        })?;
        drop(source_file);
        for _ in 0..10_000 {
            let candidate = unique_destination(&destination);
            match std::fs::hard_link(&source, &candidate) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&source);
                    return Ok(candidate);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(_) => {
                    // Filesystems without hard links (some removable media): copy into an
                    // exclusively created destination. Unlike rename-over-placeholder this also
                    // works on Windows, where rename refuses to replace an existing file.
                    match copy_to_new_destination(&source, &candidate) {
                        Ok(()) => return Ok(candidate),
                        Err(copy_error) if copy_error.kind() == io::ErrorKind::AlreadyExists => {
                            continue;
                        }
                        Err(copy_error) => {
                            return Err(classify_io(&copy_error, "could not publish staging file"));
                        }
                    }
                }
            }
        }
        Err(StorageError::new(
            StorageErrorCode::DestinationExists,
            "could not find a free destination name",
        ))
    })
    .await
    .map_err(|error| StorageError::new(StorageErrorCode::Io, error.to_string()))?
}

/// Fallback for filesystems without hard links: copies into a new, exclusively reserved file,
/// syncs it, then removes staging. A partial copy is deleted before returning the error.
fn copy_to_new_destination(source: &Path, destination: &Path) -> io::Result<()> {
    let mut input = File::open(source)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    let copied = (|| -> io::Result<()> {
        io::copy(&mut input, &mut output)?;
        output.sync_all()
    })();
    drop(output);
    if let Err(error) = copied {
        let _ = std::fs::remove_file(destination);
        return Err(error);
    }
    let _ = std::fs::remove_file(source);
    Ok(())
}

/// Removes staging and metadata after a fatal change of remote content.
pub fn discard_partial(staging: &Path, metadata_path: &Path) -> Result<(), StorageError> {
    let _ = std::fs::remove_file(staging);
    let _ = std::fs::remove_file(metadata_path);
    Ok(())
}

#[allow(dead_code)]
fn _assert_os_string_send(_: OsString) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "plexo-storage-test-{name}-{}-{}",
            std::process::id(),
            TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&directory).unwrap();
        directory
    }

    #[test]
    fn staging_is_adjacent_and_scoped_to_its_operation() {
        let destination = Path::new("Downloads/archive.bin");
        assert_eq!(
            staging_path(destination, "42").unwrap(),
            PathBuf::from("Downloads/.archive.bin.plexo-42.part")
        );
        assert!(staging_path(destination, "../other").is_none());
    }

    #[test]
    fn metadata_validates_and_round_trips_atomically() {
        let directory = temp_dir("meta");
        let staging = directory.join("file.part");
        let metadata_path = directory.join("meta.json");
        let blocks = vec![
            BlockMeta {
                index: 0,
                range_start: 0,
                range_end: Some(9),
                bytes_downloaded: 10,
                status: "completed".into(),
                attempts: 1,
                interface_id: None,
            },
            BlockMeta {
                index: 1,
                range_start: 10,
                range_end: Some(19),
                bytes_downloaded: 4,
                status: "pending".into(),
                attempts: 1,
                interface_id: None,
            },
        ];
        let meta = DownloadMeta::new(
            "7".into(),
            "https://example.test/file".into(),
            staging.clone(),
            Some(20),
            true,
            10,
            blocks,
            serde_json::json!({"maxConnections": 4}),
        );
        meta.validate(Some(&staging)).unwrap();
        save_metadata_atomic(&metadata_path, &meta).unwrap();
        let loaded = load_metadata(&metadata_path).unwrap().unwrap();
        assert_eq!(loaded, meta);
        assert_eq!(loaded.completed_bytes(), 14);

        let mut tampered = loaded.clone();
        tampered.blocks[1].range_end = Some(9);
        assert!(matches!(
            tampered.validate(Some(&staging)),
            Err(StorageError {
                code: StorageErrorCode::InvalidMetadata,
                ..
            })
        ));

        let garbage = directory.join("garbage.json");
        std::fs::write(&garbage, b"{not json").unwrap();
        assert!(matches!(
            load_metadata(&garbage),
            Err(StorageError {
                code: StorageErrorCode::InvalidMetadata,
                ..
            })
        ));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn concurrent_writers_land_at_their_own_offsets() {
        let directory = temp_dir("writers");
        let staging = StagingFile::open(&directory.join("file.part"), Some(12), true)
            .await
            .unwrap();
        let mut first = staging.writer_at(0).await.unwrap();
        let mut second = staging.writer_at(6).await.unwrap();
        let (a, b) = tokio::join!(
            async {
                first.write_chunk(b"abcdef").await.unwrap();
                first.flush().await.unwrap();
            },
            async {
                second.write_chunk(b"ghijkl").await.unwrap();
                second.flush().await.unwrap();
            }
        );
        let _ = (a, b);
        assert_eq!(staging.read_at(0, 12).await.unwrap(), b"abcdefghijkl");
        staging.sync_all().await.unwrap();
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn lock_prevents_a_conflicting_writer_and_releases_on_drop() {
        let directory = temp_dir("lock");
        let metadata = directory.join("meta.json");
        let first = StagingLock::acquire(&metadata).unwrap();
        assert!(matches!(
            StagingLock::acquire(&metadata),
            Err(StorageError {
                code: StorageErrorCode::Locked,
                ..
            })
        ));
        drop(first);
        let second = StagingLock::acquire(&metadata).unwrap();
        drop(second);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn copy_fallback_never_overwrites_and_removes_the_source_on_success() {
        let directory = temp_dir("copy-publish");
        let source = directory.join("staging.part");
        let destination = directory.join("final.bin");
        std::fs::write(&source, b"fresh bytes").unwrap();
        std::fs::write(&destination, b"existing").unwrap();
        assert_eq!(
            copy_to_new_destination(&source, &destination)
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read(&destination).unwrap(), b"existing");
        assert_eq!(std::fs::read(&source).unwrap(), b"fresh bytes");

        let free = directory.join("free.bin");
        copy_to_new_destination(&source, &free).unwrap();
        assert_eq!(std::fs::read(&free).unwrap(), b"fresh bytes");
        assert!(!source.exists());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn publish_never_overwrites_an_existing_destination() {
        let directory = temp_dir("publish");
        let staging_path = directory.join("file.part");
        let staging = StagingFile::open(&staging_path, Some(5), true)
            .await
            .unwrap();
        let mut writer = staging.writer_at(0).await.unwrap();
        writer.write_chunk(b"hello").await.unwrap();
        writer.flush().await.unwrap();
        let destination = directory.join("file.bin");
        std::fs::write(&destination, b"existing").unwrap();
        let published = publish_unique(&staging_path, &destination).await.unwrap();
        assert_eq!(published, directory.join("file (1).bin"));
        assert_eq!(std::fs::read(&destination).unwrap(), b"existing");
        assert_eq!(std::fs::read(&published).unwrap(), b"hello");
        assert!(!staging_path.exists());
        let hash = {
            let staging = StagingFile::open(&published, None, false).await.unwrap();
            staging.sha256().await.unwrap()
        };
        assert_eq!(
            hash,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        std::fs::remove_dir_all(directory).unwrap();
    }
}
