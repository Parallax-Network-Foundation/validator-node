use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

const DEFAULT_API_BASE: &str = "https://node.parallaxnetwork.xyz";
const NODE_KEY_USER: &str = "node-key";
const NODE_HEARTBEAT_SECS: u64 = 55;
const NODE_MISMATCH_LIMIT: u32 = 10;
const NODE_BACKOFF_MAX: u64 = 300;

fn api_base() -> String {
    std::env::var("PARALLAX_API_BASE").unwrap_or_else(|_| DEFAULT_API_BASE.to_string())
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("ParallaxDesktopNode/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .expect("failed to build HTTP client")
}

const KEYRING_SERVICE: &str = "parallax-desktop-node";
const KEYRING_USER: &str = "session";

#[derive(Serialize, Deserialize, Default)]
struct StoredSession {
    desktop_token: String,
    device_id: String,
    username: String,
}

fn keyring_entry() -> Option<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).ok()
}

fn save_session(token: &str, device_id: &str, username: &str) {
    if let Some(e) = keyring_entry() {
        if let Ok(blob) = serde_json::to_string(&StoredSession {
            desktop_token: token.to_string(),
            device_id: device_id.to_string(),
            username: username.to_string(),
        }) {
            let _ = e.set_password(&blob);
        }
    }
}

fn load_session() -> Option<(String, String, String)> {
    let e = keyring_entry()?;
    let blob = e.get_password().ok()?;
    let s: StoredSession = serde_json::from_str(&blob).ok()?;
    if s.desktop_token.is_empty() {
        return None;
    }
    Some((s.desktop_token, s.device_id, s.username))
}

fn clear_session() {
    if let Some(e) = keyring_entry() {
        let _ = e.delete_credential();
    }
}

#[derive(Default)]
struct Session {
    challenge_id: Option<String>,
    poll_secret: Option<String>,
    desktop_token: Option<String>,
    device_id: Option<String>,
    username: Option<String>,
}

struct NodeRuntime {
    running: Arc<AtomicBool>,
    seq: Arc<AtomicU64>,
}

impl Default for NodeRuntime {
    fn default() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            seq: Arc::new(AtomicU64::new(0)),
        }
    }
}

#[derive(Default)]
struct AppState {
    inner: Mutex<Session>,
    node: Mutex<NodeRuntime>,
    node_key: Mutex<Option<[u8; 32]>>,
}

fn pairing_code(challenge_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"parallax-desktop-pair:");
    h.update(challenge_id.as_bytes());
    let d = h.finalize();
    let n = u32::from_be_bytes([d[0], d[1], d[2], d[3]]) % 1_000_000;
    let s = format!("{:06}", n);
    format!("{} {}", &s[0..3], &s[3..6])
}

fn qr_to_svg(data: &str) -> String {
    use qrcode::render::svg;
    use qrcode::QrCode;
    match QrCode::new(data.as_bytes()) {
        Ok(code) => code
            .render::<svg::Color>()
            .min_dimensions(240, 240)
            .quiet_zone(true)
            .dark_color(svg::Color("#0b0f17"))
            .light_color(svg::Color("#ffffff"))
            .build(),
        Err(_) => String::new(),
    }
}

#[derive(Serialize)]
struct StartResult {
    qr: String,
    qr_svg: String,
    code: String,
    expires_in: u64,
}

