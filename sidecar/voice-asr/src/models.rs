use std::collections::HashSet;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use flate2::read::MultiGzDecoder;
use tempfile::NamedTempFile;
use tinyasr::{Models, Transcription, Word, lid};
use tracing::info;

use crate::config::Config;

pub const VAD_FILENAME: &str = "silero_vad.onnx";
pub const LID_FILENAME: &str = "tinylid.bin";
pub const PARA_FILENAME: &str = "tinypar.tpar";

#[derive(Debug, Clone, PartialEq)]
pub struct TranscriptionResult {
    pub text: String,
    pub language: Option<String>,
    pub language_confidence: f64,
    pub pack: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineError {
    UnknownLanguage(String),
    Inference(String),
}

pub trait AsrEngine: Send + Sync {
    fn packs(&self) -> &[String];
    fn languages(&self) -> &[String];
    fn has_language(&self, lang: &str) -> bool {
        lookup_language_index(self.languages(), lang).is_some()
    }
    fn transcribe(
        &self,
        samples: &[f32],
        explicit_language: Option<&str>,
    ) -> Result<TranscriptionResult, EngineError>;
}

struct LoadedPack {
    name: String,
    model: Models,
}

pub struct TinyAsrEngine {
    pack_names: Vec<String>,
    languages: Vec<String>,
    lang_pack_indices: Vec<usize>,
    packs: Vec<LoadedPack>,
    lid: lid::Model,
    beam_size: usize,
}

impl TinyAsrEngine {
    pub fn load(config: &Config) -> Result<Self, String> {
        let vad_path = resolve_or_download_file(config, VAD_FILENAME)?;
        let lid_path = resolve_or_download_file(config, LID_FILENAME)?;
        let para_path = resolve_or_download_file(config, PARA_FILENAME)?;

        let vad_bytes =
            fs::read(&vad_path).map_err(|e| format!("failed to read {}: {e}", vad_path.display()))?;

        let mut lid_model = lid::Model::from_file(&lid_path)
            .map_err(|e| format!("failed to load tinylid from {}: {e}", lid_path.display()))?;
        lid_model
            .set_vad(&vad_bytes)
            .map_err(|e| format!("failed to bind VAD to tinylid: {e}"))?;
        lid_model.set_threads(config.cpu_threads);

        let mut packs = Vec::with_capacity(config.model_packs.len());
        let mut languages = Vec::new();
        let mut lang_pack_indices = Vec::new();
        let mut seen = HashSet::new();

        for (pack_index, pack_name) in config.model_packs.iter().enumerate() {
            let tzf_filename = format!("{pack_name}.tzf");
            let tzf_path = resolve_or_download_file(config, &tzf_filename)?;

            info!(pack = %pack_name, path = %tzf_path.display(), "loading TinyASR pack");
            let mut model = Models::load_file(&tzf_path, &vad_path).map_err(|e| {
                format!("failed to load TinyASR pack {pack_name} from {}: {e}", tzf_path.display())
            })?;
            model.set_para_file(Some(para_path.as_path())).map_err(|e| {
                format!("failed to bind tinypar to pack {pack_name}: {e}")
            })?;
            model.set_threads(config.cpu_threads);

            for code in model.langs() {
                let norm = normalize_lang(code);
                if seen.insert(norm) {
                    languages.push(code.to_string());
                    lang_pack_indices.push(pack_index);
                }
            }

            packs.push(LoadedPack {
                name: pack_name.clone(),
                model,
            });
        }

        if languages.is_empty() {
            return Err("loaded TinyASR packs expose zero languages".to_string());
        }

        Ok(Self {
            pack_names: config.model_packs.clone(),
            languages,
            lang_pack_indices,
            packs,
            lid: lid_model,
            beam_size: config.beam_size,
        })
    }

