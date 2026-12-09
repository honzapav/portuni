// Google PKCE login flow, auth commands, and central_request proxy.
//
// Secrets layout (all in Keychain under service "ooo.workflow.portuni"):
//   google_refresh_token   – Google OAuth refresh token for id_token renewal
//   portuni_session_jwt    – JWT issued by the Portuni central server
//
// Tauri commands registered here:
//   auth_status            – configured / logged_in / user payload
//   google_login           – full PKCE flow (browser + loopback callback)
//   auth_refresh           – refresh_token → new id_token → /auth/login
//   auth_logout            – delete both keychain entries
//   central_request        – authenticated proxy to server_url (mirrors api_request shape)

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use log::{info, warn};
use rand::TryRng;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::desktop_i18n::{login_page, UiLocale, UiLocaleState};
use crate::errors::CmdError;
use std::{
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    sync::mpsc,
    time::Duration,
};
use tauri::{AppHandle, Manager};

// ─── Keychain accounts ───────────────────────────────────────────────────────
//
// All ws-scoped: every account below is namespaced per workspace
// (`<base>.<ws_id>`) via crate::keychain_{get,set,delete}_ws — the single
// implementation lives in lib.rs, these delegate to it.

const KEYCHAIN_GOOGLE_REFRESH: &str = "google_refresh_token";
pub const KEYCHAIN_SESSION_JWT: &str = "portuni_session_jwt";
// Long-lived device token the central-mode sync-agent sidecar authenticates
// with (PORTUNI_CENTRAL_TOKEN in spawn_sidecar_ws). Separate from the
// per-workspace MCP token (AuthTokens map / Keychain) the local sidecar's own
// gate uses, so the two never interfere. auth_logout deletes it alongside the
// session JWT.
pub(crate) const KEYCHAIN_DEVICE_TOKEN_ACCOUNT: &str = "portuni_device_token";

/// Return the device token for this workspace's central-mode sync agent.
/// Tries Keychain first; if absent, mints one via POST /device-tokens on the
/// central server (using the current session JWT) and stores it. Errors if
/// not logged in. `ws_id` and `server_url` come from the caller's own
/// workspace-config lookup -- this function itself does no config resolution.
///
/// Blocking: calls block_on internally because its caller,
/// `spawn_sidecar_ws` (lib.rs), is a sync function. It must therefore run
/// off the async runtime's worker threads (`.setup()`, a sync Tauri command,
/// or `spawn_blocking` -- see google_login).
pub(crate) fn ensure_device_token(
    _app: &AppHandle,
    ws_id: &str,
    server_url: &str,
) -> Result<String, String> {
    // Return cached token if already in Keychain.
    if let Some(t) = crate::keychain_get_ws(KEYCHAIN_DEVICE_TOKEN_ACCOUNT, ws_id) {
        return Ok(t);
    }

    // Need to mint. Require a session JWT.
    let jwt = crate::keychain_get_ws(KEYCHAIN_SESSION_JWT, ws_id)
        .ok_or_else(|| "not logged in: no session JWT in Keychain".to_string())?;

    let server_url = server_url.trim().trim_end_matches('/').to_string();
    let ws_for_store = ws_id.to_string();
    // Mint via POST /device-tokens {"label": "Sync agent"}. block_on is safe
    // here because spawn_sidecar_ws runs on a plain thread (setup, a sync
    // command, or spawn_blocking), never inside an async context.
    let token = tauri::async_runtime::block_on(async move {
        let body = serde_json::json!({ "label": "Sync agent" });
        let resp = do_central_request_raw(
            &server_url,
            "POST",
            "/device-tokens",
            Some(&body),
            &jwt,
            None,
        )
        .await?;
        if resp.status != 201 {
            return Err(format!(
                "POST /device-tokens returned {}: {}",
                resp.status, resp.body
            ));
        }
        // Response: {"id": "...", "token": "plaintext-value"}
        let parsed: serde_json::Value = serde_json::from_str(&resp.body)
            .map_err(|e| format!("device-tokens response parse failed: {e}"))?;
        parsed["token"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "device-tokens response missing 'token' field".to_string())
    })?;

    // Persist to Keychain so subsequent sidecar spawns reuse it.
    crate::keychain_set_ws(KEYCHAIN_DEVICE_TOKEN_ACCOUNT, &ws_for_store, &token)?;
    info!("auth: device token minted and stored for workspace {ws_for_store}");

    Ok(token)
}

pub fn keychain_get_ws(base: &str, ws_id: &str) -> Option<String> {
    crate::keychain_get_ws(base, ws_id)
}

fn keychain_set_ws(base: &str, ws_id: &str, value: &str) -> Result<(), String> {
    crate::keychain_set_ws(base, ws_id, value)
}