#[tauri::command]
async fn start_login(state: State<'_, AppState>) -> Result<StartResult, String> {
    let base = api_base();
    let body = serde_json::json!({ "node_version": env!("CARGO_PKG_VERSION") });
    let resp = http()
        .post(format!("{base}/desktop/login/start"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("network: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("server responded {}", resp.status()));
    }
    let v: Value = resp.json().await.map_err(|e| format!("json: {e}"))?;
    let challenge_id = v["challenge_id"]
        .as_str()
        .ok_or("response missing challenge_id")?
        .to_string();
    let poll_secret = v["poll_secret"]
        .as_str()
        .ok_or("response missing poll_secret")?
        .to_string();
    let qr = v["qr"].as_str().unwrap_or("").to_string();
    let expires_in = v["expires_in"].as_u64().unwrap_or(120);

    let code = pairing_code(&challenge_id);
    let qr_svg = qr_to_svg(&qr);

    {
        let mut s = state.inner.lock().unwrap();
        s.challenge_id = Some(challenge_id);
        s.poll_secret = Some(poll_secret);
        s.desktop_token = None;
        s.device_id = None;
        s.username = None;
    }

    Ok(StartResult {
        qr,
        qr_svg,
        code,
        expires_in,
    })
}

#[derive(Serialize)]
struct PollResult {
    status: String,
    username: Option<String>,
}

#[tauri::command]
async fn poll_login(state: State<'_, AppState>) -> Result<PollResult, String> {
    let (challenge_id, poll_secret) = {
        let s = state.inner.lock().unwrap();
        match (s.challenge_id.clone(), s.poll_secret.clone()) {
            (Some(c), Some(p)) => (c, p),
            _ => return Err("no active login session".into()),
        }
    };
    let base = api_base();
    let body = serde_json::json!({ "challenge_id": challenge_id, "poll_secret": poll_secret });
    let resp = http()
        .post(format!("{base}/desktop/login/poll"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("network: {e}"))?;
    if resp.status().as_u16() == 403 {
        return Err("poll_secret rejected".into());
    }
    let v: Value = resp.json().await.map_err(|e| format!("json: {e}"))?;
    let status = v["status"].as_str().unwrap_or("pending").to_string();

    if status == "approved" {
        let (token, device_id, username) = {
            let mut s = state.inner.lock().unwrap();
            let token = v["desktop_token"].as_str().unwrap_or("").to_string();
            let device_id = v["device_id"].as_str().unwrap_or("").to_string();
            let username = v["username"].as_str().unwrap_or("").to_string();
            s.desktop_token = Some(token.clone());
            s.device_id = Some(device_id.clone());
            s.username = Some(username.clone());
            s.challenge_id = None;
            s.poll_secret = None;
            (token, device_id, username)
        };
        save_session(&token, &device_id, &username);
        return Ok(PollResult {
            status,
            username: Some(username),
        });
    }

    Ok(PollResult {
        status,
        username: None,
    })
}

#[tauri::command]
async fn get_state(state: State<'_, AppState>) -> Result<Value, String> {
    let token = {
        let s = state.inner.lock().unwrap();
        s.desktop_token.clone().ok_or("not connected")?
    };
    let base = api_base();
    let body = serde_json::json!({ "desktop_token": token });
    let resp = http()
        .post(format!("{base}/desktop/node/state"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("network: {e}"))?;
    if resp.status().as_u16() == 401 {
        {
            let mut s = state.inner.lock().unwrap();
            *s = Session::default();
        }
        clear_session();
        return Err("unauthorized".into());
    }
    if !resp.status().is_success() {
        return Err(format!("server responded {}", resp.status()));
    }
    let v: Value = resp.json().await.map_err(|e| format!("json: {e}"))?;
    if let Some(t) = v.get("desktop_token").and_then(|x| x.as_str()) {
        let (token, device_id, username) = {
            let mut s = state.inner.lock().unwrap();
            s.desktop_token = Some(t.to_string());
            if let Some(u) = v.get("username").and_then(|x| x.as_str()) {
                s.username = Some(u.to_string());
            }
            (
                t.to_string(),
                s.device_id.clone().unwrap_or_default(),
                s.username.clone().unwrap_or_default(),
            )
        };
        save_session(&token, &device_id, &username);
    }
    Ok(v)
}

#[tauri::command]
fn restore_session(state: State<'_, AppState>) -> Option<String> {
    let s = state.inner.lock().unwrap();
    if s.desktop_token.is_some() {
        Some(s.username.clone().unwrap_or_default())
    } else {
        None
    }
}

fn node_key_entry() -> Option<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, NODE_KEY_USER).ok()
}

fn new_signing_key() -> SigningKey {
    let mut seed = [0u8; 32];
    OsRng.fill_bytes(&mut seed);
    SigningKey::from_bytes(&seed)
}

fn node_key_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("node-key"))
}

fn decode_seed(s: &str) -> Option<SigningKey> {
    let b64 = base64::engine::general_purpose::STANDARD;
    let bytes = b64.decode(s).ok()?;
    if bytes.len() != 32 {
        return None;
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&bytes);
    Some(SigningKey::from_bytes(&seed))
}

