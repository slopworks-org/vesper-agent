use std::env;
use std::path::PathBuf;

pub const DEFAULT_HOST: &str = "0.0.0.0";
pub const DEFAULT_PORT: u16 = 8790;
pub const DEFAULT_MODEL_REPO: &str = "TelegramMessenger/TinyASR";
pub const DEFAULT_MODEL_PACKS: &str = "en-ru-uk";
pub const DEFAULT_PRELOAD_MODEL_DIR: &str = "/opt/voice-asr-models";
pub const DEFAULT_CACHE_DIR: &str = "/cache/tinyasr";
pub const DEFAULT_CPU_THREADS: usize = 2;
pub const DEFAULT_BEAM_SIZE: usize = 4;
pub const DEFAULT_MAX_AUDIO_BYTES: usize = 20_971_520; // 20 MiB
pub const DEFAULT_MAX_AUDIO_DURATION_SEC: u64 = 360;
pub const DEFAULT_MAX_CONCURRENCY: usize = 2;
pub const DEFAULT_DECODE_TIMEOUT_SEC: u64 = 30;

#[derive(Debug, Clone)]
pub struct Config {
    pub host: String,
    pub port: u16,
    pub model_repo: String,
    pub model_packs: Vec<String>,
    pub model_dir: Option<PathBuf>,
    pub preload_model_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub cpu_threads: usize,
    pub beam_size: usize,
    pub max_audio_bytes: usize,
    pub max_audio_duration_sec: u64,
    pub max_concurrency: usize,
    pub decode_timeout_sec: u64,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let host = env_non_empty("ASR_HOST").unwrap_or_else(|| DEFAULT_HOST.to_string());
        let port = parse_env("ASR_PORT", DEFAULT_PORT)?;
        let model_repo =
            env_non_empty("ASR_MODEL_REPO").unwrap_or_else(|| DEFAULT_MODEL_REPO.to_string());
        validate_repo_name(&model_repo)?;

        let packs_raw =
            env_non_empty("ASR_MODEL_PACKS").unwrap_or_else(|| DEFAULT_MODEL_PACKS.to_string());
        let model_packs = parse_packs(&packs_raw)?;

        let model_dir = env_non_empty("ASR_MODEL_DIR").map(PathBuf::from);
        let preload_model_dir = PathBuf::from(
            env_non_empty("PRELOAD_MODEL_DIR")
                .unwrap_or_else(|| DEFAULT_PRELOAD_MODEL_DIR.to_string()),
        );
        let cache_dir = PathBuf::from(
            env_non_empty("ASR_CACHE_DIR").unwrap_or_else(|| DEFAULT_CACHE_DIR.to_string()),
        );

        let cpu_threads = parse_env("ASR_CPU_THREADS", DEFAULT_CPU_THREADS)?;
        if cpu_threads == 0 {
            return Err("ASR_CPU_THREADS must be >= 1".to_string());
        }
        let beam_size = parse_env("ASR_BEAM_SIZE", DEFAULT_BEAM_SIZE)?;
        if beam_size == 0 {
            return Err("ASR_BEAM_SIZE must be >= 1".to_string());
        }
        let max_audio_bytes = parse_env("ASR_MAX_AUDIO_BYTES", DEFAULT_MAX_AUDIO_BYTES)?;
        if max_audio_bytes == 0 {
            return Err("ASR_MAX_AUDIO_BYTES must be >= 1".to_string());
        }
        let max_audio_duration_sec =
            parse_env("ASR_MAX_AUDIO_DURATION_SEC", DEFAULT_MAX_AUDIO_DURATION_SEC)?;
        if max_audio_duration_sec == 0 {
            return Err("ASR_MAX_AUDIO_DURATION_SEC must be >= 1".to_string());
        }
        let max_concurrency = parse_env("ASR_MAX_CONCURRENCY", DEFAULT_MAX_CONCURRENCY)?;
        if max_concurrency == 0 {
            return Err("ASR_MAX_CONCURRENCY must be >= 1".to_string());
        }

