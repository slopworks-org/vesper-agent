use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{DefaultBodyLimit, Multipart, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use tokio::sync::{RwLock, Semaphore};

use crate::audio::{DecodeError, SAMPLE_RATE, decode_audio_ffmpeg};
use crate::models::{AsrEngine, EngineError};

const MAX_LANGUAGE_FIELD_BYTES: usize = 64;
const MAX_MULTIPART_FIELDS: usize = 16;

#[derive(Clone)]
pub enum ModelState {
    Loading,
    Ready(Arc<dyn AsrEngine>),
    Error(String),
}

#[derive(Clone)]
pub struct ServerConfig {
    pub model_repo: String,
    pub beam_size: usize,
    pub cpu_threads: usize,
    pub max_audio_bytes: usize,
    pub max_audio_duration_sec: u64,
    pub decode_timeout: Duration,
}

#[derive(Clone)]
pub struct AppState {
    pub model: Arc<RwLock<ModelState>>,
    pub semaphore: Arc<Semaphore>,
    pub config: Arc<ServerConfig>,
}

impl AppState {
    pub fn new(model: ModelState, max_concurrency: usize, config: ServerConfig) -> Self {
        Self {
            model: Arc::new(RwLock::new(model)),
            semaphore: Arc::new(Semaphore::new(max_concurrency.max(1))),
            config: Arc::new(config),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthOkResponse {
    pub status: &'static str,
    pub packs: Vec<String>,
    pub languages: Vec<String>,
    pub model_repo: String,
    pub beam: usize,
    pub threads: usize,
}

#[derive(Debug, Serialize)]
pub struct HealthNotReadyResponse {
    pub status: &'static str,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeResponse {
    pub text: String,
    pub language: Option<String>,
    pub language_confidence: f64,
    pub duration_sec: f64,
    pub latency_ms: u64,
    pub pack: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ErrorResponse {
    pub error: String,
}

pub fn build_router(state: AppState) -> Router {
    let body_limit = state.config.max_audio_bytes.saturating_add(1024 * 1024);
    Router::new()
        .route("/health", get(health_handler))
        .route(
            "/transcribe",
            post(transcribe_handler).layer(DefaultBodyLimit::max(body_limit)),
        )
        .with_state(state)
}

async fn health_handler(State(state): State<AppState>) -> Response {
    let guard = state.model.read().await;
    match &*guard {
        ModelState::Loading => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(HealthNotReadyResponse {
                status: "loading",
                error: None,
            }),
        )
            .into_response(),
        ModelState::Error(err) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(HealthNotReadyResponse {
                status: "error",
                error: Some(err.clone()),
            }),
        )
            .into_response(),
        ModelState::Ready(engine) => (
            StatusCode::OK,
            Json(HealthOkResponse {
                status: "ok",
                packs: engine.packs().to_vec(),
                languages: engine.languages().to_vec(),
                model_repo: state.config.model_repo.clone(),
                beam: state.config.beam_size,
                threads: state.config.cpu_threads,
            }),
        )
            .into_response(),
    }
}

async fn transcribe_handler(
    State(state): State<AppState>,
    mut multipart: Multipart,
) -> Response {
    let started = Instant::now();

    let engine = {
        let guard = state.model.read().await;
        match &*guard {
            ModelState::Ready(engine) => Arc::clone(engine),
            ModelState::Loading => {
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "model is still loading",
                );
            }
            ModelState::Error(err) => {
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    format!("model failed to load: {err}"),
                );
            }
        }
    };

    let (file_bytes, language) =
        match parse_transcribe_multipart(&mut multipart, state.config.max_audio_bytes).await {
            Ok(parsed) => parsed,
            Err((status, msg)) => return error_response(status, msg),
        };

    if let Some(ref lang) = language
        && !engine.has_language(lang)
    {
        return error_response(
            StatusCode::BAD_REQUEST,
            format!("unknown language: {lang}"),
        );
    }

    let _permit = match state.semaphore.acquire().await {
        Ok(permit) => permit,
        Err(_) => {
            return error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "transcription service shutting down",
            );
        }
    };

    let samples = match decode_audio_ffmpeg(
        file_bytes,
        state.config.max_audio_duration_sec,
        state.config.decode_timeout,
    )
    .await
    {
        Ok(samples) => samples,
        Err(DecodeError::DurationExceeded { max_duration_sec }) => {
            return error_response(
                StatusCode::UNPROCESSABLE_ENTITY,
                format!("audio duration exceeds limit of {max_duration_sec}s"),
            );
        }
        Err(DecodeError::Timeout(timeout)) => {
            return error_response(
                StatusCode::GATEWAY_TIMEOUT,
                format!("audio decode timed out after {}s", timeout.as_secs()),
            );
        }
        Err(DecodeError::InvalidAudio(msg)) => {
            return error_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, msg);
        }
        Err(DecodeError::Internal(msg)) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, msg);
        }
    };

    if samples.is_empty() {
        return (
            StatusCode::OK,
            Json(TranscribeResponse {
                text: String::new(),
                language: None,
                language_confidence: 0.0,
                duration_sec: 0.0,
                latency_ms: started.elapsed().as_millis() as u64,
                pack: None,
            }),
        )
            .into_response();
    }

    let duration_sec = round3(samples.len() as f64 / SAMPLE_RATE as f64);

    let result = tokio::task::spawn_blocking(move || {
        engine.transcribe(&samples, language.as_deref())
    })
    .await;

    let latency_ms = started.elapsed().as_millis() as u64;

    match result {
        Ok(Ok(res)) => (
            StatusCode::OK,
            Json(TranscribeResponse {
                text: res.text,
                language: res.language,
                language_confidence: res.language_confidence,
                duration_sec,
                latency_ms,
                pack: res.pack,
            }),
        )
            .into_response(),
        Ok(Err(EngineError::UnknownLanguage(msg))) => {
            error_response(StatusCode::BAD_REQUEST, msg)
        }
        Ok(Err(EngineError::Inference(msg))) => {
            error_response(StatusCode::INTERNAL_SERVER_ERROR, msg)
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("transcription task failed: {e}"),
        ),
    }
}