fn load_or_create_signing_key(app: &AppHandle) -> SigningKey {
    let b64 = base64::engine::general_purpose::STANDARD;

    if let Some(e) = node_key_entry() {
        if let Ok(stored) = e.get_password() {
            if let Some(sk) = decode_seed(stored.trim()) {
                return sk;
            }
        }
    }

    let file = node_key_file(app);
    if let Some(ref path) = file {
        if let Ok(stored) = std::fs::read_to_string(path) {
            if let Some(sk) = decode_seed(stored.trim()) {
                if let Some(e) = node_key_entry() {
                    let _ = e.set_password(&b64.encode(sk.to_bytes()));
                }
                return sk;
            }
        }
    }

    let sk = new_signing_key();
    let encoded = b64.encode(sk.to_bytes());
    let mut saved = false;
    if let Some(ref path) = file {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if std::fs::write(path, &encoded).is_ok() {
            saved = true;
        }
    }
    if let Some(e) = node_key_entry() {
        if e.set_password(&encoded).is_ok() {
            saved = true;
        }
    }
    if !saved {
        let _ = app.emit("node-key-warning", ());
    }
    sk
}

fn get_node_signing_key(app: &AppHandle, state: &AppState) -> SigningKey {
    {
        let cache = state.node_key.lock().unwrap();
        if let Some(seed) = *cache {
            return SigningKey::from_bytes(&seed);
        }
    }
    let sk = load_or_create_signing_key(app);
    *state.node_key.lock().unwrap() = Some(sk.to_bytes());
    sk
}

fn random_nonce() -> String {
    let mut b = [0u8; 16];
    OsRng.fill_bytes(&mut b);
    b.iter().map(|x| format!("{:02x}", x)).collect()
}

fn short_err(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timeout".into()
    } else if e.is_connect() {
        "offline".into()
    } else {
        "network".into()
    }
}

#[derive(Clone, Serialize)]
struct PingEvent {
    dir: String,
    label: String,
    detail: String,
    ok: bool,
    ts: u64,
    rtt_ms: Option<u64>,
    seq: u64,
    network_height: Option<u64>,
    server_time: Option<u64>,
    genesis: Option<u64>,
    node_cycles: Option<u64>,
    uptime_epoch: Option<u64>,
}