        Ok(Self {
            host,
            port,
            model_repo,
            model_packs,
            model_dir,
            preload_model_dir,
            cache_dir,
            cpu_threads,
            beam_size,
            max_audio_bytes,
            max_audio_duration_sec,
            max_concurrency,
            decode_timeout_sec: DEFAULT_DECODE_TIMEOUT_SEC,
        })
    }
}

pub fn env_non_empty(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn parse_env<T>(key: &str, default: T) -> Result<T, String>
where
    T: std::str::FromStr,
    T::Err: std::fmt::Display,
{
    match env_non_empty(key) {
        Some(raw) => raw
            .parse::<T>()
            .map_err(|e| format!("invalid {key}={raw:?}: {e}")),
        None => Ok(default),
    }
}

/// Validates a model pack name against `^[a-z0-9-]+$`.
pub fn validate_pack_name(pack: &str) -> Result<(), String> {
    if pack.is_empty()
        || !pack
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(format!(
            "invalid model pack name {pack:?}: must match ^[a-z0-9-]+$"
        ));
    }
    Ok(())
}

/// Parses a comma-separated list of model packs, validating each and deduplicating while
/// preserving order.
pub fn parse_packs(raw: &str) -> Result<Vec<String>, String> {
    let mut packs = Vec::new();
    for part in raw.split(',') {
        let pack = part.trim();
        if pack.is_empty() {
            continue;
        }
        validate_pack_name(pack)?;
        if !packs.iter().any(|p: &String| p == pack) {
            packs.push(pack.to_string());
        }
    }
    if packs.is_empty() {
        return Err("ASR_MODEL_PACKS must contain at least one pack".to_string());
    }
    Ok(packs)
}

/// Validates a Hugging Face repository ID against `^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$`.
pub fn validate_repo_name(repo: &str) -> Result<(), String> {
    let Some((owner, name)) = repo.split_once('/') else {
        return Err(format!(
            "invalid ASR_MODEL_REPO {repo:?}: must match ^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$"
        ));
    };
    if name.contains('/') || !is_repo_segment(owner) || !is_repo_segment(name) {
        return Err(format!(
            "invalid ASR_MODEL_REPO {repo:?}: must match ^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$"
        ));
    }
    if matches!(owner, "." | "..") || matches!(name, "." | "..") {
        return Err(format!(
            "invalid ASR_MODEL_REPO {repo:?}: path traversal segments are not allowed"
        ));
    }
    Ok(())
}

fn is_repo_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_pack_names() {
        assert!(validate_pack_name("en").is_ok());
        assert!(validate_pack_name("en-ru-uk").is_ok());
        assert!(validate_pack_name("zh-v2-0").is_ok());
    }

    #[test]
    fn invalid_pack_names() {
        for bad in ["", "EN", "en_ru", "../etc", "en/ru", "en ru", "en.tzf"] {
            assert!(validate_pack_name(bad).is_err(), "expected error for {bad:?}");
        }
    }

    #[test]
    fn parse_packs_trims_and_dedups() {
        assert_eq!(
            parse_packs(" en-ru-uk , de-fr,en-ru-uk, ").unwrap(),
            vec!["en-ru-uk", "de-fr"]
        );
        assert!(parse_packs(" , , ").is_err());
        assert!(parse_packs("en-ru-uk,BAD").is_err());
    }

    #[test]
    fn valid_repo_names() {
        assert!(validate_repo_name("TelegramMessenger/TinyASR").is_ok());
        assert!(validate_repo_name("org_1.2/model-3.4").is_ok());
    }

    #[test]
    fn invalid_repo_names() {
        for bad in [
            "",
            "TinyASR",
            "a/b/c",
            "a/",
            "/b",
            "../b",
            "a/..",
            "a/b c",
            "a/b?x=1",
            "https://hf.co/a/b",
        ] {
            assert!(validate_repo_name(bad).is_err(), "expected error for {bad:?}");
        }
    }
}