fn keychain_delete_ws(base: &str, ws_id: &str) {
    crate::keychain_delete_ws(base, ws_id)
}

// ─── Config helpers ──────────────────────────────────────────────────────────

#[derive(Clone)]
pub struct AuthConfig {
    pub server_url: String,
    pub google_client_id: String,
    pub google_client_secret: String,
}

pub fn load_auth_config(app: &AppHandle, ws_id: &str) -> Option<AuthConfig> {
    let cfg = crate::workspace_config_for(app, ws_id).ok()?;
    let server_url = cfg.server_url?.trim().to_string();
    let google_client_id = cfg.google_client_id?.trim().to_string();
    let google_client_secret = cfg
        .google_client_secret
        .unwrap_or_default()
        .trim()
        .to_string();
    if server_url.is_empty() || google_client_id.is_empty() {
        return None;
    }
    Some(AuthConfig {
        server_url,
        google_client_id,
        google_client_secret,
    })
}

// ─── JWT payload decode (display-only, no signature verification) ─────────────

fn decode_jwt_payload(jwt: &str) -> Option<Value> {
    let parts: Vec<&str> = jwt.splitn(3, '.').collect();
    if parts.len() < 2 {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(parts[1]).ok()?;
    serde_json::from_slice(&bytes).ok()
}

// ─── PKCE helpers ────────────────────────────────────────────────────────────

/// Generate a 32-byte random verifier and encode it as base64url (no padding).
pub fn pkce_verifier() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("OS RNG unavailable");
    URL_SAFE_NO_PAD.encode(bytes)
}

/// S256 challenge: base64url( SHA-256( ASCII(verifier) ) )
pub fn pkce_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let hash = hasher.finalize();
    URL_SAFE_NO_PAD.encode(hash)
}

/// Generate 16-byte random state parameter, base64url-encoded.
fn random_state() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .expect("OS RNG unavailable");
    URL_SAFE_NO_PAD.encode(bytes)
}

// ─── Google token exchange ────────────────────────────────────────────────────

#[derive(Deserialize)]
struct GoogleTokenResponse {
    id_token: Option<String>,
    refresh_token: Option<String>,
    // access_token exists but we don't use it
}

async fn exchange_code(
    client: &Client,
    client_id: &str,
    client_secret: &str,
    redirect_uri: &str,
    code: &str,
    verifier: &str,
) -> Result<GoogleTokenResponse, String> {
    let params = [
        ("code", code),
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("redirect_uri", redirect_uri),
        ("grant_type", "authorization_code"),
        ("code_verifier", verifier),
    ];
    let res = client
        .post("https://oauth2.googleapis.com/token")
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Google token exchange failed: {e}"))?;
    if !res.status().is_success() {
        let status = res.status().as_u16();
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Google token endpoint returned {status}: {body}"));
    }
    res.json::<GoogleTokenResponse>()
        .await
        .map_err(|e| format!("Google token parse failed: {e}"))
}

async fn refresh_google_token(
    client: &Client,
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
) -> Result<String, String> {
    let params = [
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", client_id),
        ("client_secret", client_secret),
    ];
    let res = client
        .post("https://oauth2.googleapis.com/token")
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Google refresh failed: {e}"))?;
    if !res.status().is_success() {
        let status = res.status().as_u16();
        let body = res.text().await.unwrap_or_default();
        return Err(format!("Google refresh returned {status}: {body}"));
    }
    let parsed: serde_json::Value = res
        .json()
        .await
        .map_err(|e| format!("Google refresh parse failed: {e}"))?;
    parsed["id_token"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "Google refresh response missing id_token".to_string())
}

// ─── Central server login ─────────────────────────────────────────────────────

#[derive(Deserialize)]
struct CentralLoginResponse {
    token: String,
    user: Value,
}

async fn central_login(
    client: &Client,
    server_url: &str,
    id_token: &str,
) -> Result<CentralLoginResponse, CmdError> {
    let url = format!("{}/auth/login", server_url.trim_end_matches('/'));
    let body = serde_json::json!({ "id_token": id_token });
    let res =
        client
            .post(&url)
            .json(&body)
            .send()
            .await
            .map_err(|e| CmdError::ServerUnreachable {
                detail: e.to_string(),
            })?;
    let status = res.status().as_u16();
    if status == 401 {
        return Err(CmdError::LoginRejected);
    }
    if status == 404 {
        return Err(CmdError::LoginNotEnabled);
    }
    if !res.status().is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(CmdError::from_http_answer(status, &body));
    }
    res.json::<CentralLoginResponse>()
        .await
        .map_err(|e| CmdError::Failed(format!("central login parse failed: {e}")))
}