async fn heartbeat_loop(
    app: AppHandle,
    signing: SigningKey,
    pubkey: String,
    running: Arc<AtomicBool>,
    seq_counter: Arc<AtomicU64>,
) {
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut mismatch: u32 = 0;
    let mut unauth: u32 = 0;
    let mut backoff: u64 = NODE_HEARTBEAT_SECS;

    while running.load(Ordering::SeqCst) {
        let mut wait = NODE_HEARTBEAT_SECS;
        let creds = {
            let st = app.state::<AppState>();
            let s = st.inner.lock().unwrap();
            match (s.desktop_token.clone(), s.device_id.clone()) {
                (Some(t), Some(d)) => Some((t, d)),
                _ => None,
            }
        };
        if let Some((token, device_id)) = creds {
            let seq = seq_counter.fetch_add(1, Ordering::SeqCst) + 1;
            let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
            let ts = now.as_secs();
            let ts_ms = now.as_millis() as u64;
            let nonce = random_nonce();
            let msg = format!("parallax-hb:v1:{device_id}:{ts}:{seq}:{nonce}");
            let sig_bytes = signing.sign(msg.as_bytes()).to_bytes();
            let signature = b64.encode(sig_bytes);
            let sig_short: String = sig_bytes.iter().take(4).map(|b| format!("{b:02x}")).collect();
            let body = serde_json::json!({
                "desktop_token": token,
                "device_id": device_id,
                "pubkey": pubkey,
                "heartbeat": { "ts": ts, "seq": seq, "nonce": nonce },
                "signature": signature,
            });
            let base = api_base();
            let t0 = std::time::Instant::now();
            let result = http()
                .post(format!("{base}/desktop/node/heartbeat"))
                .json(&body)
                .send()
                .await;
            let rtt_ms = t0.elapsed().as_millis() as u64;
            let mut net_height: Option<u64> = None;
            let mut net_server_time: Option<u64> = None;
            let mut net_genesis: Option<u64> = None;
            let mut net_cycles: Option<u64> = None;
            let mut net_epoch: Option<u64> = None;
            let (ok, detail, rtt) = match result {
                Ok(r) if r.status().is_success() => {
                    mismatch = 0;
                    unauth = 0;
                    backoff = NODE_HEARTBEAT_SECS;
                    if let Ok(v) = r.json::<Value>().await {
                        if let Some(t) = v.get("desktop_token").and_then(|x| x.as_str()) {
                            let (tok, did, uname) = {
                                let st = app.state::<AppState>();
                                let mut s = st.inner.lock().unwrap();
                                s.desktop_token = Some(t.to_string());
                                (
                                    t.to_string(),
                                    s.device_id.clone().unwrap_or_default(),
                                    s.username.clone().unwrap_or_default(),
                                )
                            };
                            save_session(&tok, &did, &uname);
                        }
                        net_height = v.get("network_height").and_then(|x| x.as_u64());
                        net_server_time = v.get("server_time").and_then(|x| x.as_u64());
                        net_genesis = v.get("genesis").and_then(|x| x.as_u64());
                        net_cycles = v.get("node_cycles").and_then(|x| x.as_u64());
                        net_epoch = v.get("uptime_epoch").and_then(|x| x.as_u64());
                    }
                    (true, format!("seq {seq} | {sig_short}"), Some(rtt_ms))
                }
                Ok(r) if r.status().as_u16() == 401 => {
                    mismatch = 0;
                    unauth += 1;
                    backoff = NODE_HEARTBEAT_SECS;
                    if unauth >= NODE_MISMATCH_LIMIT {
                        running.store(false, Ordering::SeqCst);
                        {
                            let st = app.state::<AppState>();
                            let mut s = st.inner.lock().unwrap();
                            *s = Session::default();
                        }
                        clear_session();
                        let _ = app.emit("node-reauth", ());
                    }
                    (false, "unauthorized".to_string(), Some(rtt_ms))
                }
                Ok(r) if r.status().as_u16() == 409 => {
                    unauth = 0;
                    mismatch += 1;
                    if mismatch >= NODE_MISMATCH_LIMIT {
                        running.store(false, Ordering::SeqCst);
                        {
                            let st = app.state::<AppState>();
                            let mut s = st.inner.lock().unwrap();
                            *s = Session::default();
                        }
                        clear_session();
                        let _ = app.emit("node-reauth", ());
                    }
                    (false, "pubkey mismatch".to_string(), Some(rtt_ms))
                }
                Ok(r) if r.status().as_u16() == 429 => {
                    mismatch = 0;
                    unauth = 0;
                    backoff = NODE_HEARTBEAT_SECS;
                    let ra_hdr = r
                        .headers()
                        .get("retry-after")
                        .and_then(|h| h.to_str().ok())
                        .and_then(|s| s.trim().parse::<u64>().ok());
                    let ra = match r.json::<Value>().await {
                        Ok(v) => v.get("retry_after").and_then(|x| x.as_u64()).or(ra_hdr),
                        Err(_) => ra_hdr,
                    };
                    if let Some(s) = ra {
                        wait = s.clamp(1, NODE_BACKOFF_MAX);
                    }
                    (false, "rate limited".to_string(), Some(rtt_ms))
                }
                Ok(r) if r.status().as_u16() == 503 => {
                    mismatch = 0;
                    unauth = 0;
                    wait = backoff;
                    backoff = (backoff * 2).min(NODE_BACKOFF_MAX);
                    (false, "unavailable".to_string(), Some(rtt_ms))
                }
                Ok(r) => {
                    mismatch = 0;
                    unauth = 0;
                    backoff = NODE_HEARTBEAT_SECS;
                    (false, format!("server {}", r.status().as_u16()), Some(rtt_ms))
                }
                Err(e) => {
                    mismatch = 0;
                    unauth = 0;
                    wait = backoff;
                    backoff = (backoff * 2).min(NODE_BACKOFF_MAX);
                    (false, short_err(&e), None)
                }
            };
            let _ = app.emit(
                "ping-log",
                PingEvent {
                    dir: "sent".into(),
                    label: "signature".into(),
                    detail,
                    ok,
                    ts: ts_ms,
                    rtt_ms: rtt,
                    seq,
                    network_height: net_height,
                    server_time: net_server_time,
                    genesis: net_genesis,
                    node_cycles: net_cycles,
                    uptime_epoch: net_epoch,
                },
            );
        }
        let mut waited = 0u64;
        while waited < wait && running.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_secs(1)).await;
            waited += 1;
        }
    }
}

#[tauri::command]
fn node_start(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let (running, seq) = {
        let n = state.node.lock().unwrap();
        (n.running.clone(), n.seq.clone())
    };
    if running.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let signing = get_node_signing_key(&app, &state);
    let pubkey = base64::engine::general_purpose::STANDARD.encode(signing.verifying_key().to_bytes());
    tauri::async_runtime::spawn(async move {
        heartbeat_loop(app, signing, pubkey, running, seq).await;
    });
    Ok(())
}

