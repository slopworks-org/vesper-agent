use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpListener;
use tracing::{error, info};
use tracing_subscriber::EnvFilter;

use voice_asr::config::{Config, DEFAULT_PORT, env_non_empty};
use voice_asr::models::{AsrEngine, TinyAsrEngine};
use voice_asr::server::{AppState, ModelState, ServerConfig, build_router};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--healthcheck") {
        return run_healthcheck();
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let config = match Config::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            error!(error = %err, "invalid configuration");
            return ExitCode::FAILURE;
        }
    };

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            error!(error = %err, "failed to create tokio runtime");
            return ExitCode::FAILURE;
        }
    };

    if let Err(err) = runtime.block_on(run_server(config)) {
        error!(error = %err, "server exited with error");
        runtime.shutdown_timeout(Duration::from_secs(5));
        return ExitCode::FAILURE;
    }

    runtime.shutdown_timeout(Duration::from_secs(5));
    ExitCode::SUCCESS
}

fn healthcheck_url(host: Option<&str>, port: u16) -> String {
    let probe_host = match host.map(str::trim).filter(|h| !h.is_empty()) {
        None | Some("0.0.0.0") => "127.0.0.1".to_string(),
        Some("::") => "[::1]".to_string(),
        Some(h) if h.starts_with('[') && h.ends_with(']') => h.to_string(),
        Some(h) if h.contains(':') => format!("[{h}]"),
        Some(h) => h.to_string(),
    };
    format!("http://{probe_host}:{port}/health")
}

fn run_healthcheck() -> ExitCode {
    let host = env_non_empty("ASR_HOST");
    let port: u16 = env_non_empty("ASR_PORT")
        .and_then(|v| v.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    let url = healthcheck_url(host.as_deref(), port);
    let client = match reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
    {
        Ok(c) => c,
        Err(_) => return ExitCode::FAILURE,
    };

    match client.get(&url).send() {
        Ok(resp) if resp.status().as_u16() == 200 => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}

async fn run_server(config: Config) -> Result<(), String> {
    let addr: SocketAddr = format!("{}:{}", config.host, config.port)
        .parse()
        .map_err(|e| format!("invalid listen address {}:{}: {e}", config.host, config.port))?;

    let server_config = ServerConfig {
        model_repo: config.model_repo.clone(),
        beam_size: config.beam_size,
        cpu_threads: config.cpu_threads,
        max_audio_bytes: config.max_audio_bytes,
        max_audio_duration_sec: config.max_audio_duration_sec,
        decode_timeout: Duration::from_secs(config.decode_timeout_sec),
    };

    let state = AppState::new(ModelState::Loading, config.max_concurrency, server_config);
    let model_slot = Arc::clone(&state.model);
    let loader_config = config.clone();

    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(move || TinyAsrEngine::load(&loader_config)).await;
        let mut guard = model_slot.write().await;
        match result {
            Ok(Ok(engine)) => {
                info!(
                    packs = ?engine.packs(),
                    languages = ?engine.languages(),
                    "TinyASR models loaded and ready"
                );
                *guard = ModelState::Ready(Arc::new(engine));
            }
            Ok(Err(err)) => {
                error!(error = %err, "failed to load TinyASR models");
                *guard = ModelState::Error(err);
            }
            Err(join_err) => {
                let err = format!("model loader task panicked: {join_err}");
                error!(error = %err, "model loader failed");
                *guard = ModelState::Error(err);
            }
        }
    });

    let router = build_router(state);
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("failed to bind {addr}: {e}"))?;
    info!(listen = %addr, packs = ?config.model_packs, "voice-asr server listening");

    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| format!("server error: {e}"))?;

    info!("voice-asr server stopped cleanly");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => info!("received SIGINT, shutting down"),
        () = terminate => info!("received SIGTERM, shutting down"),
    }
}

#[cfg(test)]
mod tests {
    use super::healthcheck_url;

    #[test]
    fn healthcheck_url_maps_wildcards_and_ipv6() {
        assert_eq!(healthcheck_url(None, 8790), "http://127.0.0.1:8790/health");
        assert_eq!(
            healthcheck_url(Some(""), 8790),
            "http://127.0.0.1:8790/health"
        );
        assert_eq!(
            healthcheck_url(Some("0.0.0.0"), 9000),
            "http://127.0.0.1:9000/health"
        );
        assert_eq!(
            healthcheck_url(Some("::"), 8790),
            "http://[::1]:8790/health"
        );
        assert_eq!(
            healthcheck_url(Some("::1"), 8790),
            "http://[::1]:8790/health"
        );
        assert_eq!(
            healthcheck_url(Some("[::1]"), 8790),
            "http://[::1]:8790/health"
        );
        assert_eq!(
            healthcheck_url(Some("127.0.0.2"), 8791),
            "http://127.0.0.2:8791/health"
        );
    }
}