// ─── Loopback callback listener ───────────────────────────────────────────────

/// Parse the `code` and `state` query params from the first line of an HTTP GET request.
fn parse_callback(line: &str) -> Option<(String, String)> {
    // line: "GET /callback?code=XXX&state=YYY HTTP/1.1"
    let path = line.split_whitespace().nth(1)?;
    let query = path.split_once('?')?.1;
    let mut code = None;
    let mut state = None;
    for kv in query.split('&') {
        if let Some(v) = kv.strip_prefix("code=") {
            code = Some(url_decode(v));
        } else if let Some(v) = kv.strip_prefix("state=") {
            state = Some(url_decode(v));
        }
    }
    Some((code?, state?))
}

/// Percent-encode a string for use as a URI component value.
/// Encodes everything except unreserved chars (A-Z a-z 0-9 - _ . ~).
fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            b => {
                out.push('%');
                out.push(
                    char::from_digit((b >> 4) as u32, 16)
                        .unwrap()
                        .to_ascii_uppercase(),
                );
                out.push(
                    char::from_digit((b & 0xf) as u32, 16)
                        .unwrap()
                        .to_ascii_uppercase(),
                );
            }
        }
    }
    out
}

/// Minimal percent-decode (only + and %XX forms we expect from OAuth).
fn url_decode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(h) =
                u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16)
            {
                out.push(h as char);
                i += 3;
                continue;
            }
            out.push('%');
            i += 1;
        } else {
            out.push(bytes[i] as char);
            i += 1;
        }
    }
    out
}

fn send_html_response(stream: &mut TcpStream, body: &str) {
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    let _ = stream.write_all(response.as_bytes());
}

/// Spin up a loopback TCP listener, return (port, receiver).
/// The receiver yields Result<(code, state), error_string> exactly once,
/// then the background thread exits. The caller should use recv_timeout
/// on the returned receiver to enforce the overall deadline.
type LoopbackResult = Result<(String, String), String>;

// `locale` picks the language of the page the browser lands on.
fn start_loopback(locale: UiLocale) -> Result<(u16, mpsc::Receiver<LoopbackResult>), String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("failed to bind loopback: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    // accept() blocks until the browser connects. The caller's 120 s recv_timeout
    // returns control to the UI. The background thread lingers until the next
    // connection or app exit. On timeout, the caller connects to the port itself
    // to unblock accept() and let the thread exit cleanly.
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || match listener.accept() {
        Err(e) => {
            let _ = tx.send(Err(format!("loopback accept error: {e}")));
        }
        Ok((mut stream, _)) => {
            let reader = BufReader::new(stream.try_clone().expect("stream clone"));
            let first_line = reader.lines().next().and_then(|r| r.ok());
            match first_line.and_then(|l| parse_callback(&l)) {
                Some((code, state)) => {
                    send_html_response(&mut stream, &login_page(locale, true));
                    let _ = tx.send(Ok((code, state)));
                }
                None => {
                    send_html_response(&mut stream, &login_page(locale, false));
                    let _ = tx.send(Err("callback did not contain code/state".to_string()));
                }
            }
        }
    });
    Ok((port, rx))
}

// ─── Tauri commands ───────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct AuthStatus {
    configured: bool,
    logged_in: bool,
    user: Option<Value>,
}

/// Return auth status: whether the desktop is configured for central auth,
/// whether a session JWT is present, and the decoded user claims (display-only).
#[tauri::command]
pub fn auth_status(window: tauri::Window) -> AuthStatus {
    let ws_id = crate::ws_of(&window).ok();
    let config = ws_id
        .as_deref()
        .and_then(|id| load_auth_config(window.app_handle(), id));
    let configured = config.is_some();
    // Independent of `configured`: a workspace can hold a session JWT even
    // if server_url/google_client_id checks above were incomplete, so look
    // it up directly rather than reusing `config`.
    let jwt = ws_id
        .as_deref()
        .and_then(|id| keychain_get_ws(KEYCHAIN_SESSION_JWT, id));
    let logged_in = jwt.is_some();
    let user = jwt.as_deref().and_then(decode_jwt_payload);
    AuthStatus {
        configured,
        logged_in,
        user,
    }
}