async fn parse_transcribe_multipart(
    multipart: &mut Multipart,
    max_audio_bytes: usize,
) -> Result<(Vec<u8>, Option<String>), (StatusCode, String)> {
    let mut file_bytes: Option<Vec<u8>> = None;
    let mut language: Option<String> = None;
    let mut field_count = 0usize;

    loop {
        let field = multipart
            .next_field()
            .await
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("malformed multipart: {e}")))?;
        let Some(mut field) = field else {
            break;
        };

        field_count += 1;
        if field_count > MAX_MULTIPART_FIELDS {
            return Err((
                StatusCode::BAD_REQUEST,
                "too many multipart fields".to_string(),
            ));
        }

        let name = field.name().unwrap_or_default().to_string();
        match name.as_str() {
            "file" => {
                if file_bytes.is_some() {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        "duplicate file field".to_string(),
                    ));
                }
                let mut buf = Vec::new();
                while let Some(chunk) = field
                    .chunk()
                    .await
                    .map_err(|e| (StatusCode::BAD_REQUEST, format!("failed reading file field: {e}")))?
                {
                    if buf.len().saturating_add(chunk.len()) > max_audio_bytes {
                        return Err((
                            StatusCode::PAYLOAD_TOO_LARGE,
                            format!("audio file exceeds limit of {max_audio_bytes} bytes"),
                        ));
                    }
                    buf.extend_from_slice(&chunk);
                }
                file_bytes = Some(buf);
            }
            "language" => {
                let mut buf = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        format!("failed reading language field: {e}"),
                    )
                })? {
                    if buf.len().saturating_add(chunk.len()) > MAX_LANGUAGE_FIELD_BYTES {
                        return Err((
                            StatusCode::BAD_REQUEST,
                            "language field too long".to_string(),
                        ));
                    }
                    buf.extend_from_slice(&chunk);
                }
                let text = String::from_utf8(buf).map_err(|_| {
                    (
                        StatusCode::BAD_REQUEST,
                        "language field must be valid UTF-8".to_string(),
                    )
                })?;
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    language = Some(trimmed.to_string());
                }
            }
            _ => {
                // Drain unknown fields defensively up to a small cap.
                let mut seen = 0usize;
                while let Some(chunk) = field.chunk().await.map_err(|e| {
                    (StatusCode::BAD_REQUEST, format!("malformed multipart field: {e}"))
                })? {
                    seen = seen.saturating_add(chunk.len());
                    if seen > 1024 {
                        return Err((
                            StatusCode::BAD_REQUEST,
                            format!("unexpected field {name:?} exceeds allowed size"),
                        ));
                    }
                }
            }
        }
    }

    let Some(bytes) = file_bytes else {
        return Err((
            StatusCode::BAD_REQUEST,
            "missing required multipart field 'file'".to_string(),
        ));
    };

    Ok((bytes, language))
}

