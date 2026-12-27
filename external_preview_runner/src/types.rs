use super::*;

pub(super) const POLL_INTERVAL: Duration = Duration::from_millis(25);
pub(super) const CANCEL_TOMBSTONE_TTL: Duration = Duration::from_secs(60);
pub(super) const MAX_CANCEL_TOMBSTONES: usize = 256;
pub(super) const JOB_PREFIX: &str = "external-preview-job-";
pub(super) const JOB_MARKER: &str = ".wasabipad-external-preview-job";
pub(super) const MAX_CAPTURED_STREAM_BYTES: usize = 64 * 1024;
pub(super) const STDOUT_CAPTURE_FILE: &str = ".wasabipad-stdout.log";
pub(super) const STDERR_CAPTURE_FILE: &str = ".wasabipad-stderr.log";
pub const MEMORY_OUTPUT_PREFIX: &str = "wasabi-mem://";
pub const MAX_MEMORY_OUTPUT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_MEMORY_CACHE_TOTAL_BYTES: usize = 128 * 1024 * 1024;
#[cfg(windows)]
pub(super) const CREATE_NO_WINDOW: u32 = 0x08000000;
pub(super) static NEXT_JOB_ID: AtomicU64 = AtomicU64::new(0);

pub fn is_memory_output_path(path: &str) -> bool {
    path.starts_with(MEMORY_OUTPUT_PREFIX)
}

pub fn memory_output_path(request_id: &str, format: ExternalPreviewFormat) -> String {
    format!(
        "{MEMORY_OUTPUT_PREFIX}{request_id}/index.{}",
        format.extension()
    )
}

#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    Hash,
    Default,
    serde::Serialize,
    serde::Deserialize,
    ts_rs::TS,
)]
#[serde(rename_all = "lowercase")]
#[ts(rename_all = "lowercase")]
#[ts(export)]
pub enum ExternalPreviewOutputMode {
    #[default]
    File,
    Memory,
}

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize, ts_rs::TS,
)]
#[serde(rename_all = "lowercase")]
#[ts(rename_all = "lowercase")]
#[ts(export)]
pub enum ExternalPreviewFormat {
    Html,
    Svg,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExternalPreviewConfigKey {
    pub executable: String,
    pub args: Vec<String>,
    pub output_format: ExternalPreviewFormat,
    pub output_mode: ExternalPreviewOutputMode,
}

impl ExternalPreviewConfigKey {
    pub fn normalized(
        executable: &str,
        args: &[String],
        output_format: ExternalPreviewFormat,
        output_mode: ExternalPreviewOutputMode,
    ) -> Self {
        Self {
            executable: executable.trim().to_owned(),
            args: args.to_vec(),
            output_format,
            output_mode,
        }
    }
}

pub fn hash_input_file(path: &Path) -> Result<[u8; 32], String> {
    let mut file = File::open(path)
        .map_err(|error| format!("Could not read external preview input for hashing: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| {
            format!("Could not read external preview input for hashing: {error}")
        })?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Ok(out)
}

impl ExternalPreviewFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Svg => "svg",
        }
    }

    #[allow(dead_code)]
    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Html => "text/html; charset=utf-8",
            Self::Svg => "image/svg+xml",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "lowercase")]
#[ts(rename_all = "lowercase")]
#[ts(export)]
pub enum ExternalPreviewSourceKind {
    Saved,
    Sibling,
    Temporary,
}

#[allow(dead_code)]
#[derive(Debug, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export)]
pub struct ExternalPreviewResolveRequest {
    pub adapter_id: String,
    pub input_path: String,
    pub executable: String,
    pub args: Vec<String>,
    pub output_format: ExternalPreviewFormat,
    #[serde(default)]
    pub output_mode: ExternalPreviewOutputMode,
}

#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export)]
pub struct ExternalPreviewResolved {
    pub kind: ExternalPreviewSourceKind,
    pub output_path: String,
}

#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[ts(export)]
pub enum ExternalPreviewSaveOutcome {
    Saved { output_path: String },
    OverwriteRequired { directory_path: String },
}

#[allow(dead_code)]
#[derive(Debug, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
#[ts(export)]
pub struct ExternalPreviewRequest {
    pub adapter_id: String,
    pub input_path: String,
    pub executable: String,
    pub args: Vec<String>,
    pub output_format: ExternalPreviewFormat,
    #[serde(default)]
    pub output_mode: ExternalPreviewOutputMode,
    pub request_id: String,
    pub work_root: Option<String>,
}

#[derive(Debug)]
pub struct ExternalPreviewResult {
    pub output_path: PathBuf,
}

pub(super) struct CapturedStream {
    pub(super) bytes: Vec<u8>,
    pub(super) truncated: bool,
    pub(super) error: Option<String>,
}

pub(super) fn capture_stream(path: &Path) -> Option<CapturedStream> {
    let mut stream = match File::open(path) {
        Ok(stream) => stream,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
        Err(error) => {
            return Some(CapturedStream {
                bytes: Vec::new(),
                truncated: false,
                error: Some(error.to_string()),
            })
        }
    };
    let length = match stream.metadata() {
        Ok(metadata) => metadata.len(),
        Err(error) => {
            return Some(CapturedStream {
                bytes: Vec::new(),
                truncated: false,
                error: Some(error.to_string()),
            })
        }
    };
    let mut captured = CapturedStream {
        bytes: Vec::new(),
        truncated: length > MAX_CAPTURED_STREAM_BYTES as u64,
        error: None,
    };
    if let Err(error) = stream.seek(SeekFrom::Start(
        length.saturating_sub(MAX_CAPTURED_STREAM_BYTES as u64),
    )) {
        captured.error = Some(error.to_string());
        return Some(captured);
    }
    if let Err(error) = stream
        .take(MAX_CAPTURED_STREAM_BYTES as u64)
        .read_to_end(&mut captured.bytes)
    {
        captured.error = Some(error.to_string());
    }
    Some(captured)
}

#[derive(Clone, Debug)]
pub struct CapturedFailure {
    pub message: String,
    pub stdout: Option<String>,
    pub stderr: Option<String>,
}

impl CapturedFailure {
    pub(super) fn from_streams(
        message: String,
        stdout: Option<CapturedStream>,
        stderr: Option<CapturedStream>,
    ) -> Self {
        Self {
            message,
            stdout: format_captured_stream(stdout),
            stderr: format_captured_stream(stderr),
        }
    }

    pub(super) fn message_only(message: String) -> Self {
        Self {
            message,
            stdout: None,
            stderr: None,
        }
    }

    pub fn into_error_string(self) -> String {
        let mut error = self.message;
        if let Some(stdout) = self.stdout {
            error.push_str("\n\n[stdout]\n");
            error.push_str(&stdout);
        }
        if let Some(stderr) = self.stderr {
            error.push_str("\n\n[stderr]\n");
            error.push_str(&stderr);
        }
        error
    }
}

pub(super) fn format_captured_stream(stream: Option<CapturedStream>) -> Option<String> {
    let stream = stream?;
    if stream.bytes.is_empty() && !stream.truncated && stream.error.is_none() {
        return None;
    }
    let mut text = String::new();
    if stream.truncated {
        text.push_str("... earlier output omitted ...\n");
    }
    text.push_str(&String::from_utf8_lossy(&stream.bytes));
    if stream.bytes.last().is_some_and(|byte| *byte != b'\n') {
        text.push('\n');
    }
    if let Some(read_error) = stream.error {
        text.push_str(&format!("[Could not read output: {read_error}]\n"));
    }
    Some(text)
}