/// Run Google PKCE login flow:
/// 1. Generate verifier/challenge/state.
/// 2. Bind loopback listener on ephemeral port.
/// 3. Open system browser to authorization URL.
/// 4. Wait up to 120 s for the callback.
/// 5. Exchange auth code for tokens at Google.
/// 6. POST id_token to central server /auth/login.
/// 7. Store refresh_token + session JWT in Keychain.
/// 8. Return user JSON from server response.
#[tauri::command]
pub async fn google_login(window: tauri::Window) -> Result<Value, CmdError> {
    let ws_id = crate::ws_of(&window)?;
    let app = window.app_handle().clone();
    let config = load_auth_config(&app, &ws_id).ok_or(CmdError::LoginNotConfigured)?;

    let verifier = pkce_verifier();
    let challenge = pkce_challenge(&verifier);
    let state_param = random_state();

    let locale = app
        .try_state::<UiLocaleState>()
        .map(|s| s.get())
        .unwrap_or_default();
    let (port, rx) = start_loopback(locale)?;
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");

    let auth_url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth\
        ?response_type=code\
        &client_id={client_id}\
        &redirect_uri={redirect_uri_enc}\
        &scope=openid%20email%20profile\
        &access_type=offline\
        &prompt=consent\
        &code_challenge={challenge}\
        &code_challenge_method=S256\
        &state={state_param}",
        client_id = config.google_client_id,
        redirect_uri_enc = percent_encode(&redirect_uri),
        challenge = challenge,
        state_param = state_param,
    );

    info!("google_login: opening browser for OAuth");
    open::that(&auth_url).map_err(|e| CmdError::BrowserOpenFailed {
        detail: e.to_string(),
    })?;

    // Wait up to 120 s for the browser callback. Use recv_timeout so the
    // async executor isn't held and the user gets a clear timeout message.
    let timeout = Duration::from_secs(120);
    let result = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(timeout)
            .map_err(|_| CmdError::LoginTimeout)
            .and_then(|r| r.map_err(CmdError::from))
    })
    .await
    .map_err(|e| format!("thread join failed: {e}"))?;

    // If timeout, connect to the listener to unblock the background accept() thread.
    if result.is_err() {
        let _ = TcpStream::connect(format!("127.0.0.1:{port}").as_str());
    }

    let (code, returned_state) = result?;

    if returned_state != state_param {
        return Err(CmdError::LoginStateMismatch);
    }

    let client = crate::http_client();
    let google_tokens = exchange_code(
        &client,
        &config.google_client_id,
        &config.google_client_secret,
        &redirect_uri,
        &code,
        &verifier,
    )
    .await?;

    let id_token = google_tokens
        .id_token
        .ok_or_else(|| "Google token exchange did not return id_token".to_string())?;

    // Store refresh_token if present (offline access).
    if let Some(refresh) = google_tokens.refresh_token {
        keychain_set_ws(KEYCHAIN_GOOGLE_REFRESH, &ws_id, &refresh)?;
        info!("google_login: refresh_token stored in Keychain");
    }

    let central = central_login(&client, &config.server_url, &id_token).await?;
    keychain_set_ws(KEYCHAIN_SESSION_JWT, &ws_id, &central.token)?;
    info!("google_login: session JWT stored in Keychain");

    // Central data_mode: bring the local sync agent up now that a device
    // token can be minted (spawn was deferred pre-login). spawn_blocking:
    // ensure_device_token uses block_on internally, which must not run on
    // an async-runtime worker.
    let app_for_agent = app.clone();
    let ws_for_agent = ws_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = crate::spawn_sidecar_ws(&app_for_agent, &ws_for_agent) {
            warn!("post-login sync agent spawn failed: {e}");
        }
    });

    Ok(central.user)
}

/// Refresh the session using the stored Google refresh token.
/// Returns the updated user JSON from the central server.
#[tauri::command]
pub async fn auth_refresh(window: tauri::Window) -> Result<Value, CmdError> {
    // Resolved from THIS window (#223), never re-derived via the globally
    // "active" workspace: api_request's 401 retry passes its own already-
    // resolved window along so a refresh always targets the same workspace
    // the request that triggered it was for.
    let ws_id = crate::ws_of(&window)?;
    let config =
        load_auth_config(window.app_handle(), &ws_id).ok_or(CmdError::LoginNotConfigured)?;

    let refresh_token =
        keychain_get_ws(KEYCHAIN_GOOGLE_REFRESH, &ws_id).ok_or(CmdError::NotLoggedIn)?;

    let client = crate::http_client();
    let id_token = refresh_google_token(
        &client,
        &config.google_client_id,
        &config.google_client_secret,
        &refresh_token,
    )
    .await?;

    let central = central_login(&client, &config.server_url, &id_token).await?;
    keychain_set_ws(KEYCHAIN_SESSION_JWT, &ws_id, &central.token)?;
    info!("auth_refresh: session JWT refreshed in Keychain");

    Ok(central.user)
}