    fn resolve_language(
        &self,
        samples: &[f32],
        explicit_language: Option<&str>,
    ) -> Result<Option<(String, f64, usize)>, EngineError> {
        if let Some(req_lang) = explicit_language {
            let idx = lookup_language_index(&self.languages, req_lang).ok_or_else(|| {
                EngineError::UnknownLanguage(format!("unsupported language: {req_lang}"))
            })?;
            return Ok(Some((
                self.languages[idx].clone(),
                1.0,
                self.lang_pack_indices[idx],
            )));
        }

        if self.languages.len() == 1 {
            return Ok(Some((
                self.languages[0].clone(),
                1.0,
                self.lang_pack_indices[0],
            )));
        }

        let candidates: Vec<&str> = self.languages.iter().map(String::as_str).collect();
        let Some((detected, confidence)) = self.lid.detect(samples, &candidates) else {
            return Ok(None);
        };

        let idx = lookup_language_index(&self.languages, &detected).ok_or_else(|| {
            EngineError::Inference(format!("tinylid returned unmapped language: {detected}"))
        })?;
        Ok(Some((
            self.languages[idx].clone(),
            f64::from(confidence),
            self.lang_pack_indices[idx],
        )))
    }
}

fn normalize_lang(code: &str) -> String {
    code.trim().to_ascii_lowercase().replace('_', "-")
}

/// Resolves a requested language code against loaded pack codes.
///
/// Normalization is ASCII case-insensitive with `_` folded to `-`. Resolution order:
/// 1. Exact normalized match (e.g. `"uz_cyrl"` -> `"uz-Cyrl"`).
/// 2. Candidate base-subtag match (e.g. `"uz"` -> `"uz-Latn"` / `"uz-Cyrl"`, first wins).
/// 3. Requested base-subtag match (e.g. `"ku-Sorani"` -> `"ku"`).
pub fn lookup_language_index(codes: &[String], requested: &str) -> Option<usize> {
    let req_norm = normalize_lang(requested);
    if req_norm.is_empty() {
        return None;
    }

    if let Some(idx) = codes.iter().position(|c| normalize_lang(c) == req_norm) {
        return Some(idx);
    }

    if let Some(idx) = codes
        .iter()
        .position(|c| normalize_lang(c).split('-').next() == Some(req_norm.as_str()))
    {
        return Some(idx);
    }

    let req_base = req_norm.split('-').next()?;
    codes.iter().position(|c| normalize_lang(c) == req_base)
}

impl AsrEngine for TinyAsrEngine {
    fn packs(&self) -> &[String] {
        &self.pack_names
    }

    fn languages(&self) -> &[String] {
        &self.languages
    }

    fn transcribe(
        &self,
        samples: &[f32],
        explicit_language: Option<&str>,
    ) -> Result<TranscriptionResult, EngineError> {
        if samples.is_empty() {
            return Ok(TranscriptionResult {
                text: String::new(),
                language: None,
                language_confidence: 0.0,
                pack: None,
            });
        }

        let Some((lang, confidence, pack_index)) = self.resolve_language(samples, explicit_language)?
        else {
            return Ok(TranscriptionResult {
                text: String::new(),
                language: None,
                language_confidence: 0.0,
                pack: None,
            });
        };

        let pack = &self.packs[pack_index];
        let mut transcription = Transcription::new(&pack.model, &lang, self.beam_size)
            .map_err(|e| EngineError::Inference(format!("failed to create transcription: {e}")))?;
        transcription.push(samples);
        transcription.finish();

        let mut words = Vec::new();
        for piece in transcription {
            words.extend(piece);
        }

        Ok(TranscriptionResult {
            text: join_words(&words),
            language: Some(lang),
            language_confidence: round4(confidence),
            pack: Some(pack.name.clone()),
        })
    }
}

/// Joins recognized words into plain text, honoring `word.join` and newline boundaries.
pub fn join_words(words: &[Word]) -> String {
    let mut out = String::new();
    for word in words {
        if !out.is_empty() && !word.join && !out.ends_with('\n') {
            out.push(' ');
        }
        out.push_str(&word.text);
    }
    out.trim().to_string()
}

pub fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

pub fn resolve_existing_file(
    model_dir: Option<&Path>,
    preload_dir: &Path,
    cache_dir: &Path,
    filename: &str,
) -> Option<PathBuf> {
    if let Some(dir) = model_dir {
        let candidate = dir.join(filename);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let preload = preload_dir.join(filename);
    if preload.is_file() {
        return Some(preload);
    }
    let cached = cache_dir.join(filename);
    if cached.is_file() {
        return Some(cached);
    }
    None
}

fn resolve_or_download_file(config: &Config, filename: &str) -> Result<PathBuf, String> {
    if let Some(path) = resolve_existing_file(
        config.model_dir.as_deref(),
        &config.preload_model_dir,
        &config.cache_dir,
        filename,
    ) {
        info!(file = %filename, path = %path.display(), "using local model file");
        return Ok(path);
    }

    let url = format!(
        "https://huggingface.co/{}/resolve/main/models/{filename}.gz",
        config.model_repo
    );
    download_and_gunzip(&url, &config.cache_dir, filename)
}

fn download_and_gunzip(url: &str, cache_dir: &Path, filename: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(cache_dir).map_err(|e| {
        format!(
            "failed to create cache dir {}: {e}",
            cache_dir.display()
        )
    })?;

    info!(file = %filename, url = %url, "downloading model file");
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;

    let response = client
        .get(url)
        .send()
        .map_err(|e| format!("failed to download {url}: {e}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "failed to download {url}: HTTP {}",
            response.status()
        ));
    }

    let mut tmp = NamedTempFile::new_in(cache_dir).map_err(|e| {
        format!(
            "failed to create temp file in {}: {e}",
            cache_dir.display()
        )
    })?;
    let mut decoder = MultiGzDecoder::new(response);
    let written = io::copy(&mut decoder, tmp.as_file_mut())
        .map_err(|e| format!("failed to decompress {url}: {e}"))?;
    if written == 0 {
        return Err(format!("decompressed output for {url} is empty"));
    }
    tmp.as_file_mut()
        .flush()
        .map_err(|e| format!("failed to flush temp file for {filename}: {e}"))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| format!("failed to sync temp file for {filename}: {e}"))?;