#[tauri::command]
fn node_stop(state: State<'_, AppState>) -> Result<(), String> {
    let running = state.node.lock().unwrap().running.clone();
    running.store(false, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
fn autostart_status(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn autostart_set(app: AppHandle, enabled: bool) -> Result<(), String> {
    let mgr = app.autolaunch();
    let res = if enabled { mgr.enable() } else { mgr.disable() };
    res.map_err(|e| e.to_string())
}

#[tauri::command]
fn fullscreen_status(app: AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|w| w.is_fullscreen().ok())
        .unwrap_or(false)
}

#[tauri::command]
fn fullscreen_set(app: AppHandle, enabled: bool) -> Result<(), String> {
    let w = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;
    w.set_fullscreen(enabled).map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct NodeInfo {
    pubkey: String,
    device_id: String,
    version: String,
    network: String,
    endpoint: String,
    protocol: String,
}

#[tauri::command]
fn node_info(app: AppHandle, state: State<'_, AppState>) -> NodeInfo {
    let sk = get_node_signing_key(&app, &state);
    let pubkey = base64::engine::general_purpose::STANDARD.encode(sk.verifying_key().to_bytes());
    let device_id = {
        let s = state.inner.lock().unwrap();
        s.device_id.clone().unwrap_or_default()
    };
    NodeInfo {
        pubkey,
        device_id,
        version: env!("CARGO_PKG_VERSION").to_string(),
        network: "Parallax testnet".to_string(),
        endpoint: api_base(),
        protocol: "v1".to_string(),
    }
}

#[tauri::command]
async fn unlink(state: State<'_, AppState>) -> Result<(), String> {
    {
        let running = state.node.lock().unwrap().running.clone();
        running.store(false, Ordering::SeqCst);
    }
    let creds = {
        let s = state.inner.lock().unwrap();
        match (s.desktop_token.clone(), s.device_id.clone()) {
            (Some(t), Some(d)) => Some((t, d)),
            _ => None,
        }
    };
    if let Some((token, device_id)) = creds {
        let base = api_base();
        let body = serde_json::json!({ "desktop_token": token, "device_id": device_id });
        let _ = http()
            .post(format!("{base}/desktop/node/unlink"))
            .json(&body)
            .send()
            .await;
    }
    {
        let mut s = state.inner.lock().unwrap();
        *s = Session::default();
    }
    clear_session();
    Ok(())
}

#[tauri::command]
async fn node_presence(state: State<'_, AppState>, online: bool) -> Result<(), String> {
    let creds = {
        let s = state.inner.lock().unwrap();
        match (s.desktop_token.clone(), s.device_id.clone()) {
            (Some(t), Some(d)) => Some((t, d)),
            _ => None,
        }
    };
    let (token, device_id) = match creds {
        Some(c) => c,
        None => return Ok(()),
    };
    let base = api_base();
    let node_state = if online { "online" } else { "offline" };
    let body = serde_json::json!({
        "desktop_token": token,
        "device_id": device_id,
        "state": node_state
    });
    let _ = http()
        .post(format!("{base}/desktop/node/presence"))
        .timeout(Duration::from_secs(5))
        .json(&body)
        .send()
        .await;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut initial = Session::default();
    if let Some((token, device_id, username)) = load_session() {
        initial.desktop_token = Some(token);
        initial.device_id = Some(device_id);
        if !username.is_empty() {
            initial.username = Some(username);
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .manage(AppState {
            inner: Mutex::new(initial),
            node: Mutex::new(NodeRuntime::default()),
            node_key: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            start_login,
            poll_login,
            get_state,
            restore_session,
            node_start,
            node_stop,
            node_presence,
            autostart_status,
            autostart_set,
            fullscreen_status,
            fullscreen_set,
            node_info,
            unlink
        ])
        .setup(|app| {
            let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("Parallax Desktop Node");
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.on_menu_event(|app, event| match event.id.as_ref() {
                "show" => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
                "quit" => app.exit(0),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    let app = tray.app_handle();
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            })
            .build(app)?;

            let hidden = std::env::args().any(|a| a == "--hidden");
            if let Some(w) = app.get_webview_window("main") {
                if hidden {
                    let _ = w.hide();
                } else {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