/// Delete this window's workspace's Keychain entries. Idempotent.
#[tauri::command]
pub fn auth_logout(window: tauri::Window) -> Result<(), CmdError> {
    let ws_id = crate::ws_of(&window)?;
    keychain_delete_ws(KEYCHAIN_GOOGLE_REFRESH, &ws_id);
    keychain_delete_ws(KEYCHAIN_SESSION_JWT, &ws_id);
    keychain_delete_ws(KEYCHAIN_DEVICE_TOKEN_ACCOUNT, &ws_id);
    info!("auth_logout: Keychain entries removed for workspace {ws_id}");
    Ok(())
}

// ─── central_request ─────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct CentralResponse {
    pub status: u16,
    pub body: String,
}

/// Proxy a request to the central server with the session JWT.
/// On 401: attempt one silent refresh and retry.
/// Returns the response shape matching api_request for webview compatibility.
/// `request_id` is the id centralFetch minted (#573); it goes out on both
/// attempts, so the webview trail and the central server's log match.
#[tauri::command]
pub async fn central_request(
    window: tauri::Window,
    method: String,
    path: String,
    body: Option<Value>,
    request_id: Option<String>,
) -> Result<CentralResponse, CmdError> {
    let ws_id = crate::ws_of(&window)?;
    let config =
        load_auth_config(window.app_handle(), &ws_id).ok_or(CmdError::LoginNotConfigured)?;

    let jwt = keychain_get_ws(KEYCHAIN_SESSION_JWT, &ws_id).ok_or(CmdError::NotLoggedIn)?;
    let request_id = request_id.filter(|id| crate::is_valid_request_id(id));

    // Same window, so the same workspace.
    let refresh_ws = ws_id.clone();
    let gate = refresh_gate(&ws_id);
    let resp = central_request_with_refresh(
        &CentralRequest {
            server_url: &config.server_url,
            method: &method,
            path: &path,
            body: body.as_ref(),
            jwt: &jwt,
            request_id: request_id.as_deref(),
        },
        &gate,
        || keychain_get_ws(KEYCHAIN_SESSION_JWT, &ws_id),
        || async move {
            info!("central_request: got 401, attempting silent refresh");
            match auth_refresh(window).await {
                Err(e) => {
                    warn!("central_request: silent refresh failed: {e}");
                    // Hand the original 401 back so the frontend can decide.
                    None
                }
                Ok(_) => Some(
                    keychain_get_ws(KEYCHAIN_SESSION_JWT, &refresh_ws).ok_or(CmdError::NotLoggedIn),
                ),
            }
        },
    )
    .await?;
    if resp.status >= 500 {
        warn!(
            "central_request: {method} {} -> {} request_id={}",
            crate::strip_query(&path),
            resp.status,
            request_id.as_deref().unwrap_or("-")
        );
    }

    Ok(resp)
}

/// Public alias so lib.rs (api_request routing) and ensure_device_token above
/// can call the central request helper directly without going through the
/// full central_request Tauri command.
/// Deadline for one request to the central server (connect + response).
/// Generous against a slow Turso-backed answer, short against a dead
/// connection.
const CENTRAL_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

pub async fn do_central_request_raw(
    server_url: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    jwt: &str,
    request_id: Option<&str>,
) -> Result<CentralResponse, String> {
    do_central_request(server_url, method, path, body, jwt, request_id).await
}

// ─── Single-flight silent refresh (#634) ─────────────────────────────────────

/// One workspace's silent-refresh gate. When the session JWT expires, every
/// request the window has in flight gets a 401 at about the same time; the
/// gate lets exactly one of them refresh (Google token endpoint, central
/// `/auth/login`, a Keychain write) while the others wait for that outcome
/// and retry with the JWT it stored, or hand back their original 401 when it
/// failed.
#[derive(Default)]
pub struct RefreshGate {
    /// Bumped once per finished refresh attempt. A request reads it before
    /// it is sent; a different value after its 401 means a refresh ran
    /// while it was in flight, so its outcome answers this request too.
    generation: std::sync::atomic::AtomicU64,
    /// Held for the whole refresh; `true` when the last attempt succeeded.
    last_ok: tokio::sync::Mutex<bool>,
}

