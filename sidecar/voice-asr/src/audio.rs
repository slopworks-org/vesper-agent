use std::io::Write;
use std::process::Stdio;
use std::time::Duration;

use tempfile::NamedTempFile;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

pub const SAMPLE_RATE: usize = 16_000;
const BYTES_PER_SAMPLE: usize = 4;
const MAX_STDERR_BYTES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    /// Audio duration exceeded `ASR_MAX_AUDIO_DURATION_SEC` (HTTP 422).
    DurationExceeded { max_duration_sec: u64 },
    /// Decoding exceeded the configured timeout (HTTP 504).
    Timeout(Duration),
    /// Audio could not be decoded by ffmpeg (HTTP 415).
    InvalidAudio(String),
    /// Internal I/O or process spawn failure (HTTP 500).
    Internal(String),
}

/// Decodes raw uploaded audio bytes into mono 16 kHz `f32` PCM samples using `ffmpeg`.
///
/// The bytes are written to a temporary file on a blocking worker thread (and dropped
/// immediately afterwards) so containers that require seeking (such as non-faststart
/// `m4a` and `webm`) decode reliably without blocking async workers or retaining the
/// upload buffer during decode/inference.
pub async fn decode_audio_ffmpeg(
    audio_bytes: Vec<u8>,
    max_duration_sec: u64,
    timeout: Duration,
) -> Result<Vec<f32>, DecodeError> {
    let tmp = tokio::task::spawn_blocking(move || -> Result<NamedTempFile, DecodeError> {
        let mut tmp = NamedTempFile::new()
            .map_err(|e| DecodeError::Internal(format!("failed to create temp file: {e}")))?;
        tmp.write_all(&audio_bytes)
            .map_err(|e| DecodeError::Internal(format!("failed to write temp audio file: {e}")))?;
        tmp.flush()
            .map_err(|e| DecodeError::Internal(format!("failed to flush temp audio file: {e}")))?;
        drop(audio_bytes);
        Ok(tmp)
    })
    .await
    .map_err(|e| DecodeError::Internal(format!("temp file write task failed: {e}")))??;

    let result = decode_file_ffmpeg(tmp.path(), max_duration_sec, timeout).await;
    drop(tmp);
    result
}

async fn decode_file_ffmpeg(
    input_path: &std::path::Path,
    max_duration_sec: u64,
    timeout: Duration,
) -> Result<Vec<f32>, DecodeError> {
    let max_samples = max_duration_sec
        .checked_mul(SAMPLE_RATE as u64)
        .ok_or_else(|| DecodeError::Internal("max duration overflows usize".to_string()))?;
    let max_pcm_bytes = max_samples
        .checked_mul(BYTES_PER_SAMPLE as u64)
        .and_then(|v| usize::try_from(v).ok())
        .ok_or_else(|| DecodeError::Internal("max PCM byte limit overflows usize".to_string()))?;
    // Read up to one extra sample so we can detect overflow past max_duration_sec.
    let read_limit = max_pcm_bytes.saturating_add(BYTES_PER_SAMPLE);

    let mut child = Command::new("ffmpeg")
        .arg("-nostdin")
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(input_path)
        .arg("-map")
        .arg("0:a:0")
        .arg("-vn")
        .arg("-sn")
        .arg("-dn")
        .arg("-f")
        .arg("f32le")
        .arg("-ac")
        .arg("1")
        .arg("-ar")
        .arg("16000")
        .arg("pipe:1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| DecodeError::Internal(format!("failed to spawn ffmpeg: {e}")))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| DecodeError::Internal("ffmpeg stdout pipe unavailable".to_string()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| DecodeError::Internal("ffmpeg stderr pipe unavailable".to_string()))?;

    let work = async {
        let mut stdout_reader = stdout.take(read_limit as u64);
        let mut stderr_reader = stderr;
        let mut pcm_bytes = Vec::new();
        let mut err_bytes = Vec::new();
        let mut stdout_buf = [0u8; 8192];
        let mut stderr_buf = [0u8; 4096];
        let mut stdout_done = false;
        let mut stderr_done = false;

        while !stdout_done || !stderr_done {
            tokio::select! {
                res = stdout_reader.read(&mut stdout_buf), if !stdout_done => {
                    let n = res.map_err(|e| DecodeError::Internal(format!("failed reading ffmpeg stdout: {e}")))?;
                    if n == 0 {
                        stdout_done = true;
                    } else {
                        pcm_bytes.extend_from_slice(&stdout_buf[..n]);
                        if pcm_bytes.len() > max_pcm_bytes {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            return Err(DecodeError::DurationExceeded { max_duration_sec });
                        }
                    }
                }
                res = stderr_reader.read(&mut stderr_buf), if !stderr_done => {
                    match res {
                        Ok(0) | Err(_) => stderr_done = true,
                        Ok(n) => {
                            let remaining = MAX_STDERR_BYTES.saturating_sub(err_bytes.len());
                            if remaining > 0 {
                                let take = n.min(remaining);
                                err_bytes.extend_from_slice(&stderr_buf[..take]);
                            }
                        }
                    }
                }
            }
        }

        let status = child
            .wait()
            .await
            .map_err(|e| DecodeError::Internal(format!("failed waiting for ffmpeg: {e}")))?;

        if !status.success() {
            let detail = String::from_utf8_lossy(&err_bytes).trim().to_string();
            let msg = if detail.is_empty() {
                format!("ffmpeg exited with status {status}")
            } else {
                format!("audio decode failed: {detail}")
            };
            return Err(DecodeError::InvalidAudio(msg));
        }

        Ok(pcm_bytes_to_f32(&pcm_bytes))
    };

    match tokio::time::timeout(timeout, work).await {
        Ok(res) => res,
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(DecodeError::Timeout(timeout))
        }
    }
}