fn error_response(status: StatusCode, error: impl Into<String>) -> Response {
    (status, Json(ErrorResponse { error: error.into() })).into_response()
}

fn round3(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::TranscriptionResult;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use serde_json::Value;
    use tokio::process::Command;
    use tower::ServiceExt;

    struct MockEngine {
        packs: Vec<String>,
        languages: Vec<String>,
    }

    impl AsrEngine for MockEngine {
        fn packs(&self) -> &[String] {
            &self.packs
        }

        fn languages(&self) -> &[String] {
            &self.languages
        }

        fn transcribe(
            &self,
            samples: &[f32],
            explicit_language: Option<&str>,
        ) -> Result<TranscriptionResult, EngineError> {
            let lang = explicit_language.unwrap_or("ru");
            if !self.has_language(lang) {
                return Err(EngineError::UnknownLanguage(format!(
                    "unsupported language: {lang}"
                )));
            }
            if samples.iter().all(|s| s.abs() < 1e-6) {
                return Ok(TranscriptionResult {
                    text: String::new(),
                    language: None,
                    language_confidence: 0.0,
                    pack: None,
                });
            }
            Ok(TranscriptionResult {
                text: "Привет мир".to_string(),
                language: Some(lang.to_lowercase()),
                language_confidence: if explicit_language.is_some() { 1.0 } else { 0.9912 },
                pack: Some("en-ru-uk".to_string()),
            })
        }
    }

    fn test_config() -> ServerConfig {
        ServerConfig {
            model_repo: "TelegramMessenger/TinyASR".to_string(),
            beam_size: 4,
            cpu_threads: 2,
            max_audio_bytes: 256 * 1024,
            max_audio_duration_sec: 2,
            decode_timeout: Duration::from_secs(10),
        }
    }

    fn ready_state() -> AppState {
        let engine = Arc::new(MockEngine {
            packs: vec!["en-ru-uk".to_string()],
            languages: vec!["en".to_string(), "ru".to_string(), "uk".to_string()],
        });
        AppState::new(ModelState::Ready(engine), 2, test_config())
    }

    async fn read_json(resp: Response) -> Value {
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn multipart_request(boundary: &str, parts: &[(&str, Option<&str>, &[u8])]) -> Request<Body> {
        let mut body = Vec::new();
        for (name, filename, content) in parts {
            body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
            match filename {
                Some(fname) => body.extend_from_slice(
                    format!(
                        "Content-Disposition: form-data; name=\"{name}\"; filename=\"{fname}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
                    )
                    .as_bytes(),
                ),
                None => body.extend_from_slice(
                    format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
                ),
            }
            body.extend_from_slice(content);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

        Request::builder()
            .method("POST")
            .uri("/transcribe")
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(Body::from(body))
            .unwrap()
    }

    async fn synth_wav(filter: &str, duration: &str) -> Vec<u8> {
        let out = Command::new("ffmpeg")
            .args([
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                filter,
                "-t",
                duration,
                "-f",
                "wav",
                "pipe:1",
            ])
            .output()
            .await
            .expect("ffmpeg required");
        assert!(out.status.success());
        out.stdout
    }

    #[tokio::test]
    async fn health_loading() {
        let app = build_router(AppState::new(ModelState::Loading, 2, test_config()));
        let resp = app
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            read_json(resp).await,
            serde_json::json!({"status": "loading", "error": null})
        );
    }

    #[tokio::test]
    async fn health_error() {
        let app = build_router(AppState::new(
            ModelState::Error("boom".to_string()),
            2,
            test_config(),
        ));
        let resp = app
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            read_json(resp).await,
            serde_json::json!({"status": "error", "error": "boom"})
        );
    }

    #[tokio::test]
    async fn health_ok() {
        let app = build_router(ready_state());
        let resp = app
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            read_json(resp).await,
            serde_json::json!({
                "status": "ok",
                "packs": ["en-ru-uk"],
                "languages": ["en", "ru", "uk"],
                "modelRepo": "TelegramMessenger/TinyASR",
                "beam": 4,
                "threads": 2
            })
        );
    }

    #[tokio::test]
    async fn transcribe_returns_503_when_not_ready() {
        let app = build_router(AppState::new(ModelState::Loading, 2, test_config()));
        let req = multipart_request("b1", &[("file", Some("a.wav"), b"data")]);
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn transcribe_returns_400_on_missing_file() {
        let app = build_router(ready_state());
        let req = multipart_request("b1", &[("language", None, b"ru")]);
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn transcribe_returns_400_on_malformed_multipart() {
        let app = build_router(ready_state());
        let req = Request::builder()
            .method("POST")
            .uri("/transcribe")
            .header("content-type", "multipart/form-data; boundary=abc")
            .body(Body::from("garbage"))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn transcribe_returns_400_on_unknown_language() {
        let app = build_router(ready_state());
        let req = multipart_request(
            "b1",
            &[("file", Some("a.wav"), b"data"), ("language", None, b"xx")],
        );
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn transcribe_returns_413_when_file_too_large() {
        let mut cfg = test_config();
        cfg.max_audio_bytes = 16;
        let engine = Arc::new(MockEngine {
            packs: vec!["en-ru-uk".to_string()],
            languages: vec!["ru".to_string()],
        });
        let app = build_router(AppState::new(ModelState::Ready(engine), 2, cfg));
        let req = multipart_request("b1", &[("file", Some("a.wav"), &[0u8; 17])]);
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn transcribe_returns_415_on_invalid_audio() {
        let app = build_router(ready_state());
        let req = multipart_request("b1", &[("file", Some("bad.wav"), b"not audio")]);
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }

    #[tokio::test]
    async fn transcribe_returns_504_on_decode_timeout() {
        let wav = synth_wav("anullsrc=r=16000:cl=mono", "5.0").await;
        let mut cfg = test_config();
        cfg.max_audio_bytes = 512 * 1024;
        cfg.max_audio_duration_sec = 10;
        cfg.decode_timeout = Duration::from_nanos(1);
        let engine = Arc::new(MockEngine {
            packs: vec!["en-ru-uk".to_string()],
            languages: vec!["ru".to_string()],
        });
        let app = build_router(AppState::new(ModelState::Ready(engine), 2, cfg));
        let req = multipart_request("b1", &[("file", Some("slow.wav"), &wav)]);
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::GATEWAY_TIMEOUT);
    }

    #[tokio::test]
    async fn transcribe_returns_422_on_duration_exceeded() {
        let wav = synth_wav("anullsrc=r=16000:cl=mono", "3.0").await;
        let app = build_router(ready_state());
        let req = multipart_request("b1", &[("file", Some("long.wav"), &wav)]);
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn transcribe_success_with_explicit_language() {
        let wav = synth_wav("sine=frequency=440:duration=0.5", "0.5").await;
        let app = build_router(ready_state());
        let req = multipart_request(
            "b1",
            &[("file", Some("ok.wav"), &wav), ("language", None, b"RU")],
        );
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let json = read_json(resp).await;
        assert_eq!(json["text"], "Привет мир");
        assert_eq!(json["language"], "ru");
        assert_eq!(json["languageConfidence"], 1.0);
        assert_eq!(json["pack"], "en-ru-uk");
        assert!(json["durationSec"].as_f64().unwrap() > 0.4);
        assert!(json["latencyMs"].is_u64());
    }

    #[tokio::test]
    async fn transcribe_silence_returns_empty_result() {
        let wav = synth_wav("anullsrc=r=16000:cl=mono", "0.5").await;
        let app = build_router(ready_state());
        let req = multipart_request("b1", &[("file", Some("silence.wav"), &wav)]);
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let json = read_json(resp).await;
        assert_eq!(json["text"], "");
        assert!(json["language"].is_null());
        assert_eq!(json["languageConfidence"], 0.0);
        assert!(json["pack"].is_null());
    }
}