impl RefreshGate {
    /// Snapshot taken before a request is sent.
    pub fn generation(&self) -> u64 {
        self.generation.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Resolve a 401 for a request sent with `stale_jwt` at generation
    /// `seen`. Answers like `refresh`: `Some(Ok(jwt))` to retry with,
    /// `Some(Err)` to return, `None` to hand the original 401 back.
    /// `current_jwt` reads the stored session JWT (the Keychain in the app).
    pub async fn resolve<E, C, R, RF>(
        &self,
        seen: u64,
        stale_jwt: &str,
        current_jwt: C,
        refresh: R,
    ) -> Option<Result<String, E>>
    where
        C: Fn() -> Option<String>,
        R: FnOnce() -> RF,
        RF: std::future::Future<Output = Option<Result<String, E>>>,
    {
        let mut last_ok = self.last_ok.lock().await;
        if self.generation() != seen {
            // A refresh finished while this request was in flight (or while
            // it waited for the lock): share its outcome, never start another.
            return if *last_ok {
                current_jwt().map(Ok)
            } else {
                None
            };
        }
        // The stored JWT already moved on (a refresh or a login that landed
        // between reading the JWT and taking the snapshot): retry with it.
        if let Some(current) = current_jwt() {
            if current != stale_jwt {
                return Some(Ok(current));
            }
        }
        let outcome = refresh().await;
        *last_ok = matches!(outcome, Some(Ok(_)));
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        outcome
    }
}

/// The refresh gate of workspace `ws_id`, shared by `api_request` and
/// `central_request` so both paths count as one refresh per workspace.
pub fn refresh_gate(ws_id: &str) -> std::sync::Arc<RefreshGate> {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};
    static GATES: OnceLock<Mutex<HashMap<String, Arc<RefreshGate>>>> = OnceLock::new();
    let mut gates = GATES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gates.entry(ws_id.to_string()).or_default().clone()
}

/// One webview request to the central server with the silent 401 refresh
/// (api_request's central branch). On a 401 the workspace's `gate` decides:
/// `refresh` runs at most once for all requests in flight at the time and
/// answers the new JWT (`Some(Ok)`), an error to return (`Some(Err)`), or
/// `None` when the refresh itself failed, which hands the original 401 back
/// to the webview; the other requests wait for it and reuse its outcome
/// (`current_jwt` reads the JWT it stored). The retry carries the same
/// request id as the first attempt (#573), so both land under one id in the
/// central server's log.
pub async fn central_request_with_refresh<E, C, R, RF>(
    req: &CentralRequest<'_>,
    gate: &RefreshGate,
    current_jwt: C,
    refresh: R,
) -> Result<CentralResponse, E>
where
    E: From<String>,
    C: Fn() -> Option<String>,
    R: FnOnce() -> RF,
    RF: std::future::Future<Output = Option<Result<String, E>>>,
{
    let seen = gate.generation();
    let resp = do_central_request(
        req.server_url,
        req.method,
        req.path,
        req.body,
        req.jwt,
        req.request_id,
    )
    .await?;
    if resp.status != 401 {
        return Ok(resp);
    }
    match gate.resolve(seen, req.jwt, current_jwt, refresh).await {
        None => Ok(resp),
        Some(Err(e)) => Err(e),
        Some(Ok(new_jwt)) => Ok(do_central_request(
            req.server_url,
            req.method,
            req.path,
            req.body,
            &new_jwt,
            req.request_id,
        )
        .await?),
    }
}

/// One request to the central server as the webview asked for it: what
/// `central_request_with_refresh` sends first and, after a refresh, again
/// with the new JWT.
pub struct CentralRequest<'a> {
    pub server_url: &'a str,
    pub method: &'a str,
    pub path: &'a str,
    pub body: Option<&'a Value>,
    /// The session JWT the first attempt carries.
    pub jwt: &'a str,
    pub request_id: Option<&'a str>,
}

async fn do_central_request(
    server_url: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    jwt: &str,
    request_id: Option<&str>,
) -> Result<CentralResponse, String> {
    let url = format!(
        "{}/{}",
        server_url.trim_end_matches('/'),
        path.trim_start_matches('/')
    );
    let method_parsed =
        reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let client = crate::http_client();
    // The shared client has no timeout of its own (the local sidecar path
    // runs sync jobs through it that legitimately take minutes). A call to
    // the central server is a short REST round trip -- every central route
    // answers or polls, none streams -- so it gets a per-request deadline:
    // a connection left half-open by a central restart (each CI deploy is
    // one) otherwise hangs the request forever, and in the webview that
    // reads as a click that did nothing (the pick of a node's thread never
    // settles, the previous thread stays on screen).
    let mut req = client
        .request(method_parsed, &url)
        .timeout(CENTRAL_REQUEST_TIMEOUT)
        .header("Authorization", format!("Bearer {jwt}"));
    if let Some(id) = request_id {
        req = req.header(crate::REQUEST_ID_HEADER, id);
    }
    if let Some(b) = body {
        req = req.json(b);
    }
    let res = req.send().await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let body_text = res.text().await.map_err(|e| e.to_string())?;
    Ok(CentralResponse {
        status,
        body: body_text,
    })
}