    let dest = cache_dir.join(filename);
    tmp.persist(&dest).map_err(|e| {
        format!(
            "failed to move temp file into {}: {}",
            dest.display(),
            e.error
        )
    })?;
    info!(file = %filename, path = %dest.display(), "model file ready");
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(text: &str, join: bool) -> Word {
        Word {
            text: text.to_string(),
            start: 0.0,
            end: 0.1,
            join,
        }
    }

    #[test]
    fn join_words_inserts_spaces_except_join_and_newline() {
        let words = vec![
            w("Hello", false),
            w("world.", false),
            w("\n", true),
            w("Next", false),
            w("line", false),
        ];
        assert_eq!(join_words(&words), "Hello world.\nNext line");
    }

    #[test]
    fn join_words_handles_joined_scripts_and_trims() {
        let words = vec![
            w("你", false),
            w("好", true),
            w("世界", true),
            w(" ", false),
        ];
        assert_eq!(join_words(&words), "你好世界");
        assert_eq!(join_words(&[]), "");
    }

    #[test]
    fn join_words_does_not_add_space_after_trailing_newline() {
        let words = vec![w("First line\n", false), w("Second line", false)];
        assert_eq!(join_words(&words), "First line\nSecond line");
    }

    #[test]
    fn lookup_language_index_normalizes_and_falls_back() {
        let codes = vec![
            "en".to_string(),
            "uz-Latn".to_string(),
            "uz-Cyrl".to_string(),
            "ku".to_string(),
        ];
        // Exact normalized match (case + underscore folding)
        assert_eq!(lookup_language_index(&codes, "EN"), Some(0));
        assert_eq!(lookup_language_index(&codes, " uz_cyrl "), Some(2));
        // Requested base subtag matches first variant
        assert_eq!(lookup_language_index(&codes, "uz"), Some(1));
        // Requested variant falls back to base subtag in pack
        assert_eq!(lookup_language_index(&codes, "ku-Sorani"), Some(3));
        assert_eq!(lookup_language_index(&codes, "en_US"), Some(0));
        // Unknown / blank / mismatched sibling
        assert_eq!(lookup_language_index(&codes, "de"), None);
        assert_eq!(lookup_language_index(&codes, " "), None);
        assert_eq!(lookup_language_index(&["uz-Cyrl".to_string()], "uz-Latn"), None);
    }

    #[test]
    fn resolve_existing_file_respects_priority() {
        let model_dir = tempfile::tempdir().unwrap();
        let preload_dir = tempfile::tempdir().unwrap();
        let cache_dir = tempfile::tempdir().unwrap();

        let filename = "en-ru-uk.tzf";
        fs::write(cache_dir.path().join(filename), b"cache").unwrap();
        assert_eq!(
            resolve_existing_file(
                Some(model_dir.path()),
                preload_dir.path(),
                cache_dir.path(),
                filename
            ),
            Some(cache_dir.path().join(filename))
        );

        fs::write(preload_dir.path().join(filename), b"preload").unwrap();
        assert_eq!(
            resolve_existing_file(
                Some(model_dir.path()),
                preload_dir.path(),
                cache_dir.path(),
                filename
            ),
            Some(preload_dir.path().join(filename))
        );

        fs::write(model_dir.path().join(filename), b"explicit").unwrap();
        assert_eq!(
            resolve_existing_file(
                Some(model_dir.path()),
                preload_dir.path(),
                cache_dir.path(),
                filename
            ),
            Some(model_dir.path().join(filename))
        );
    }
}