pub fn pcm_bytes_to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(BYTES_PER_SAMPLE)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run_ffmpeg_synth(args: &[&str]) -> Vec<u8> {
        let out = Command::new("ffmpeg")
            .arg("-nostdin")
            .arg("-hide_banner")
            .arg("-loglevel")
            .arg("error")
            .args(args)
            .output()
            .await
            .expect("ffmpeg must be installed for audio tests");
        assert!(
            out.status.success(),
            "ffmpeg synth failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    }

    #[tokio::test]
    async fn decodes_valid_wav() {
        let wav = run_ffmpeg_synth(&[
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=0.5",
            "-f",
            "wav",
            "pipe:1",
        ])
        .await;
        let samples = decode_audio_ffmpeg(wav, 10, Duration::from_secs(10))
            .await
            .expect("valid wav should decode");
        assert!((samples.len() as isize - 8_000).abs() <= 32);
    }

    #[tokio::test]
    async fn decodes_silence_to_near_zero_samples() {
        let wav = run_ffmpeg_synth(&[
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=16000:cl=mono",
            "-t",
            "0.25",
            "-f",
            "wav",
            "pipe:1",
        ])
        .await;
        let samples = decode_audio_ffmpeg(wav, 10, Duration::from_secs(10))
            .await
            .expect("silence wav should decode");
        assert!(!samples.is_empty());
        assert!(samples.iter().all(|s| s.abs() < 1e-6));
    }

    #[tokio::test]
    async fn rejects_corrupt_audio_with_invalid_audio() {
        let err = decode_audio_ffmpeg(b"not an audio file".to_vec(), 10, Duration::from_secs(10))
            .await
            .unwrap_err();
        assert!(matches!(err, DecodeError::InvalidAudio(_)), "got {err:?}");
    }

    #[tokio::test]
    async fn rejects_audio_exceeding_max_duration() {
        let wav = run_ffmpeg_synth(&[
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=16000:cl=mono",
            "-t",
            "2.2",
            "-f",
            "wav",
            "pipe:1",
        ])
        .await;
        let err = decode_audio_ffmpeg(wav, 1, Duration::from_secs(10))
            .await
            .unwrap_err();
        assert_eq!(err, DecodeError::DurationExceeded { max_duration_sec: 1 });
    }
}