// ─── Unit tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 7636 Appendix B test vector.
    /// verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
    /// expected challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    #[test]
    fn pkce_rfc7636_appendix_b() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(pkce_challenge(verifier), expected);
    }

    #[test]
    fn url_decode_basics() {
        assert_eq!(url_decode("hello%20world"), "hello world");
        assert_eq!(url_decode("a+b"), "a b");
        assert_eq!(url_decode("no_encoding"), "no_encoding");
    }

    /// A loopback HTTP server answering `statuses` in order, one connection
    /// each (`Connection: close`), and handing back every request's head.
    fn canned_server(statuses: Vec<u16>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let mut heads = Vec::new();
            for status in statuses {
                let (mut sock, _) = listener.accept().unwrap();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = sock.read(&mut chunk).unwrap();
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                heads.push(String::from_utf8_lossy(&buf).to_lowercase());
                let reply = format!(
                    "HTTP/1.1 {status} X\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}"
                );
                sock.write_all(reply.as_bytes()).unwrap();
            }
            heads
        });
        (url, handle)
    }

    #[test]
    fn central_request_forwards_the_request_id_and_keeps_it_on_the_401_retry() {
        let (url, server) = canned_server(vec![401, 200]);
        let resp = tauri::async_runtime::block_on(central_request_with_refresh::<String, _, _, _>(
            &CentralRequest {
                server_url: &url,
                method: "GET",
                path: "/nodes",
                body: None,
                jwt: "old-jwt",
                request_id: Some("01JREQUESTID"),
            },
            &RefreshGate::default(),
            || Some("old-jwt".to_string()),
            || async { Some(Ok("new-jwt".to_string())) },
        ))
        .unwrap();
        assert_eq!(resp.status, 200);
        let heads = server.join().unwrap();
        assert_eq!(heads.len(), 2);
        assert!(heads[0].contains("authorization: bearer old-jwt"));
        assert!(heads[1].contains("authorization: bearer new-jwt"));
        for head in &heads {
            assert!(
                head.contains("x-portuni-request-id: 01jrequestid"),
                "{head}"
            );
        }
    }

    #[test]
    fn central_request_hands_back_the_401_when_the_refresh_fails() {
        let (url, server) = canned_server(vec![401]);
        let resp = tauri::async_runtime::block_on(central_request_with_refresh::<String, _, _, _>(
            &CentralRequest {
                server_url: &url,
                method: "GET",
                path: "/nodes",
                body: None,
                jwt: "old-jwt",
                request_id: None,
            },
            &RefreshGate::default(),
            || Some("old-jwt".to_string()),
            || async { None },
        ))
        .unwrap();
        assert_eq!(resp.status, 401);
        let heads = server.join().unwrap();
        assert!(!heads[0].contains("x-portuni-request-id"));
    }

    /// The central_request command's shape (centralFetch, #573 review):
    /// a CmdError from the refresh comes back as that CmdError, and the
    /// first attempt already carried the id.
    #[test]
    fn central_request_keeps_the_refresh_cmd_error() {
        let (url, server) = canned_server(vec![401]);
        let err = tauri::async_runtime::block_on(central_request_with_refresh(
            &CentralRequest {
                server_url: &url,
                method: "POST",
                path: "/device-tokens",
                body: None,
                jwt: "old-jwt",
                request_id: Some("01JCENTRALFETCH"),
            },
            &RefreshGate::default(),
            || Some("old-jwt".to_string()),
            || async { Some(Err(CmdError::NotLoggedIn)) },
        ))
        .err();
        assert_eq!(err, Some(CmdError::NotLoggedIn));
        let heads = server.join().unwrap();
        assert!(
            heads[0].contains("x-portuni-request-id: 01jcentralfetch"),
            "{}",
            heads[0]
        );
    }

    /// A loopback HTTP server for `connections` requests, each on its own
    /// thread: 401 unless the request carries `Bearer {good_jwt}`, then 200.
    /// The first `hold` requests get no reply until all `hold` have arrived,
    /// so they are all in flight before any of them sees its 401 (a request
    /// that starts after a refresh finished may refresh again). Hands back
    /// every request's head.
    fn jwt_server(
        connections: usize,
        hold: usize,
        good_jwt: &'static str,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let held = std::sync::Arc::new(std::sync::Barrier::new(hold));
            let mut workers = Vec::new();
            for i in 0..connections {
                let (mut sock, _) = listener.accept().unwrap();
                let held = (i < hold).then(|| held.clone());
                workers.push(std::thread::spawn(move || {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 1024];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        let n = sock.read(&mut chunk).unwrap();
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let head = String::from_utf8_lossy(&buf).to_lowercase();
                    if let Some(held) = held {
                        held.wait();
                    }
                    let status = if head.contains(&format!("authorization: bearer {good_jwt}")) {
                        200
                    } else {
                        401
                    };
                    let reply = format!(
                        "HTTP/1.1 {status} X\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}"
                    );
                    sock.write_all(reply.as_bytes()).unwrap();
                    head
                }));
            }
            workers.into_iter().map(|w| w.join().unwrap()).collect()
        });
        (url, handle)
    }

    /// Runs `n` concurrent requests through one gate against a server that
    /// takes only `new-jwt`; `refresh_ok` decides how the refresh ends.
    /// Answers (statuses, refresh count, request heads).
    fn concurrent_401s(n: usize, refresh_ok: bool) -> (Vec<u16>, usize, Vec<String>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};
        let connections = if refresh_ok { 2 * n } else { n };
        let (url, server) = jwt_server(connections, n, "new-jwt");
        let gate = RefreshGate::default();
        let stored = Arc::new(Mutex::new("old-jwt".to_string()));
        let refreshes = Arc::new(AtomicUsize::new(0));
        let requests = (0..n).map(|_| {
            let stored_read = stored.clone();
            let stored_write = stored.clone();
            let refreshes = refreshes.clone();
            let url = url.clone();
            let gate = &gate;
            async move {
                central_request_with_refresh::<String, _, _, _>(
                    &CentralRequest {
                        server_url: &url,
                        method: "GET",
                        path: "/nodes",
                        body: None,
                        jwt: "old-jwt",
                        request_id: None,
                    },
                    gate,
                    move || Some(stored_read.lock().unwrap().clone()),
                    move || async move {
                        refreshes.fetch_add(1, Ordering::SeqCst);
                        if !refresh_ok {
                            return None;
                        }
                        *stored_write.lock().unwrap() = "new-jwt".to_string();
                        Some(Ok("new-jwt".to_string()))
                    },
                )
                .await
                .unwrap()
                .status
            }
        });
        let statuses = tauri::async_runtime::block_on(futures_util::future::join_all(requests));
        let heads = server.join().unwrap();
        (statuses, refreshes.load(Ordering::SeqCst), heads)
    }

    /// #634: a burst of 401s (an expired session JWT under a window's
    /// startup reads) refreshes once, and every request retries with the
    /// JWT that one refresh stored.
    #[test]
    fn concurrent_401s_refresh_once_and_all_retry_with_the_new_jwt() {
        let n = 8;
        let (statuses, refreshes, heads) = concurrent_401s(n, true);
        assert_eq!(refreshes, 1);
        assert_eq!(statuses, vec![200; n]);
        let retried = heads
            .iter()
            .filter(|h| h.contains("authorization: bearer new-jwt"))
            .count();
        assert_eq!(retried, n);
    }

    /// #634: when the one refresh fails, every waiting request gets its
    /// original 401 back and none starts a refresh of its own.
    #[test]
    fn concurrent_401s_share_a_failed_refresh_and_keep_their_401() {
        let n = 8;
        let (statuses, refreshes, heads) = concurrent_401s(n, false);
        assert_eq!(refreshes, 1);
        assert_eq!(statuses, vec![401; n]);
        assert_eq!(heads.len(), n);
    }

    /// A 401 for a JWT the store has already replaced retries with the
    /// stored one and does not refresh.
    #[test]
    fn a_401_for_a_replaced_jwt_retries_without_refreshing() {
        let (url, server) = jwt_server(2, 0, "new-jwt");
        let resp = tauri::async_runtime::block_on(central_request_with_refresh::<String, _, _, _>(
            &CentralRequest {
                server_url: &url,
                method: "GET",
                path: "/nodes",
                body: None,
                jwt: "old-jwt",
                request_id: None,
            },
            &RefreshGate::default(),
            || Some("new-jwt".to_string()),
            || async { panic!("must not refresh") },
        ))
        .unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(server.join().unwrap().len(), 2);
    }

    #[test]
    fn refresh_gate_is_one_per_workspace() {
        let a = refresh_gate("ws-gate-a");
        assert!(std::sync::Arc::ptr_eq(&a, &refresh_gate("ws-gate-a")));
        assert!(!std::sync::Arc::ptr_eq(&a, &refresh_gate("ws-gate-b")));
    }

    #[test]
    fn parse_callback_extracts_code_and_state() {
        let line = "GET /callback?code=abc123&state=xyz HTTP/1.1";
        let result = parse_callback(line);
        assert!(result.is_some());
        let (code, state) = result.unwrap();
        assert_eq!(code, "abc123");
        assert_eq!(state, "xyz");
    }
}
