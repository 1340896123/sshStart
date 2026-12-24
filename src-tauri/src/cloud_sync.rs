use crate::crypto::{
    cloud_key_file_path, decrypt_cloud_json, decrypt_with_passphrase, encrypt_cloud_json,
    encrypt_with_passphrase, ensure_cloud_key, sshstar_directory, verify_cloud_key,
};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use reqwest::blocking::Client;
use ring::digest::{digest, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter};

pub(crate) mod conversations;

const TOKEN_ACCOUNT: &str = "sync:token";
const EMAIL_ACCOUNT: &str = "sync:email";
const MAX_KEY_FILES: usize = 128;
pub(crate) const MAX_KEY_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_KEY_TOTAL_BYTES: u64 = 8 * 1024 * 1024;
const PORTABLE_KEY_PREFIX: &str = "sshstar-key://";
const SYNC_STATE_FILE: &str = "sync-state.json";
const LOCAL_STORAGE_KEY_FILE: &str = "sync.key";
const CLOUD_SYNC_KEY_FILE: &str = "cloud.key";

static SYNC_STATE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static SYNC_AUTH_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static SYNC_REFRESH_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

// Persist both tokens and their issuing server in a single credential write.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct SyncSession {
    id: String,
    endpoint: String,
    email: String,
    token: String,
    #[serde(rename = "refreshToken")]
    refresh_token: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub authenticated: bool,
    pub email: Option<String>,
    pub key_path: String,
    pub last_data_sync: Option<SyncRecord>,
    pub last_key_sync: Option<KeySyncRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncContentSummary {
    pub server_count: usize,
    pub group_count: usize,
    pub conversation_count: usize,
    pub collapsed_group_count: usize,
    pub has_ai_config: bool,
    pub encrypted_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRecord {
    pub direction: String,
    pub completed_at: u64,
    pub remote_updated_at: Option<u64>,
    pub content: SyncContentSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySyncRecord {
    pub direction: String,
    pub completed_at: u64,
    pub updated_at: u64,
    pub file_count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSyncState {
    endpoint: Option<String>,
    email: Option<String>,
    last_data_sync: Option<SyncRecord>,
    last_key_sync: Option<KeySyncRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncProgressEvent {
    operation_id: String,
    operation: String,
    status: String,
    phase: String,
    progress: u8,
    message: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAuthResult {
    pub email: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPullResult {
    pub snapshot: Option<Value>,
    pub updated_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyFileInfo {
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySyncResult {
    pub files: Vec<KeyFileInfo>,
    pub updated_at: u64,
    pub path_updates: Vec<ServerKeyPathUpdate>,
    pub restored_count: usize,
    pub missing_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerKeyPathUpdate {
    pub server_id: String,
    pub jump_host: bool,
    pub private_key_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerKeyProfile {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    auth_type: String,
    private_key_path: Option<String>,
    jump_host: Option<JumpKeyProfile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JumpKeyProfile {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    auth_type: String,
    private_key_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyBundle {
    version: u32,
    created_at: u64,
    files: Vec<KeyBundleFile>,
    #[serde(default)]
    server_paths: Vec<KeyBundleServerPath>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyBundleFile {
    name: String,
    content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyBundleServerPath {
    server_id: String,
    jump_host: bool,
    file_name: String,
}

#[derive(Debug)]
struct ServerKeyReference {
    server_id: String,
    server_name: String,
    jump_host: bool,
    source_path: PathBuf,
}

#[derive(Debug)]
struct KeyInventoryFile {
    info: KeyFileInfo,
    source_path: PathBuf,
    source_identity: String,
    managed: bool,
}

#[derive(Debug)]
struct KeyInventory {
    files: Vec<KeyInventoryFile>,
    path_updates: Vec<ServerKeyPathUpdate>,
}

struct PreparedKeyBundle {
    bundle: KeyBundle,
    managed_copies: Vec<(String, Vec<u8>)>,
}

fn read_session(entry: &keyring::Entry) -> Option<SyncSession> {
    let value = entry.get_password().ok()?;
    serde_json::from_str::<SyncSession>(&value)
        .ok()
        .filter(|session| {
            !session.token.trim().is_empty() && !session.refresh_token.trim().is_empty()
        })
}

fn session_for_endpoint(session: Option<SyncSession>, endpoint: &str) -> Option<SyncSession> {
    session.filter(|session| normalize_endpoint(&session.endpoint).as_deref() == Ok(endpoint))
}

fn current_session(endpoint: &str) -> Option<SyncSession> {
    let entry = super::keyring_entry(TOKEN_ACCOUNT).ok()?;
    session_for_endpoint(read_session(&entry), endpoint)
}

fn require_session(endpoint: &str) -> Result<SyncSession, String> {
    current_session(endpoint)
        .ok_or_else(|| "请先登录当前同步服务器；更改服务地址后需要重新登录".to_string())
}

fn sync_auth_lock() -> &'static Mutex<()> {
    SYNC_AUTH_LOCK.get_or_init(|| Mutex::new(()))
}

fn normalize_endpoint(value: &str) -> Result<String, String> {
    let value = value.trim().trim_end_matches('/');
    if value.is_empty() {
        return Err("请先配置云端同步服务地址".to_string());
    }
    let url = reqwest::Url::parse(value).map_err(|_| "请输入有效的云端同步服务地址".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("云端同步服务地址必须以 http:// 或 https:// 开头".to_string());
    }
    if url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("同步服务地址不能包含账号、密码、查询参数或片段".to_string());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn authenticated_response_error(
    response: reqwest::blocking::Response,
    session: &SyncSession,
    entry: &keyring::Entry,
) -> String {
    if response.status() != reqwest::StatusCode::UNAUTHORIZED {
        return response_error(response);
    }
    let _guard = sync_auth_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    clear_rejected_session(entry, session)
}

// Caller holds SYNC_AUTH_LOCK, so a late failure cannot clear a newer login.
fn clear_rejected_session(entry: &keyring::Entry, session: &SyncSession) -> String {
    // A response from an older request must not log out a newer session.
    let clear_result = if read_session(entry).as_ref() == Some(session) {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error),
        }
    } else {
        Ok(())
    };
    let message = "同步登录已失效，请重新登录当前同步服务器（HTTP 401）";
    match clear_result {
        Ok(()) => message.to_string(),
        Err(error) => format!("{message}；清除过期登录状态失败: {error}"),
    }
}

fn session_from_payload(payload: &Value, mut session: SyncSession) -> Result<SyncSession, String> {
    session.token = payload
        .get("token")
        .or_else(|| payload.get("accessToken"))
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "同步服务没有返回访问令牌".to_string())?
        .to_string();
    session.refresh_token = payload
        .get("refreshToken")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "同步服务没有返回刷新令牌".to_string())?
        .to_string();
    if let Some(email) = payload.get("email").and_then(Value::as_str) {
        session.email = email.to_string();
    }
    Ok(session)
}

fn refresh_session(
    client: &Client,
    session: &mut SyncSession,
    entry: &keyring::Entry,
) -> Result<(), String> {
    // Coalesce concurrent 401s. Do not hold the auth lock during network I/O:
    // logout and a new login must remain able to replace the current session.
    let _refresh_guard = SYNC_REFRESH_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "同步令牌刷新锁已损坏".to_string())?;
    let current = read_session(entry)
        .filter(|current| current.id == session.id && current.endpoint == session.endpoint)
        .ok_or_else(|| "同步账号已变更或已退出，请重试".to_string())?;
    if current != *session {
        *session = current;
        return Ok(());
    }
    let response = client
        .post(format!("{}/auth/refresh", session.endpoint))
        .json(&json!({
            "accessToken": session.token,
            "refreshToken": session.refresh_token,
        }))
        .send()
        .map_err(|error| format!("刷新同步登录失败，已保留登录状态: {error}"))?;
    if !response.status().is_success() {
        return Err(authenticated_response_error(response, session, entry));
    }
    let payload = response
        .json::<Value>()
        .map_err(|error| format!("解析同步令牌刷新响应失败: {error}"))?;
    let refreshed = session_from_payload(&payload, session.clone())?;
    let credential = serde_json::to_string(&refreshed)
        .map_err(|error| format!("序列化同步登录状态失败: {error}"))?;
    let _auth_guard = sync_auth_lock()
        .lock()
        .map_err(|_| "同步登录状态锁已损坏".to_string())?;
    if read_session(entry).as_ref() != Some(session) {
        return Err("同步账号已变更或已退出，请重试".to_string());
    }
    entry
        .set_password(&credential)
        .map_err(|error| format!("保存刷新后的同步登录状态失败: {error}"))?;
    *session = refreshed;
    Ok(())
}

fn authenticated_request_with_entry<F>(
    client: &Client,
    session: &mut SyncSession,
    entry: &keyring::Entry,
    request: F,
) -> Result<reqwest::blocking::Response, String>
where
    F: Fn(&str) -> reqwest::blocking::RequestBuilder,
{
    let response = request(&session.token)
        .send()
        .map_err(|error| format!("同步服务请求失败: {error}"))?;
    if response.status() != reqwest::StatusCode::UNAUTHORIZED {
        return Ok(response);
    }
    drop(response);
    refresh_session(client, session, entry)?;
    let response = request(&session.token)
        .send()
        .map_err(|error| format!("重试同步服务请求失败: {error}"))?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err(authenticated_response_error(response, session, entry));
    }
    Ok(response)
}

fn authenticated_request<F>(
    client: &Client,
    session: &mut SyncSession,
    request: F,
) -> Result<reqwest::blocking::Response, String>
where
    F: Fn(&str) -> reqwest::blocking::RequestBuilder,
{
    authenticated_request_with_entry(
        client,
        session,
        &super::keyring_entry(TOKEN_ACCOUNT)?,
        request,
    )
}

fn sync_response_error(response: reqwest::blocking::Response, session: &SyncSession) -> String {
    match super::keyring_entry(TOKEN_ACCOUNT) {
        Ok(entry) => authenticated_response_error(response, session, &entry),
        Err(error) => format!("{}；{error}", response_error(response)),
    }
}

fn response_error(response: reqwest::blocking::Response) -> String {
    let status = response.status();
    let text = response.text().unwrap_or_default();
    let message = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .or_else(|| value.get("error"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| text.trim().to_string());
    if message.is_empty() {
        format!("同步服务请求失败（HTTP {}）", status.as_u16())
    } else {
        format!("同步服务请求失败（HTTP {}）：{message}", status.as_u16())
    }
}

fn request_client() -> Result<Client, String> {
    Client::builder()
        .user_agent("sshStar cloud sync")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|error| format!("初始化同步网络连接失败: {error}"))
}

fn unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn sync_state_path() -> Result<PathBuf, String> {
    Ok(sshstar_directory()?.join(SYNC_STATE_FILE))
}

fn load_sync_state() -> Result<PersistedSyncState, String> {
    let path = sync_state_path()?;
    match fs::read_to_string(path) {
        Ok(value) => {
            serde_json::from_str(&value).map_err(|error| format!("读取同步状态失败: {error}"))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(PersistedSyncState::default())
        }
        Err(error) => Err(format!("读取同步状态失败: {error}")),
    }
}

fn save_sync_state_unlocked(state: PersistedSyncState) -> Result<(), String> {
    let directory = sshstar_directory()?;
    fs::create_dir_all(&directory).map_err(|error| format!("创建同步状态目录失败: {error}"))?;
    let payload = serde_json::to_vec_pretty(&state)
        .map_err(|error| format!("序列化同步状态失败: {error}"))?;
    fs::write(directory.join(SYNC_STATE_FILE), payload)
        .map_err(|error| format!("保存同步状态失败: {error}"))
}

fn sync_state_lock() -> &'static Mutex<()> {
    SYNC_STATE_LOCK.get_or_init(|| Mutex::new(()))
}

fn scope_sync_state(state: PersistedSyncState, session: &SyncSession) -> PersistedSyncState {
    if state.endpoint.as_deref() == Some(&session.endpoint)
        && state.email.as_deref() == Some(&session.email)
    {
        state
    } else {
        PersistedSyncState {
            endpoint: Some(session.endpoint.clone()),
            email: Some(session.email.clone()),
            ..PersistedSyncState::default()
        }
    }
}

fn sync_state_for_session(session: &SyncSession) -> Result<PersistedSyncState, String> {
    let _guard = sync_state_lock()
        .lock()
        .map_err(|_| "同步状态锁已损坏".to_string())?;
    Ok(scope_sync_state(load_sync_state()?, session))
}

fn update_data_sync_state(session: &SyncSession, record: SyncRecord) -> Result<(), String> {
    let _guard = sync_state_lock()
        .lock()
        .map_err(|_| "同步状态锁已损坏".to_string())?;
    let mut state = scope_sync_state(load_sync_state()?, session);
    state.last_data_sync = Some(record);
    save_sync_state_unlocked(state)
}

fn update_key_sync_state(session: &SyncSession, record: KeySyncRecord) -> Result<(), String> {
    let _guard = sync_state_lock()
        .lock()
        .map_err(|_| "同步状态锁已损坏".to_string())?;
    let mut state = scope_sync_state(load_sync_state()?, session);
    state.last_key_sync = Some(record);
    save_sync_state_unlocked(state)
}

fn clear_sync_state(
    session: &SyncSession,
    clear_data: bool,
    clear_keys: bool,
) -> Result<(), String> {
    let _guard = sync_state_lock()
        .lock()
        .map_err(|_| "同步状态锁已损坏".to_string())?;
    let mut state = scope_sync_state(load_sync_state()?, session);
    if clear_data {
        state.last_data_sync = None;
    }
    if clear_keys {
        state.last_key_sync = None;
    }
    save_sync_state_unlocked(state)
}

fn summarize_snapshot(snapshot: &Value, encrypted_bytes: usize) -> SyncContentSummary {
    let array_len = |key: &str| {
        snapshot
            .get(key)
            .and_then(Value::as_array)
            .map_or(0, Vec::len)
    };
    SyncContentSummary {
        server_count: array_len("servers"),
        group_count: array_len("savedGroups"),
        conversation_count: array_len("aiConversations"),
        collapsed_group_count: array_len("collapsedGroups"),
        has_ai_config: snapshot
            .get("aiConfig")
            .is_some_and(|value| !value.is_null()),
        encrypted_bytes,
    }
}

fn emit_progress(
    app: &AppHandle,
    operation_id: &str,
    operation: &str,
    status: &str,
    phase: &str,
    progress: u8,
    message: &str,
) {
    let _ = app.emit(
        "cloud-sync-progress",
        SyncProgressEvent {
            operation_id: operation_id.to_string(),
            operation: operation.to_string(),
            status: status.to_string(),
            phase: phase.to_string(),
            progress,
            message: message.to_string(),
        },
    );
}

fn validate_key_passphrase(passphrase: &str) -> Result<(), String> {
    let length = passphrase.chars().count();
    if !(8..=256).contains(&length) {
        return Err("密钥同步口令长度必须为 8-256 位".to_string());
    }
    Ok(())
}

fn is_key_file_name(name: &str) -> bool {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return false;
    }
    let path = Path::new(name);
    path.components().count() == 1
        && path.file_name().and_then(|value| value.to_str()) == Some(name)
        && path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("key"))
}

pub(crate) fn managed_key_name<'a>(path: &'a Path, directory: &Path) -> Option<&'a str> {
    let name = path.file_name()?.to_str()?;
    (path.parent() == Some(directory) && is_key_file_name(name)).then_some(name)
}

fn list_sshstar_key_files(directory: &Path) -> Result<Vec<KeyFileInfo>, String> {
    if !directory.exists() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for entry in
        fs::read_dir(&directory).map_err(|error| format!("读取本地密钥目录失败: {error}"))?
    {
        let entry = entry.map_err(|error| format!("读取本地密钥条目失败: {error}"))?;
        let file_type = entry
            .file_type()
            .map_err(|error| format!("读取本地密钥类型失败: {error}"))?;
        if !file_type.is_file() {
            continue;
        }
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "本地密钥文件名必须是有效的 Unicode".to_string())?;
        if !is_key_file_name(&name) {
            continue;
        }
        let size = entry
            .metadata()
            .map_err(|error| format!("读取密钥文件 {name} 信息失败: {error}"))?
            .len();
        files.push(KeyFileInfo { name, size });
    }
    files.sort_by(|left, right| left.name.to_lowercase().cmp(&right.name.to_lowercase()));
    Ok(files)
}

fn server_key_references(servers: &[ServerKeyProfile]) -> Vec<ServerKeyReference> {
    let mut references = Vec::new();
    for server in servers {
        if server.auth_type.eq_ignore_ascii_case("key") {
            if let Some(path) = server
                .private_key_path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
            {
                references.push(ServerKeyReference {
                    server_id: server.id.clone(),
                    server_name: server.name.clone(),
                    jump_host: false,
                    source_path: PathBuf::from(path),
                });
            }
        }
        if let Some(jump_host) = server.jump_host.as_ref().filter(|jump| jump.enabled) {
            if jump_host.auth_type.eq_ignore_ascii_case("key") {
                if let Some(path) = jump_host
                    .private_key_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|path| !path.is_empty())
                {
                    references.push(ServerKeyReference {
                        server_id: server.id.clone(),
                        server_name: server.name.clone(),
                        jump_host: true,
                        source_path: PathBuf::from(path),
                    });
                }
            }
        }
    }
    references
}

fn key_reference_description(reference: &ServerKeyReference) -> String {
    let server_name = reference.server_name.trim();
    let server_name = if server_name.is_empty() {
        reference.server_id.as_str()
    } else {
        server_name
    };
    if reference.jump_host {
        format!("服务器“{server_name}”的跳板机私钥")
    } else {
        format!("服务器“{server_name}”的私钥")
    }
}

fn safe_key_label(value: &str) -> String {
    let mut label = String::new();
    let mut last_was_separator = false;
    for character in value.chars() {
        if label.len() >= 32 {
            break;
        }
        if character.is_ascii_alphanumeric() {
            label.push(character.to_ascii_lowercase());
            last_was_separator = false;
        } else if !last_was_separator && !label.is_empty() {
            label.push('-');
            last_was_separator = true;
        }
    }
    while label.ends_with('-') {
        label.pop();
    }
    if label.is_empty() {
        "server".to_string()
    } else {
        label
    }
}

fn server_key_file_name(reference: &ServerKeyReference) -> String {
    let role = if reference.jump_host {
        "jump"
    } else {
        "primary"
    };
    let hash = digest(
        &SHA256,
        format!("{}:{role}", reference.server_id).as_bytes(),
    );
    let mut short_hash = String::with_capacity(12);
    for byte in &hash.as_ref()[..6] {
        let _ = write!(short_hash, "{byte:02x}");
    }
    format!(
        "server-{}-{role}-{short_hash}.key",
        safe_key_label(&reference.server_name)
    )
}

fn unique_key_file_name(base: String, used_names: &mut HashSet<String>) -> String {
    if used_names.insert(base.to_lowercase()) {
        return base;
    }
    let stem = base.strip_suffix(".key").unwrap_or(&base);
    for suffix in 2_u32.. {
        let candidate = format!("{stem}-{suffix}.key");
        if used_names.insert(candidate.to_lowercase()) {
            return candidate;
        }
    }
    unreachable!("an unused key filename suffix must exist")
}

fn path_identity(path: &Path) -> String {
    let value = path.to_string_lossy().to_string();
    if cfg!(windows) {
        value.to_lowercase()
    } else {
        value
    }
}

fn collect_key_inventory(
    servers: &[ServerKeyProfile],
    strict_references: bool,
) -> Result<KeyInventory, String> {
    ensure_cloud_key()?;
    let directory = sshstar_directory()?;
    collect_key_inventory_in(&directory, servers, strict_references)
}

fn collect_key_inventory_in(
    directory: &Path,
    servers: &[ServerKeyProfile],
    strict_references: bool,
) -> Result<KeyInventory, String> {
    let mut used_names = HashSet::new();
    let mut files = Vec::new();
    for info in list_sshstar_key_files(directory)? {
        if info.name.eq_ignore_ascii_case(LOCAL_STORAGE_KEY_FILE) {
            continue;
        }
        let source_path = directory.join(&info.name);
        let canonical = fs::canonicalize(&source_path)
            .map_err(|error| format!("解析密钥文件 {} 路径失败: {error}", info.name))?;
        if !used_names.insert(info.name.to_lowercase()) {
            return Err(format!("本机存在仅大小写不同的密钥文件：{}", info.name));
        }
        files.push(KeyInventoryFile {
            info,
            source_path,
            source_identity: path_identity(&canonical),
            managed: true,
        });
    }

    let mut path_updates = Vec::new();
    let storage_key = fs::canonicalize(directory.join(LOCAL_STORAGE_KEY_FILE))
        .ok()
        .map(|path| path_identity(&path));
    for reference in server_key_references(servers) {
        let metadata = match fs::metadata(&reference.source_path) {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) if strict_references => {
                return Err(format!(
                    "{}不是普通文件：{}",
                    key_reference_description(&reference),
                    reference.source_path.display()
                ));
            }
            Ok(_) => continue,
            // A new device may already have the server profile but not its private key.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) if strict_references => {
                return Err(format!(
                    "无法读取{} {}：{error}",
                    key_reference_description(&reference),
                    reference.source_path.display()
                ));
            }
            Err(_) => continue,
        };
        let canonical = match fs::canonicalize(&reference.source_path) {
            Ok(path) => path,
            Err(error) if strict_references => {
                return Err(format!(
                    "无法解析{} {}：{error}",
                    key_reference_description(&reference),
                    reference.source_path.display()
                ));
            }
            Err(_) => continue,
        };
        let source_identity = path_identity(&canonical);
        if storage_key.as_ref() == Some(&source_identity) {
            if strict_references {
                return Err("设备本地存储密钥 sync.key 不能作为服务器私钥同步".to_string());
            }
            continue;
        }
        let name = if let Some(file) = files
            .iter()
            .find(|file| file.source_identity == source_identity)
        {
            file.info.name.clone()
        } else {
            let name = unique_key_file_name(server_key_file_name(&reference), &mut used_names);
            files.push(KeyInventoryFile {
                info: KeyFileInfo {
                    name: name.clone(),
                    size: metadata.len(),
                },
                source_path: reference.source_path.clone(),
                source_identity,
                managed: false,
            });
            name
        };
        path_updates.push(ServerKeyPathUpdate {
            server_id: reference.server_id,
            jump_host: reference.jump_host,
            private_key_path: directory.join(name).to_string_lossy().to_string(),
        });
    }
    files.sort_by(|left, right| {
        left.info
            .name
            .to_lowercase()
            .cmp(&right.info.name.to_lowercase())
    });
    Ok(KeyInventory {
        files,
        path_updates,
    })
}

fn list_local_key_files_sync(servers: &[ServerKeyProfile]) -> Result<Vec<KeyFileInfo>, String> {
    Ok(collect_key_inventory(servers, false)?
        .files
        .into_iter()
        .map(|file| file.info)
        .collect())
}

fn build_key_bundle(servers: &[ServerKeyProfile]) -> Result<PreparedKeyBundle, String> {
    let inventory = collect_key_inventory(servers, true)?;
    if inventory.files.is_empty() {
        return Err(
            "没有可同步的密钥；请添加 ~/.sshStar/*.key 或在服务器列表中配置私钥".to_string(),
        );
    }
    if inventory.files.len() > MAX_KEY_FILES {
        return Err(format!("密钥文件数量不能超过 {MAX_KEY_FILES} 个"));
    }
    let path_updates = inventory.path_updates;
    let server_paths = path_updates
        .iter()
        .filter_map(|update| {
            Path::new(&update.private_key_path)
                .file_name()
                .and_then(|name| name.to_str())
                .map(|file_name| KeyBundleServerPath {
                    server_id: update.server_id.clone(),
                    jump_host: update.jump_host,
                    file_name: file_name.to_string(),
                })
        })
        .collect();
    let mut total_bytes = 0_u64;
    let mut bundle_files = Vec::with_capacity(inventory.files.len());
    let mut managed_copies = Vec::new();
    for file in inventory.files {
        let bytes = fs::read(&file.source_path)
            .map_err(|error| format!("读取密钥文件 {} 失败: {error}", file.info.name))?;
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if size > MAX_KEY_FILE_BYTES {
            return Err(format!("密钥文件 {} 超过 2 MiB 限制", file.info.name));
        }
        total_bytes = total_bytes.saturating_add(size);
        if total_bytes > MAX_KEY_TOTAL_BYTES {
            return Err("密钥文件总大小超过 8 MiB 限制".to_string());
        }
        bundle_files.push(KeyBundleFile {
            name: file.info.name.clone(),
            content: BASE64_STANDARD.encode(&bytes),
        });
        if !file.managed {
            managed_copies.push((file.info.name.clone(), bytes));
        }
    }
    Ok(PreparedKeyBundle {
        bundle: KeyBundle {
            version: 1,
            created_at: unix_timestamp(),
            files: bundle_files,
            server_paths,
        },
        managed_copies,
    })
}

fn write_new_key(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("创建密钥文件 {} 失败: {error}", path.display()))?;
    if let Err(error) = file.write_all(bytes) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(format!("写入密钥文件 {} 失败: {error}", path.display()));
    }
    Ok(())
}

fn persist_synced_keys(
    directory: &Path,
    local: &KeyBundle,
    files: &[(String, Vec<u8>)],
) -> Result<(), String> {
    // Only the account's cloud.key can replace an existing file. Install it last.
    let mut replacement = None;
    for (name, bytes) in files {
        if !is_key_file_name(name) || name.eq_ignore_ascii_case(LOCAL_STORAGE_KEY_FILE) {
            return Err(format!("拒绝写入密钥文件：{name}"));
        }
        let destination = directory.join(name);
        if name == CLOUD_SYNC_KEY_FILE {
            replacement = Some(bytes);
        } else {
            write_new_key(&destination, bytes)?;
        }
    }
    if let Some(bytes) = replacement {
        let destination = directory.join(CLOUD_SYNC_KEY_FILE);
        let metadata = fs::symlink_metadata(&destination)
            .map_err(|error| format!("检查本机 cloud.key 失败: {error}"))?;
        if !metadata.is_file() {
            return Err("拒绝替换非普通文件 cloud.key".to_string());
        }
        let previous = fs::read(&destination)
            .map_err(|error| format!("读取本机 cloud.key 失败: {error}"))?;
        if local.cloud_key()?.content != BASE64_STANDARD.encode(&previous) {
            return Err("同步期间本机 cloud.key 已变化，请重新同步".to_string());
        }
        // The previous key may belong to another account. Never sync its backup.
        let id = uuid::Uuid::new_v4();
        let backup = directory.join(format!("cloud.key.{id}.bak"));
        let temporary = directory.join(format!(".cloud.key.{id}.tmp"));
        write_new_key(&backup, &previous)?;
        write_new_key(&temporary, bytes)?;
        if let Err(error) = fs::rename(&temporary, &destination) {
            let _ = fs::remove_file(temporary);
            return Err(format!("恢复 cloud.key 失败: {error}"));
        }
    }
    Ok(())
}

fn decode_key_bundle(raw: &[u8]) -> Result<(KeyBundle, Vec<(String, Vec<u8>)>), String> {
    let bundle: KeyBundle =
        serde_json::from_slice(raw).map_err(|error| format!("解析密钥备份内容失败: {error}"))?;
    if bundle.version != 1 {
        return Err("不支持的密钥备份内容版本".to_string());
    }
    if bundle.files.is_empty() || bundle.files.len() > MAX_KEY_FILES {
        return Err("密钥备份中的文件数量无效".to_string());
    }
    let mut names = HashSet::new();
    let mut total_bytes = 0_u64;
    let mut decoded = Vec::with_capacity(bundle.files.len());
    let mut normalized_files = Vec::with_capacity(bundle.files.len());
    for file in &bundle.files {
        if !is_key_file_name(&file.name) {
            return Err("密钥备份包含无效或重复的文件名".to_string());
        }
        if file.name.eq_ignore_ascii_case(LOCAL_STORAGE_KEY_FILE) {
            return Err("密钥备份不能包含设备本地存储密钥 sync.key".to_string());
        }
        let name = file.name.clone();
        if !names.insert(name.to_lowercase()) {
            return Err("密钥备份包含无效或重复的文件名".to_string());
        }
        let bytes = BASE64_STANDARD
            .decode(&file.content)
            .map_err(|error| format!("解析密钥文件 {name} 失败: {error}"))?;
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        if size > MAX_KEY_FILE_BYTES {
            return Err(format!("密钥文件 {name} 超过 2 MiB 限制"));
        }
        total_bytes = total_bytes.saturating_add(size);
        if total_bytes > MAX_KEY_TOTAL_BYTES {
            return Err("密钥备份总大小超过 8 MiB 限制".to_string());
        }
        normalized_files.push(KeyBundleFile {
            name: name.clone(),
            content: file.content.clone(),
        });
        decoded.push((name, bytes));
    }
    let server_paths_count = bundle.server_paths.len();
    let mut binding_keys = HashSet::new();
    let server_paths = bundle
        .server_paths
        .into_iter()
        .filter(|binding| {
            !binding.server_id.trim().is_empty()
                && is_key_file_name(&binding.file_name)
                && names.contains(&binding.file_name.to_lowercase())
                && binding_keys.insert((binding.server_id.to_lowercase(), binding.jump_host))
        })
        .collect::<Vec<_>>();
    if server_paths.len() != server_paths_count {
        return Err("密钥备份包含无效的服务器密钥绑定".to_string());
    }
    Ok((
        KeyBundle {
            version: bundle.version,
            created_at: bundle.created_at,
            files: normalized_files,
            server_paths,
        },
        decoded,
    ))
}

fn restored_key_path_updates(
    bundle: &KeyBundle,
    servers: &[ServerKeyProfile],
    directory: &Path,
) -> Vec<ServerKeyPathUpdate> {
    let available_files = bundle
        .files
        .iter()
        .map(|file| (file.name.to_lowercase(), file.name.as_str()))
        .collect::<HashMap<_, _>>();
    let bindings = bundle
        .server_paths
        .iter()
        .map(|binding| {
            (
                (binding.server_id.as_str(), binding.jump_host),
                binding.file_name.as_str(),
            )
        })
        .collect::<HashMap<_, _>>();
    let mut updates = Vec::new();
    for reference in server_key_references(servers) {
        let binding_key = (reference.server_id.as_str(), reference.jump_host);
        let current_name = reference
            .source_path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| available_files.get(&name.to_lowercase()).copied());
        // A profile can reach a second device before its new key backup.
        // Never replace its managed name with an older binding for this server.
        let file_name = if managed_key_name(&reference.source_path, directory).is_some() {
            current_name
        } else {
            let generated_name = server_key_file_name(&reference);
            bindings
                .get(&binding_key)
                .copied()
                .and_then(|name| available_files.get(&name.to_lowercase()).copied())
                .or(current_name)
                .or_else(|| available_files.get(&generated_name.to_lowercase()).copied())
        };
        let Some(file_name) = file_name else {
            continue;
        };
        updates.push(ServerKeyPathUpdate {
            server_id: reference.server_id,
            jump_host: reference.jump_host,
            private_key_path: directory.join(file_name).to_string_lossy().to_string(),
        });
    }
    updates
}

impl KeyBundle {
    fn cloud_key(&self) -> Result<&KeyBundleFile, String> {
        self.files
            .iter()
            .find(|file| file.name == CLOUD_SYNC_KEY_FILE)
            .ok_or_else(|| "密钥备份缺少 cloud.key".to_string())
    }

    fn same_contents(&self, other: &Self) -> bool {
        self.files.len() == other.files.len()
            && self.server_paths.len() == other.server_paths.len()
            && self.files.iter().all(|file| other.files.contains(file))
            && self
                .server_paths
                .iter()
                .all(|path| other.server_paths.contains(path))
    }
}

fn merge_key_bundles(local: &KeyBundle, remote: Option<&KeyBundle>) -> Result<KeyBundle, String> {
    let mut bundle = local.clone();
    let Some(remote) = remote else {
        return Ok(bundle);
    };
    // Only a decrypted account backup can supply the key for its application snapshot.
    for file in &remote.files {
        let name = file.name.to_lowercase();
        match bundle
            .files
            .iter_mut()
            .find(|entry| entry.name.to_lowercase() == name)
        {
            None => bundle.files.push(file.clone()),
            Some(entry) if *entry == *file => {}
            Some(entry) if entry.name == CLOUD_SYNC_KEY_FILE && file.name == CLOUD_SYNC_KEY_FILE => {
                entry.content.clone_from(&file.content);
            }
            Some(_) => {
                return Err(format!(
                    "本机与云端的密钥文件 {} 存在同名冲突，请先重命名本机文件再同步。两端文件均未覆盖。",
                    file.name
                ));
            }
        }
    }
    for path in &remote.server_paths {
        if !bundle.server_paths.iter().any(|local_path| {
            local_path.server_id.to_lowercase() == path.server_id.to_lowercase()
                && local_path.jump_host == path.jump_host
        }) {
            bundle.server_paths.push(path.clone());
        }
    }
    Ok(bundle)
}

fn key_bundle_file_infos(bundle: &KeyBundle) -> Result<Vec<KeyFileInfo>, String> {
    if bundle.files.is_empty() || bundle.files.len() > MAX_KEY_FILES {
        return Err("合并后的密钥文件数量无效".to_string());
    }
    let mut total_bytes = 0_u64;
    bundle
        .files
        .iter()
        .map(|file| {
            let size = BASE64_STANDARD
                .decode(&file.content)
                .map_err(|error| format!("解析密钥文件 {} 失败: {error}", file.name))?
                .len();
            let size = u64::try_from(size).unwrap_or(u64::MAX);
            if size > MAX_KEY_FILE_BYTES {
                return Err(format!("密钥文件 {} 超过 2 MiB 限制", file.name));
            }
            total_bytes = total_bytes.saturating_add(size);
            if total_bytes > MAX_KEY_TOTAL_BYTES {
                return Err("合并后的密钥文件总大小超过 8 MiB 限制".to_string());
            }
            Ok(KeyFileInfo {
                name: file.name.clone(),
                size,
            })
        })
        .collect()
}

fn auth_request(
    endpoint: String,
    path: &str,
    email: String,
    password: String,
) -> Result<SyncAuthResult, String> {
    let client = request_client()?;
    let response = client
        .post(format!("{endpoint}{path}"))
        .json(&json!({ "email": email, "password": password }))
        .send()
        .map_err(|error| format!("连接同步服务失败: {error}"))?;
    if !response.status().is_success() {
        return Err(response_error(response));
    }
    let payload = response
        .json::<Value>()
        .map_err(|error| format!("解析同步服务响应失败: {error}"))?;
    let session = session_from_payload(
        &payload,
        SyncSession {
            id: uuid::Uuid::new_v4().to_string(),
            endpoint,
            email,
            token: String::new(),
            refresh_token: String::new(),
        },
    )?;
    let email = session.email.clone();
    let credential = serde_json::to_string(&session)
        .map_err(|error| format!("序列化同步登录状态失败: {error}"))?;
    let _guard = sync_auth_lock()
        .lock()
        .map_err(|_| "同步登录状态锁已损坏".to_string())?;
    super::keyring_entry(TOKEN_ACCOUNT)?
        .set_password(&credential)
        .map_err(|error| format!("保存同步登录状态失败: {error}"))?;
    Ok(SyncAuthResult { email })
}

#[tauri::command]
pub async fn sync_register(
    endpoint: String,
    email: String,
    password: String,
) -> Result<SyncAuthResult, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    let email = email.trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err("请输入有效的邮箱地址".to_string());
    }
    if password.chars().count() < 8 {
        return Err("密码至少需要 8 位".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        auth_request(endpoint, "/auth/register", email, password)
    })
    .await
    .map_err(|error| format!("注册任务失败: {error}"))?
}

#[tauri::command]
pub async fn sync_login(
    endpoint: String,
    email: String,
    password: String,
) -> Result<SyncAuthResult, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    let email = email.trim().to_string();
    if email.is_empty() || password.is_empty() {
        return Err("请输入邮箱和密码".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        auth_request(endpoint, "/auth/login", email, password)
    })
    .await
    .map_err(|error| format!("登录任务失败: {error}"))?
}

#[tauri::command]
pub fn sync_status(endpoint: String) -> Result<SyncStatus, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    let session = current_session(&endpoint);
    let state = match &session {
        Some(session) => sync_state_for_session(session)?,
        None => PersistedSyncState::default(),
    };
    Ok(SyncStatus {
        authenticated: session.is_some(),
        email: session.map(|session| session.email),
        key_path: cloud_key_file_path()?,
        last_data_sync: state.last_data_sync,
        last_key_sync: state.last_key_sync,
    })
}

#[tauri::command]
pub fn sync_logout() -> Result<(), String> {
    let _guard = sync_auth_lock()
        .lock()
        .map_err(|_| "同步登录状态锁已损坏".to_string())?;
    for account in [TOKEN_ACCOUNT, EMAIL_ACCOUNT] {
        match super::keyring_entry(account)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(error) => return Err(format!("退出同步账号失败: {error}")),
        }
    }
    Ok(())
}

fn transform_private_key_path<F>(
    object: &mut serde_json::Map<String, Value>,
    transform: &F,
) -> Result<(), String>
where
    F: Fn(&str) -> Result<Option<String>, String>,
{
    let Some(path) = object.get("privateKeyPath").and_then(Value::as_str) else {
        return Ok(());
    };
    if let Some(path) = transform(path)? {
        object.insert("privateKeyPath".to_string(), Value::String(path));
    }
    Ok(())
}

fn transform_server_key_paths<F>(servers: &mut [Value], transform: F) -> Result<(), String>
where
    F: Fn(&str) -> Result<Option<String>, String>,
{
    for server in servers {
        let Some(object) = server.as_object_mut() else {
            continue;
        };
        transform_private_key_path(object, &transform)?;
        if let Some(jump_host) = object.get_mut("jumpHost").and_then(Value::as_object_mut) {
            transform_private_key_path(jump_host, &transform)?;
        }
    }
    Ok(())
}

pub(crate) fn make_server_key_paths_portable(
    servers: &mut [Value],
    directory: &Path,
) -> Result<(), String> {
    transform_server_key_paths(servers, |value| {
        Ok(managed_key_name(Path::new(value), directory)
            .map(|name| format!("{PORTABLE_KEY_PREFIX}{name}")))
    })
}

pub(crate) fn resolve_server_key_paths(
    servers: &mut [Value],
    directory: &Path,
    reject_invalid: bool,
) -> Result<(), String> {
    transform_server_key_paths(servers, |value| {
        let Some(name) = value.strip_prefix(PORTABLE_KEY_PREFIX) else {
            return Ok(None);
        };
        if !is_key_file_name(name) {
            // A mistyped local path must not prevent the entire workspace from opening.
            if !reject_invalid {
                return Ok(None);
            }
            return Err("数据包含无效的便携密钥路径".to_string());
        }
        Ok(Some(directory.join(name).to_string_lossy().to_string()))
    })
}

pub(crate) fn make_snapshot_key_paths_portable(
    mut snapshot: Value,
    directory: &Path,
) -> Result<Value, String> {
    if let Some(servers) = snapshot.get_mut("servers").and_then(Value::as_array_mut) {
        make_server_key_paths_portable(servers, directory)?;
    }
    Ok(snapshot)
}

pub(crate) fn resolve_snapshot_key_paths(
    mut snapshot: Value,
    directory: &Path,
) -> Result<Value, String> {
    // Server-list imports also accept a bare array or a data field.
    let rows = match &mut snapshot {
        Value::Array(rows) => Some(rows),
        Value::Object(object) => {
            let field = if object.get("servers").is_some_and(Value::is_array) {
                "servers"
            } else {
                "data"
            };
            object.get_mut(field).and_then(Value::as_array_mut)
        }
        _ => None,
    };
    if let Some(servers) = rows {
        resolve_server_key_paths(servers, directory, true)?;
    }
    Ok(snapshot)
}

fn hydrate_snapshot(mut snapshot: Value) -> Value {
    if let Some(servers) = snapshot.get_mut("servers").and_then(Value::as_array_mut) {
        for server in servers {
            let Some(object) = server.as_object_mut() else {
                continue;
            };
            let Some(id) = object.get("id").and_then(Value::as_str).map(str::to_string) else {
                continue;
            };
            if let Some(value) = super::read_secret(&format!("server:{id}:password")) {
                object.insert("password".to_string(), Value::String(value));
            }
            if let Some(value) = super::read_secret(&format!("server:{id}:passphrase")) {
                object.insert("passphrase".to_string(), Value::String(value));
            }
            if let Some(jump_host) = object.get_mut("jumpHost").and_then(Value::as_object_mut) {
                if let Some(value) = super::read_secret(&format!("server:{id}:jump:password")) {
                    jump_host.insert("password".to_string(), Value::String(value));
                }
                if let Some(value) = super::read_secret(&format!("server:{id}:jump:passphrase")) {
                    jump_host.insert("passphrase".to_string(), Value::String(value));
                }
            }
        }
    }
    if let Some(config) = snapshot.get_mut("aiConfig").and_then(Value::as_object_mut) {
        if let Some(providers) = config.get_mut("providers").and_then(Value::as_array_mut) {
            for provider in providers {
                if let Some(provider) = provider.as_object_mut() {
                    let account = super::ai_key_account(provider.get("id").and_then(Value::as_str));
                    if let Some(value) = super::read_secret(&account) {
                        provider.insert("apiKey".to_string(), Value::String(value));
                    }
                }
            }
        } else if let Some(value) = super::read_secret("ai:api-key") {
            config.insert("apiKey".to_string(), Value::String(value));
        }
    }
    snapshot
}

fn sync_revision(snapshot: &Value, field: &str, server_id: Option<&str>) -> Option<(u64, String)> {
    let metadata = snapshot.get("syncMeta")?.as_object()?;
    let revision = if let Some(server_id) = server_id {
        metadata
            .get("serverRevisions")?
            .as_object()?
            .get(server_id)?
    } else {
        metadata.get(field)?
    };
    Some((
        revision.get("clock")?.as_u64()?,
        revision.get("deviceId")?.as_str()?.to_string(),
    ))
}

fn revision_compare(
    left: Option<(u64, String)>,
    right: Option<(u64, String)>,
) -> std::cmp::Ordering {
    match (left, right) {
        (Some(left), Some(right)) => left.cmp(&right),
        (Some(_), None) => std::cmp::Ordering::Greater,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (None, None) => std::cmp::Ordering::Equal,
    }
}

fn snapshot_has_server_state(snapshot: &Value, server_id: &str) -> bool {
    snapshot
        .get("servers")
        .and_then(Value::as_array)
        .is_some_and(|servers| {
            servers
                .iter()
                .any(|server| server.get("id").and_then(Value::as_str) == Some(server_id))
        })
        || snapshot
            .get("deletedServerIds")
            .and_then(Value::as_array)
            .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(server_id)))
}

fn remote_server_state_wins(remote: &Value, local: &Value, server_id: &str) -> bool {
    if local.pointer("/syncMeta/pending/serverIds").and_then(Value::as_array)
        .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(server_id))) {
        return false;
    }
    if !snapshot_has_server_state(remote, server_id) {
        return false;
    }
    if !snapshot_has_server_state(local, server_id) {
        return true;
    }
    revision_compare(
        sync_revision(remote, "", Some(server_id)),
        sync_revision(local, "", Some(server_id)),
    ) != std::cmp::Ordering::Less
}

fn store_snapshot_secrets(snapshot: &Value, local_snapshot: &Value) -> Result<(), String> {
    let set_or_delete = |account: String, value: Option<&str>| -> Result<(), String> {
        let entry = super::keyring_entry(&account)?;
        if let Some(value) = value.filter(|value| !value.is_empty()) {
            entry
                .set_password(value)
                .map_err(|error| format!("保存同步凭据失败: {error}"))?;
        } else {
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(error) => return Err(format!("删除同步凭据失败: {error}")),
            }
        }
        Ok(())
    };
    if let Some(servers) = snapshot.get("servers").and_then(Value::as_array) {
        for server in servers {
            let Some(object) = server.as_object() else {
                continue;
            };
            let Some(id) = object.get("id").and_then(Value::as_str) else {
                continue;
            };
            if !remote_server_state_wins(snapshot, local_snapshot, id) {
                continue;
            }
            let jump_host = object.get("jumpHost").and_then(Value::as_object);
            set_or_delete(
                format!("server:{id}:password"),
                object.get("password").and_then(Value::as_str),
            )?;
            set_or_delete(
                format!("server:{id}:passphrase"),
                object.get("passphrase").and_then(Value::as_str),
            )?;
            set_or_delete(
                format!("server:{id}:jump:password"),
                jump_host
                    .and_then(|jump| jump.get("password"))
                    .and_then(Value::as_str),
            )?;
            set_or_delete(
                format!("server:{id}:jump:passphrase"),
                jump_host
                    .and_then(|jump| jump.get("passphrase"))
                    .and_then(Value::as_str),
            )?;
        }
    }
    if let Some(deleted_ids) = snapshot.get("deletedServerIds").and_then(Value::as_array) {
        for id in deleted_ids.iter().filter_map(Value::as_str) {
            if !remote_server_state_wins(snapshot, local_snapshot, id) {
                continue;
            }
            for suffix in ["password", "passphrase", "jump:password", "jump:passphrase"] {
                set_or_delete(format!("server:{id}:{suffix}"), None)?;
            }
        }
    }
    if local_snapshot.pointer("/syncMeta/pending/aiConfig").and_then(Value::as_bool) == Some(true) {
        return Ok(());
    }
    let remote_ai_wins = snapshot
        .get("aiConfig")
        .is_some_and(|value| !value.is_null())
        && (local_snapshot.get("aiConfig").is_none_or(Value::is_null)
            || revision_compare(
                sync_revision(snapshot, "aiConfigRevision", None),
                sync_revision(local_snapshot, "aiConfigRevision", None),
            ) != std::cmp::Ordering::Less);
    if !remote_ai_wins {
        return Ok(());
    }
    let config = snapshot.get("aiConfig").and_then(Value::as_object);
    if let Some(providers) = config.and_then(|config| config.get("providers")).and_then(Value::as_array) {
        for provider in providers {
            let Some(id) = provider.get("id").and_then(Value::as_str) else { continue; };
            set_or_delete(super::ai_key_account(Some(id)), provider.get("apiKey").and_then(Value::as_str))?;
        }
        if let Some(previous) = local_snapshot.get("aiConfig").and_then(|config| config.get("providers")).and_then(Value::as_array) {
            for provider in previous {
                if let Some(id) = provider.get("id").and_then(Value::as_str) {
                    if !providers.iter().any(|item| item.get("id").and_then(Value::as_str) == Some(id)) {
                        set_or_delete(super::ai_key_account(Some(id)), None)?;
                    }
                }
            }
        }
        return Ok(());
    }
    let api_key = snapshot
        .get("aiConfig")
        .and_then(Value::as_object)
        .and_then(|config| config.get("apiKey"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    set_or_delete("ai:api-key".to_string(), api_key)?;
    Ok(())
}

fn strip_snapshot_secrets(mut snapshot: Value) -> Value {
    if let Some(servers) = snapshot.get_mut("servers").and_then(Value::as_array_mut) {
        for server in servers {
            if let Some(object) = server.as_object_mut() {
                object.remove("password");
                object.remove("passphrase");
                if let Some(jump) = object.get_mut("jumpHost").and_then(Value::as_object_mut) {
                    jump.remove("password");
                    jump.remove("passphrase");
                }
            }
        }
    }
    if let Some(config) = snapshot.get_mut("aiConfig").and_then(Value::as_object_mut) {
        config.remove("apiKey");
        if let Some(providers) = config.get_mut("providers").and_then(Value::as_array_mut) {
            for provider in providers {
                if let Some(provider) = provider.as_object_mut() {
                    provider.remove("apiKey");
                }
            }
        }
    }
    snapshot
}

fn clear_snapshot_category(snapshot: &mut Value, scope: &str) -> Result<(), String> {
    let object = snapshot
        .as_object_mut()
        .ok_or_else(|| "云端应用快照格式无效".to_string())?;
    match scope {
        "servers" => {
            object.insert("servers".to_string(), Value::Array(Vec::new()));
            object.insert("deletedServerIds".to_string(), Value::Array(Vec::new()));
        }
        "groups" => {
            object.insert("savedGroups".to_string(), Value::Array(Vec::new()));
            object.insert("collapsedGroups".to_string(), Value::Array(Vec::new()));
        }
        "ai-config" => {
            object.insert("aiConfig".to_string(), Value::Null);
        }
        "conversations" => {
            object.insert("aiConversations".to_string(), Value::Array(Vec::new()));
            if let Some(meta) = object.get_mut("syncMeta").and_then(Value::as_object_mut) {
                meta.remove("deletedConversationIds");
            }
        }
        _ => return Err("不支持的云端数据清除范围".to_string()),
    }
    Ok(())
}

fn rewrite_cloud_snapshot_without(
    endpoint: &str,
    session: &mut SyncSession,
    scope: &str,
) -> Result<(), String> {
    let client = request_client()?;
    let response = authenticated_request(&client, session, |token| {
        client
            .get(format!("{endpoint}/sync/data"))
            .bearer_auth(token)
    })?;
    if response.status().as_u16() == 404 {
        return clear_sync_state(session, true, false);
    }
    if !response.status().is_success() {
        return Err(sync_response_error(response, &session));
    }
    let payload = response
        .json::<Value>()
        .map_err(|error| format!("解析云端应用快照失败: {error}"))?;
    let ciphertext = payload
        .get("ciphertext")
        .or_else(|| payload.get("data"))
        .and_then(Value::as_str)
        .ok_or_else(|| "同步服务没有返回密文".to_string())?;
    let expected_updated_at = payload.get("updatedAt").and_then(Value::as_u64);
    let mut snapshot = decrypt_cloud_json(ciphertext)?;
    clear_snapshot_category(&mut snapshot, scope)?;
    let summary_without_size = summarize_snapshot(&snapshot, 0);
    let encrypted = encrypt_cloud_json(&snapshot)?;
    let content = SyncContentSummary {
        encrypted_bytes: encrypted.len(),
        ..summary_without_size
    };
    let updated_at = unix_timestamp();
    let response = authenticated_request(&client, session, |token| {
        client
            .put(format!("{endpoint}/sync/data"))
            .bearer_auth(token)
            .json(&json!({
                "ciphertext": encrypted,
                "updatedAt": updated_at,
                "expectedUpdatedAt": expected_updated_at,
                "clearConversations": scope == "conversations",
            }))
    })?;
    if !response.status().is_success() {
        return Err(sync_response_error(response, &session));
    }
    update_data_sync_state(
        &session,
        SyncRecord {
            direction: "upload".to_string(),
            completed_at: unix_timestamp(),
            remote_updated_at: Some(updated_at),
            content,
        },
    )
}

fn clear_cloud_data(endpoint: String, scope: String) -> Result<(), String> {
    let mut session = require_session(&endpoint)?;
    if matches!(
        scope.as_str(),
        "servers" | "groups" | "ai-config" | "conversations"
    ) {
        return rewrite_cloud_snapshot_without(&endpoint, &mut session, &scope);
    }
    let (path, clear_data, clear_keys) = match scope.as_str() {
        "keys" => ("/sync/keys", false, true),
        "all" => ("/sync", true, true),
        _ => return Err("不支持的云端数据清除范围".to_string()),
    };
    let client = request_client()?;
    let response = authenticated_request(&client, &mut session, |token| {
        client
            .delete(format!("{endpoint}{path}"))
            .bearer_auth(token)
    })?;
    if !response.status().is_success() {
        return Err(sync_response_error(response, &session));
    }
    clear_sync_state(&session, clear_data, clear_keys)
}

#[tauri::command]
pub async fn sync_clear_cloud_data(endpoint: String, scope: String) -> Result<SyncStatus, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    tauri::async_runtime::spawn_blocking(move || {
        clear_cloud_data(endpoint.clone(), scope)?;
        sync_status(endpoint)
    })
    .await
    .map_err(|error| format!("清除云端数据任务失败: {error}"))?
}

fn push_sync(
    app: AppHandle,
    operation_id: String,
    endpoint: String,
    snapshot: Value,
    expected_updated_at: Option<u64>,
    session_id: String,
) -> Result<Option<u64>, String> {
    emit_progress(
        &app,
        &operation_id,
        "push",
        "running",
        "preparing",
        12,
        "正在整理应用数据",
    );
    let mut session = conversations::checked_session(&endpoint, &session_id)?;
    let client = request_client()?;
    let snapshot =
        make_snapshot_key_paths_portable(hydrate_snapshot(snapshot), &sshstar_directory()?)?;
    let summary_without_size = summarize_snapshot(&snapshot, 0);
    emit_progress(
        &app,
        &operation_id,
        "push",
        "running",
        "encrypting",
        38,
        "正在加密应用快照",
    );
    let encrypted = encrypt_cloud_json(&snapshot)?;
    let content = SyncContentSummary {
        encrypted_bytes: encrypted.len(),
        ..summary_without_size
    };
    emit_progress(
        &app,
        &operation_id,
        "push",
        "running",
        "uploading",
        68,
        "正在上传加密快照",
    );
    let updated_at = unix_timestamp();
    let response = authenticated_request(&client, &mut session, |token| {
        client
            .put(format!("{endpoint}/sync/data"))
            .bearer_auth(token)
            .json(&json!({
                "ciphertext": encrypted,
                "updatedAt": updated_at,
                "expectedUpdatedAt": expected_updated_at,
            }))
    })?;
    if response.status().as_u16() == 409 {
        emit_progress(
            &app,
            &operation_id,
            "push",
            "running",
            "conflict",
            82,
            "检测到其他设备的新版本，正在重新合并",
        );
        Ok(None)
    } else if response.status().is_success() {
        conversations::checked_session(&endpoint, &session.id)?;
        let updated_at = response.headers().get("x-sshstar-current-version")
            .and_then(|header| header.to_str().ok()?.parse::<u64>().ok())
            .unwrap_or(updated_at);
        update_data_sync_state(
            &session,
            SyncRecord {
                direction: "upload".to_string(),
                completed_at: unix_timestamp(),
                remote_updated_at: Some(updated_at),
                content,
            },
        )?;
        emit_progress(
            &app,
            &operation_id,
            "push",
            "success",
            "completed",
            100,
            "应用数据已同步",
        );
        Ok(Some(updated_at))
    } else {
        Err(sync_response_error(response, &session))
    }
}

fn pull_sync(
    app: AppHandle,
    operation_id: String,
    endpoint: String,
    local_snapshot: Value,
    session_id: String,
) -> Result<SyncPullResult, String> {
    emit_progress(
        &app,
        &operation_id,
        "pull",
        "running",
        "connecting",
        12,
        "正在连接同步服务",
    );
    let mut session = conversations::checked_session(&endpoint, &session_id)?;
    let client = request_client()?;
    emit_progress(
        &app,
        &operation_id,
        "pull",
        "running",
        "downloading",
        38,
        "正在下载加密快照",
    );
    let response = authenticated_request(&client, &mut session, |token| {
        client
            .get(format!("{endpoint}/sync/data"))
            .bearer_auth(token)
    })?;
    if response.status().as_u16() == 404 {
        emit_progress(
            &app,
            &operation_id,
            "pull",
            "success",
            "completed",
            100,
            "云端暂无应用快照，保留当前设备数据",
        );
        return Ok(SyncPullResult {
            snapshot: None,
            updated_at: None,
        });
    }
    if !response.status().is_success() {
        return Err(sync_response_error(response, &session));
    }
    let payload = response
        .json::<Value>()
        .map_err(|error| format!("解析同步数据响应失败: {error}"))?;
    let ciphertext = payload
        .get("ciphertext")
        .or_else(|| payload.get("data"))
        .and_then(Value::as_str)
        .ok_or_else(|| "同步服务没有返回密文".to_string())?;
    let remote_updated_at = payload.get("updatedAt").and_then(Value::as_u64);
    emit_progress(
        &app,
        &operation_id,
        "pull",
        "running",
        "decrypting",
        66,
        "正在解密并校验快照",
    );
    let snapshot =
        resolve_snapshot_key_paths(decrypt_cloud_json(ciphertext)?, &sshstar_directory()?)?;
    let content = summarize_snapshot(&snapshot, ciphertext.len());
    emit_progress(
        &app,
        &operation_id,
        "pull",
        "running",
        "applying",
        86,
        "正在应用已同步内容",
    );
    conversations::checked_session(&endpoint, &session.id)?;
    store_snapshot_secrets(&snapshot, &local_snapshot)?;
    update_data_sync_state(
        &session,
        SyncRecord {
            direction: "download".to_string(),
            completed_at: unix_timestamp(),
            remote_updated_at,
            content,
        },
    )?;
    emit_progress(
        &app,
        &operation_id,
        "pull",
        "success",
        "completed",
        100,
        "应用数据已同步",
    );
    Ok(SyncPullResult {
        snapshot: Some(strip_snapshot_secrets(snapshot)),
        updated_at: remote_updated_at,
    })
}

#[tauri::command]
pub async fn sync_push(
    app: AppHandle,
    endpoint: String,
    snapshot: Value,
    operation_id: String,
    expected_updated_at: Option<u64>,
    session_id: String,
) -> Result<Option<u64>, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    let operation_id_for_task = operation_id.clone();
    let app_for_task = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        push_sync(
            app_for_task,
            operation_id_for_task,
            endpoint,
            snapshot,
            expected_updated_at,
            session_id,
        )
    })
    .await
    .map_err(|error| format!("上传同步任务失败: {error}"))?;
    if let Err(error) = &result {
        emit_progress(&app, &operation_id, "push", "error", "failed", 0, error);
    }
    result
}

#[tauri::command]
pub async fn sync_pull(
    app: AppHandle,
    endpoint: String,
    operation_id: String,
    local_snapshot: Value,
    session_id: String,
) -> Result<SyncPullResult, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    let operation_id_for_task = operation_id.clone();
    let app_for_task = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        pull_sync(
            app_for_task,
            operation_id_for_task,
            endpoint,
            local_snapshot,
            session_id,
        )
    })
    .await
    .map_err(|error| format!("下载同步任务失败: {error}"))?;
    if let Err(error) = &result {
        emit_progress(&app, &operation_id, "pull", "error", "failed", 0, error);
    }
    result
}

#[tauri::command]
pub fn sync_list_key_files(servers: Vec<ServerKeyProfile>) -> Result<Vec<KeyFileInfo>, String> {
    list_local_key_files_sync(&servers)
}

fn verify_account_key(
    client: &Client,
    session: &mut SyncSession,
    key: &KeyBundleFile,
) -> Result<(), String> {
    let bytes = BASE64_STANDARD
        .decode(&key.content)
        .map_err(|error| format!("解析 cloud.key 失败: {error}"))?;
    let url = format!("{}/sync/data", session.endpoint);
    let response = authenticated_request(client, session, |token| {
        client.get(&url).bearer_auth(token)
    })?;
    if response.status().as_u16() == 404 {
        return verify_cloud_key(&bytes, None);
    }
    if !response.status().is_success() {
        return Err(sync_response_error(response, session));
    }
    let payload = response
        .json::<Value>()
        .map_err(|error| format!("解析同步数据响应失败: {error}"))?;
    let ciphertext = payload
        .get("ciphertext")
        .or_else(|| payload.get("data"))
        .and_then(Value::as_str)
        .ok_or_else(|| "同步服务没有返回密文".to_string())?;
    verify_cloud_key(&bytes, Some(ciphertext))
}

fn sync_key_files(
    app: AppHandle,
    operation_id: String,
    endpoint: String,
    passphrase: String,
    servers: Vec<ServerKeyProfile>,
) -> Result<KeySyncResult, String> {
    let progress = |phase: &str, percent: u8, message: &str| {
        emit_progress(
            &app, &operation_id, "keys-sync", "running", phase, percent, message,
        );
    };
    progress("collecting", 12, "正在整理本地密钥文件");
    let mut session = require_session(&endpoint)?;
    let prepared = build_key_bundle(&servers)?;
    let local = &prepared.bundle;
    let client = request_client()?;
    let directory = sshstar_directory()?;
    for _ in 0..4 {
        progress("downloading", 26, "正在读取云端密钥");
        let response = authenticated_request(&client, &mut session, |token| {
            client.get(format!("{endpoint}/sync/keys")).bearer_auth(token)
        })?;
        let (remote, mut downloads, expected_updated_at) = if response.status().as_u16() == 404 {
            (None, Vec::new(), None)
        } else if response.status().is_success() {
            let payload = response
                .json::<Value>()
                .map_err(|error| format!("解析云端密钥备份失败: {error}"))?;
            let ciphertext = payload
                .get("ciphertext")
                .and_then(Value::as_str)
                .ok_or_else(|| "同步服务没有返回密钥备份密文".to_string())?;
            let version = payload
                .get("updatedAt")
                .and_then(Value::as_u64)
                .ok_or_else(|| "同步服务没有返回密钥备份版本".to_string())?;
            progress("decrypting", 40, "正在解密并校验密钥");
            let plaintext = decrypt_with_passphrase(ciphertext, &passphrase)?;
            let (bundle, files) = decode_key_bundle(&plaintext)?;
            (Some(bundle), files, Some(version))
        } else {
            return Err(sync_response_error(response, &session));
        };

        let mut bundle = merge_key_bundles(local, remote.as_ref())?;
        let files = key_bundle_file_infos(&bundle)?;
        let local_key = local.cloud_key()?;
        if remote.as_ref().and_then(|backup| backup.cloud_key().ok()) != Some(local_key) {
            // Also check the first backup: another device may have already uploaded data.
            verify_account_key(&client, &mut session, bundle.cloud_key()?)?;
        }
        let replacing_cloud_key = bundle.cloud_key()? != local_key;
        downloads.retain(|(name, _)| {
            (name == CLOUD_SYNC_KEY_FILE && replacing_cloud_key)
                || !local.files.iter().any(|file| file.name == *name)
        });
        let restored_count = downloads.len();
        let needs_upload = !remote
            .as_ref()
            .is_some_and(|backup| bundle.same_contents(backup));
        if needs_upload {
            bundle.created_at =
                unix_timestamp().max(expected_updated_at.unwrap_or(0).saturating_add(1));
            progress("encrypting", 55, "正在加密合并后的密钥");
            let plaintext = serde_json::to_vec(&bundle)
                .map_err(|error| format!("序列化密钥备份失败: {error}"))?;
            let ciphertext = encrypt_with_passphrase(&plaintext, &passphrase)?;
            progress("uploading", 72, "正在上传加密后的密钥");
            let response = authenticated_request(&client, &mut session, |token| {
                client
                    .put(format!("{endpoint}/sync/keys"))
                    .bearer_auth(token)
                    .json(&json!({
                        "ciphertext": ciphertext,
                        "updatedAt": bundle.created_at,
                        "expectedUpdatedAt": expected_updated_at,
                    }))
            })?;
            if response.status().as_u16() == 409 {
                continue;
            }
            if !response.status().is_success() {
                return Err(sync_response_error(response, &session));
            }
        } else if let Some(version) = expected_updated_at {
            bundle.created_at = version;
        }

        progress("restoring", 90, "正在保存本机缺少的密钥");
        downloads.extend(prepared.managed_copies);
        persist_synced_keys(&directory, local, &downloads)?;
        let path_updates = restored_key_path_updates(&bundle, &servers, &directory);
        let missing_count = server_key_references(&servers)
            .len()
            .saturating_sub(path_updates.len());
        update_key_sync_state(
            &session,
            KeySyncRecord {
                direction: "sync".to_string(),
                completed_at: unix_timestamp(),
                updated_at: bundle.created_at,
                file_count: files.len(),
                total_bytes: files.iter().map(|file| file.size).sum(),
            },
        )?;
        emit_progress(
            &app,
            &operation_id,
            "keys-sync",
            "success",
            "completed",
            100,
            "密钥已同步",
        );
        return Ok(KeySyncResult {
            files,
            updated_at: bundle.created_at,
            path_updates,
            restored_count,
            missing_count,
        });
    }
    Err("云端密钥持续被其他设备更新，请稍后重试".to_string())
}

#[tauri::command]
pub async fn sync_keys(
    app: AppHandle,
    endpoint: String,
    passphrase: String,
    servers: Vec<ServerKeyProfile>,
    operation_id: String,
) -> Result<KeySyncResult, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    validate_key_passphrase(&passphrase)?;
    let operation_id_for_task = operation_id.clone();
    let app_for_task = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        sync_key_files(
            app_for_task,
            operation_id_for_task,
            endpoint,
            passphrase,
            servers,
        )
    })
    .await
    .map_err(|error| format!("密钥同步任务失败: {error}"))?;
    if let Err(error) = &result {
        emit_progress(
            &app,
            &operation_id,
            "keys-sync",
            "error",
            "failed",
            0,
            error,
        );
    }
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn provider_keys_sync_independently_and_removed_provider_keys_are_deleted() {
        let first = format!("provider-test-{}", uuid::Uuid::new_v4());
        let second = format!("provider-test-{}", uuid::Uuid::new_v4());
        struct Cleanup(Vec<String>);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                for account in &self.0 {
                    if let Ok(entry) = crate::keyring_entry(account) {
                        entry.delete_credential().ok();
                    }
                }
            }
        }
        let accounts = vec![crate::ai_key_account(Some(&first)), crate::ai_key_account(Some(&second))];
        let _cleanup = Cleanup(accounts.clone());
        let snapshot = serde_json::json!({"aiConfig": {"providers": [
            {"id": first, "apiKey": "first-key"}, {"id": second, "apiKey": "second-key"}
        ]}});
        super::store_snapshot_secrets(&snapshot, &serde_json::json!({})).unwrap();
        let hydrated = super::hydrate_snapshot(super::strip_snapshot_secrets(snapshot.clone()));
        assert_eq!(hydrated["aiConfig"]["providers"][0]["apiKey"], "first-key");
        assert_eq!(hydrated["aiConfig"]["providers"][1]["apiKey"], "second-key");
        let next = serde_json::json!({"aiConfig": {"providers": [{"id": second, "apiKey": "updated-key"}]}});
        super::store_snapshot_secrets(&next, &snapshot).unwrap();
        assert!(crate::read_secret(&accounts[0]).is_none());
        assert_eq!(crate::read_secret(&accounts[1]).as_deref(), Some("updated-key"));
    }

    #[test]
    fn downloaded_provider_keys_are_stripped_from_local_snapshots() {
        let snapshot = super::strip_snapshot_secrets(serde_json::json!({"aiConfig": {
            "apiKey": "active-key", "selectedProviderId": "first", "providers": [
                {"id": "first", "apiKey": "first-key"}, {"id": "second", "apiKey": "second-key"}
            ]
        }}));
        let config = &snapshot["aiConfig"];
        assert!(config.get("apiKey").is_none());
        assert_eq!(config["selectedProviderId"], "first");
        assert!(config["providers"].as_array().unwrap().iter().all(|provider| provider.get("apiKey").is_none()));
    }
    use serde_json::json;
    use std::path::{Path, PathBuf};

    fn test_session(endpoint: &str) -> super::SyncSession {
        super::SyncSession {
            id: uuid::Uuid::new_v4().to_string(),
            endpoint: super::normalize_endpoint(endpoint).unwrap(),
            email: "user@example.com".to_string(),
            token: "test-token".to_string(),
            refresh_token: "test-refresh-token".to_string(),
        }
    }

    fn mock_entry(session: &super::SyncSession) -> keyring::Entry {
        let entry =
            keyring::Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
        entry
            .set_password(&serde_json::to_string(session).unwrap())
            .unwrap();
        entry
    }

    fn error_response(status: u16) -> reqwest::blocking::Response {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            while !request.windows(4).any(|value| value == b"\r\n\r\n") {
                let size = stream.read(&mut buffer).unwrap();
                assert!(size > 0);
                request.extend_from_slice(&buffer[..size]);
            }
            write!(
                stream,
                "HTTP/1.1 {status} Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
        });
        let response = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap()
            .get(format!("http://{address}/sync/data"))
            .send()
            .unwrap();
        server.join().unwrap();
        response
    }

    fn auth_server_with_hook(
        responses: Vec<(u16, serde_json::Value)>,
        mut on_request: impl FnMut(usize) + Send + 'static,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (index, (status, payload)) in responses.into_iter().enumerate() {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                loop {
                    let size = stream.read(&mut buffer).unwrap();
                    assert!(size > 0);
                    request.extend_from_slice(&buffer[..size]);
                    if let Some(end) = request.windows(4).position(|value| value == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                }
                requests.push(String::from_utf8(request).unwrap());
                on_request(index);
                let body = if status == 204 {
                    String::new()
                } else {
                    payload.to_string()
                };
                write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
            requests
        });
        (endpoint, server)
    }

    fn auth_server(
        responses: Vec<(u16, serde_json::Value)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        auth_server_with_hook(responses, |_| {})
    }

    fn test_client() -> reqwest::blocking::Client {
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .unwrap()
    }

    fn refreshed_payload() -> serde_json::Value {
        json!({ "token": "new-access-token", "refreshToken": "test-refresh-token", "email": "user@example.com" })
    }

    #[test]
    fn expired_access_is_refreshed_and_all_sync_requests_retry_with_the_same_body() {
        for (method, path) in [
            (reqwest::Method::GET, "/sync/data"),
            (reqwest::Method::PUT, "/sync/data"),
            (reqwest::Method::GET, "/sync/keys"),
            (reqwest::Method::PUT, "/sync/keys"),
            (reqwest::Method::DELETE, "/sync"),
            (reqwest::Method::DELETE, "/sync/data"),
            (reqwest::Method::DELETE, "/sync/keys"),
        ] {
            let (endpoint, server) = auth_server(vec![
                (401, json!({})),
                (200, refreshed_payload()),
                (204, json!({})),
            ]);
            let mut session = test_session(&endpoint);
            let entry = mock_entry(&session);
            let client = test_client();
            let body =
                json!({ "ciphertext": "encrypted", "expectedUpdatedAt": 123, "updatedAt": 124 });
            let response =
                super::authenticated_request_with_entry(&client, &mut session, &entry, |token| {
                    let request = client
                        .request(method.clone(), format!("{endpoint}{path}"))
                        .bearer_auth(token);
                    if method == reqwest::Method::PUT {
                        request.json(&body)
                    } else {
                        request
                    }
                })
                .unwrap();
            assert_eq!(response.status().as_u16(), 204);
            assert_eq!(session.token, "new-access-token");
            assert!(super::read_session(&entry).as_ref() == Some(&session));
            let requests = server.join().unwrap();
            assert!(requests[0].starts_with(&format!("{method} {path} ")));
            assert!(requests[0]
                .to_lowercase()
                .contains("authorization: bearer test-token\r\n"));
            assert!(requests[1].starts_with("POST /auth/refresh "));
            let refresh_body: serde_json::Value =
                serde_json::from_str(requests[1].split_once("\r\n\r\n").unwrap().1).unwrap();
            assert_eq!(
                refresh_body,
                json!({ "accessToken": "test-token", "refreshToken": "test-refresh-token" })
            );
            assert!(requests[2]
                .to_lowercase()
                .contains("authorization: bearer new-access-token\r\n"));
            assert_eq!(
                requests[0].split_once("\r\n\r\n").unwrap().1,
                requests[2].split_once("\r\n\r\n").unwrap().1
            );
        }
    }

    #[test]
    fn transient_or_malformed_refresh_responses_preserve_both_tokens() {
        for (status, payload) in [
            (500, json!({})),
            (429, json!({})),
            (404, json!({})),
            (200, json!({ "token": "incomplete" })),
        ] {
            let (endpoint, server) = auth_server(vec![(401, json!({})), (status, payload)]);
            let mut session = test_session(&endpoint);
            let original = session.clone();
            let entry = mock_entry(&session);
            let client = test_client();
            assert!(super::authenticated_request_with_entry(
                &client,
                &mut session,
                &entry,
                |token| {
                    client
                        .get(format!("{endpoint}/sync/data"))
                        .bearer_auth(token)
                }
            )
            .is_err());
            assert!(session == original);
            assert!(super::read_session(&entry).as_ref() == Some(&original));
            assert_eq!(server.join().unwrap().len(), 2);
        }
    }

    #[test]
    fn refresh_network_failure_preserves_the_login() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let mut session = test_session(&endpoint);
        let original = session.clone();
        let entry = mock_entry(&session);
        assert!(super::refresh_session(&test_client(), &mut session, &entry).is_err());
        assert!(super::read_session(&entry).as_ref() == Some(&original));
    }

    #[test]
    fn rejected_refresh_or_rejected_retry_clears_only_the_current_login() {
        for responses in [
            vec![(401, json!({})), (401, json!({}))],
            vec![
                (401, json!({})),
                (200, refreshed_payload()),
                (401, json!({})),
            ],
        ] {
            let count = responses.len();
            let (endpoint, server) = auth_server(responses);
            let mut session = test_session(&endpoint);
            let entry = mock_entry(&session);
            let client = test_client();
            let error =
                super::authenticated_request_with_entry(&client, &mut session, &entry, |token| {
                    client
                        .get(format!("{endpoint}/sync/data"))
                        .bearer_auth(token)
                })
                .err()
                .unwrap();
            assert!(error.contains("重新登录"));
            assert!(super::read_session(&entry).is_none());
            assert_eq!(server.join().unwrap().len(), count);
        }
    }

    #[test]
    fn another_requests_completed_refresh_is_reused_without_refreshing_again() {
        let (endpoint, server) = auth_server(vec![(401, json!({})), (204, json!({}))]);
        let mut session = test_session(&endpoint);
        let mut refreshed = session.clone();
        refreshed.token = "already-refreshed".to_string();
        let entry = mock_entry(&refreshed);
        let client = test_client();
        let response =
            super::authenticated_request_with_entry(&client, &mut session, &entry, |token| {
                client
                    .get(format!("{endpoint}/sync/data"))
                    .bearer_auth(token)
            })
            .unwrap();
        assert_eq!(response.status().as_u16(), 204);
        assert_eq!(session.token, "already-refreshed");
        let requests = server.join().unwrap();
        assert!(requests
            .iter()
            .all(|request| !request.starts_with("POST /auth/refresh ")));
        assert!(requests[1]
            .to_lowercase()
            .contains("authorization: bearer already-refreshed\r\n"));
    }

    #[test]
    fn refresh_in_flight_cannot_restore_a_logout_or_overwrite_a_new_login() {
        for logout in [true, false] {
            for status in [200, 401] {
                let initial = test_session("http://placeholder.example");
                let entry = std::sync::Arc::new(mock_entry(&initial));
                let entry_for_server = entry.clone();
                let replacement = test_session("https://new.example.com");
                let replacement_for_server = replacement.clone();
                let (endpoint, server) = auth_server_with_hook(
                    vec![(401, json!({})), (status, refreshed_payload())],
                    move |index| {
                        if index == 1 {
                            let _guard = super::sync_auth_lock().lock().unwrap();
                            if logout {
                                entry_for_server.delete_credential().unwrap();
                            } else {
                                entry_for_server
                                    .set_password(
                                        &serde_json::to_string(&replacement_for_server).unwrap(),
                                    )
                                    .unwrap();
                            }
                        }
                    },
                );
                let mut session = test_session(&endpoint);
                entry
                    .set_password(&serde_json::to_string(&session).unwrap())
                    .unwrap();
                let client = test_client();
                assert!(super::authenticated_request_with_entry(
                    &client,
                    &mut session,
                    &entry,
                    |token| {
                        client
                            .get(format!("{endpoint}/sync/data"))
                            .bearer_auth(token)
                    }
                )
                .is_err());
                if logout {
                    assert!(super::read_session(&entry).is_none());
                } else {
                    assert!(super::read_session(&entry).as_ref() == Some(&replacement));
                }
                assert_eq!(server.join().unwrap().len(), 2);
            }
        }
    }

    #[test]
    fn login_credentials_are_bound_to_the_issuing_server() {
        let session = test_session(" https://SYNC.example.com:443/api/ ");
        let entry = mock_entry(&session);
        assert!(super::session_for_endpoint(
            super::read_session(&entry),
            "https://sync.example.com/api"
        )
        .is_some());
        for endpoint in [
            "https://other.example.com/api",
            "http://sync.example.com/api",
            "https://sync.example.com:8443/api",
            "https://sync.example.com/other",
        ] {
            assert!(
                super::session_for_endpoint(super::read_session(&entry), endpoint).is_none(),
                "accepted {endpoint}"
            );
        }
        // Selecting another endpoint does not destroy a still-valid login.
        assert!(super::read_session(&entry).as_ref() == Some(&session));
    }

    #[test]
    fn legacy_and_incomplete_credentials_require_a_fresh_login() {
        let mut session = test_session("https://sync.example.com");
        let entry = mock_entry(&session);
        for value in ["legacy.jwt.token", "{}", r#"{"token":"legacy-token"}"#] {
            entry.set_password(value).unwrap();
            assert!(super::read_session(&entry).is_none());
        }
        session.token = " ".to_string();
        entry
            .set_password(&serde_json::to_string(&session).unwrap())
            .unwrap();
        assert!(super::read_session(&entry).is_none());
    }

    #[test]
    fn unauthorized_response_clears_the_rejected_login_and_allows_reauthentication() {
        let session = test_session("https://sync.example.com");
        let entry = mock_entry(&session);
        let error = super::authenticated_response_error(error_response(401), &session, &entry);
        assert!(error.contains("重新登录当前同步服务器"));
        assert!(super::read_session(&entry).is_none());
        let next_session = test_session("https://sync.example.com");
        entry
            .set_password(&serde_json::to_string(&next_session).unwrap())
            .unwrap();
        assert!(
            super::session_for_endpoint(super::read_session(&entry), &next_session.endpoint)
                .is_some()
        );
    }

    #[test]
    fn late_unauthorized_responses_do_not_clear_a_newer_login() {
        let rejected = test_session("https://sync.example.com");
        // Include re-login to the same server, even if it issues the same JWT.
        for endpoint in ["https://sync.example.com", "https://other.example.com"] {
            let current = test_session(endpoint);
            let entry = mock_entry(&current);
            super::authenticated_response_error(error_response(401), &rejected, &entry);
            assert!(super::read_session(&entry).as_ref() == Some(&current));
        }
    }

    #[test]
    fn other_http_failures_preserve_the_login() {
        let session = test_session("https://sync.example.com");
        let entry = mock_entry(&session);
        for status in [403, 500] {
            let error =
                super::authenticated_response_error(error_response(status), &session, &entry);
            assert!(error.contains(&format!("HTTP {status}")));
            assert!(super::read_session(&entry).as_ref() == Some(&session));
        }
    }

    #[test]
    fn sync_history_is_scoped_to_both_server_and_account() {
        let session = test_session("https://sync.example.com");
        let state = || super::PersistedSyncState {
            endpoint: Some(session.endpoint.clone()),
            email: Some(session.email.clone()),
            last_key_sync: Some(super::KeySyncRecord {
                direction: "upload".to_string(),
                completed_at: 1,
                updated_at: 1,
                file_count: 2,
                total_bytes: 3,
            }),
            ..Default::default()
        };
        assert!(super::scope_sync_state(state(), &session)
            .last_key_sync
            .is_some());
        let other_server = test_session("https://other.example.com");
        assert!(super::scope_sync_state(state(), &other_server)
            .last_key_sync
            .is_none());
        let mut other_account = session.clone();
        other_account.email = "other@example.com".to_string();
        assert!(super::scope_sync_state(state(), &other_account)
            .last_key_sync
            .is_none());
        let legacy = super::PersistedSyncState {
            endpoint: None,
            ..state()
        };
        assert!(super::scope_sync_state(legacy, &session)
            .last_key_sync
            .is_none());
    }

    #[test]
    fn key_backup_names_stay_inside_sshstar_directory() {
        assert!(super::is_key_file_name("sync.key"));
        assert!(super::is_key_file_name("production-ed25519.key"));
        for invalid in [
            "../escape.key",
            "nested/private.key",
            "nested\\private.key",
            "C:\\outside.key",
            "private.key:stream",
            "private.key\n",
        ] {
            assert!(!super::is_key_file_name(invalid), "accepted {invalid:?}");
        }
    }

    #[test]
    fn server_key_backup_names_are_stable_and_safe() {
        let reference = super::ServerKeyReference {
            server_id: "server-123".to_string(),
            server_name: "Production / Web".to_string(),
            jump_host: false,
            source_path: PathBuf::from("id_ed25519"),
        };
        let first = super::server_key_file_name(&reference);
        let second = super::server_key_file_name(&reference);
        assert_eq!(first, second);
        assert!(first.starts_with("server-production-web-primary-"));
        assert!(super::is_key_file_name(&first));
    }

    #[test]
    fn downloaded_key_bindings_rewrite_paths_for_the_current_device() {
        let server = super::ServerKeyProfile {
            id: "server-123".to_string(),
            name: "Renamed locally".to_string(),
            auth_type: "key".to_string(),
            private_key_path: Some("old-device\\private.key".to_string()),
            jump_host: None,
        };
        let bundle = super::KeyBundle {
            version: 1,
            created_at: 1,
            files: vec![super::KeyBundleFile {
                name: "server-production-primary-abcdef.key".to_string(),
                content: "a2V5".to_string(),
            }],
            server_paths: vec![super::KeyBundleServerPath {
                server_id: "server-123".to_string(),
                jump_host: false,
                file_name: "server-production-primary-abcdef.key".to_string(),
            }],
        };
        let updates = super::restored_key_path_updates(
            &bundle,
            &[server],
            Path::new("current-device/.sshStar"),
        );
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0].server_id, "server-123");
        assert_eq!(
            PathBuf::from(&updates[0].private_key_path)
                .file_name()
                .and_then(|name| name.to_str()),
            Some("server-production-primary-abcdef.key")
        );
    }

    #[test]
    fn downloaded_legacy_key_bindings_fall_back_to_stable_names() {
        let server = super::ServerKeyProfile {
            id: "server-123".to_string(),
            name: "Production / Web".to_string(),
            auth_type: "key".to_string(),
            private_key_path: Some("old-device\\id_ed25519".to_string()),
            jump_host: None,
        };
        let reference = super::ServerKeyReference {
            server_id: "server-123".to_string(),
            server_name: "Production / Web".to_string(),
            jump_host: false,
            source_path: PathBuf::from("old-device\\id_ed25519"),
        };
        let generated_name = super::server_key_file_name(&reference);
        let bundle = super::KeyBundle {
            version: 1,
            created_at: 1,
            files: vec![super::KeyBundleFile {
                name: generated_name.clone(),
                content: "a2V5".to_string(),
            }],
            server_paths: Vec::new(),
        };
        let updates = super::restored_key_path_updates(
            &bundle,
            &[server],
            Path::new("current-device/.sshStar"),
        );
        assert_eq!(updates.len(), 1);
        assert!(updates[0].private_key_path.ends_with(&generated_name));
    }

    #[test]
    fn cloud_sync_endpoints_accept_http_and_https() {
        assert_eq!(
            super::normalize_endpoint("http://sync.example.com/api/"),
            Ok("http://sync.example.com/api".to_string())
        );
        assert_eq!(
            super::normalize_endpoint("https://sync.example.com/api/"),
            Ok("https://sync.example.com/api".to_string())
        );
        assert!(super::normalize_endpoint("ftp://sync.example.com").is_err());
    }

    #[test]
    fn newer_remote_server_revision_controls_secret_application() {
        let local = json!({
            "servers": [{ "id": "server-1" }],
            "syncMeta": { "serverRevisions": { "server-1": { "clock": 4, "deviceId": "local" } } }
        });
        let older_remote = json!({
            "servers": [{ "id": "server-1" }],
            "syncMeta": { "serverRevisions": { "server-1": { "clock": 3, "deviceId": "remote" } } }
        });
        let newer_remote = json!({
            "servers": [{ "id": "server-1" }],
            "syncMeta": { "serverRevisions": { "server-1": { "clock": 5, "deviceId": "remote" } } }
        });
        assert!(!super::remote_server_state_wins(
            &older_remote,
            &local,
            "server-1"
        ));
        assert!(super::remote_server_state_wins(
            &newer_remote,
            &local,
            "server-1"
        ));
    }

    #[test]
    fn key_backup_rejects_device_local_storage_keys() {
        let raw = serde_json::to_vec(&json!({
            "version": 1,
            "createdAt": 42,
            "files": [{ "name": "sync.key", "content": "bGVnYWN5" }]
        }))
        .expect("serialize bundle");
        assert!(super::decode_key_bundle(&raw).is_err());
        let raw = serde_json::to_vec(&json!({
            "version": 1,
            "createdAt": 42,
            "files": [
                { "name": "cloud.key", "content": "Y2xvdWQ=" },
                { "name": "SYNC.KEY", "content": "bG9jYWw=" }
            ]
        }))
        .expect("serialize mixed bundle");
        assert!(super::decode_key_bundle(&raw).is_err());
    }

    #[test]
    fn key_sync_merges_both_directions_and_keeps_the_account_key() {
        let bundle = |files: &[(&str, &str)], name: &str| super::KeyBundle {
            version: 1,
            created_at: 1,
            files: files
                .iter()
                .map(|(name, content)| super::KeyBundleFile {
                    name: name.to_string(),
                    content: content.to_string(),
                })
                .collect(),
            server_paths: vec![super::KeyBundleServerPath {
                server_id: name.to_string(),
                jump_host: false,
                file_name: name.to_string(),
            }],
        };
        let local = bundle(&[("cloud.key", "bG9jYWw="), ("a.key", "YQ==")], "a.key");
        let remote = bundle(&[("cloud.key", "cmVtb3Rl"), ("b.key", "Yg==")], "b.key");
        let first = super::merge_key_bundles(&local, None).unwrap();
        assert!(first.same_contents(&local));
        let merged = super::merge_key_bundles(&local, Some(&remote)).unwrap();
        assert_eq!(merged.cloud_key().unwrap(), remote.cloud_key().unwrap());
        assert_eq!(merged.files.len(), 3);
        assert_eq!(merged.server_paths.len(), 2);
        assert!(!merged.same_contents(&remote));
        let repeated = super::merge_key_bundles(&local, Some(&merged)).unwrap();
        assert!(repeated.same_contents(&merged));

        let conflict = bundle(&[("A.key", "Yg==")], "A.key");
        assert!(super::merge_key_bundles(&local, Some(&conflict)).is_err());
    }

    #[test]
    fn key_sync_only_installs_new_keys_and_keeps_local_storage_untouched() {
        let directory = std::env::temp_dir().join(format!("sshstar-keys-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("sync.key"), b"device").unwrap();
        std::fs::write(directory.join("cloud.key"), b"local").unwrap();
        let raw = serde_json::to_vec(&json!({
            "version": 1,
            "createdAt": 1,
            "files": [{ "name": "cloud.key", "content": "bG9jYWw=" }]
        }))
        .unwrap();
        let (local, _) = super::decode_key_bundle(&raw).unwrap();
        let keys = vec![
            ("ssh.key".to_string(), b"private".to_vec()),
            ("cloud.key".to_string(), b"account".to_vec()),
        ];
        super::persist_synced_keys(&directory, &local, &keys).unwrap();
        assert_eq!(std::fs::read(directory.join("sync.key")).unwrap(), b"device");
        assert_eq!(std::fs::read(directory.join("cloud.key")).unwrap(), b"account");
        assert_eq!(std::fs::read(directory.join("ssh.key")).unwrap(), b"private");
        assert_eq!(super::list_sshstar_key_files(&directory).unwrap().len(), 3);
        let backup = std::fs::read_dir(&directory)
            .unwrap()
            .flatten()
            .map(|entry| entry.path())
            .find(|path| path.extension().is_some_and(|ext| ext == "bak"))
            .unwrap();
        assert_eq!(std::fs::read(backup).unwrap(), b"local");
        let conflict = vec![("ssh.key".to_string(), b"new".to_vec())];
        assert!(super::persist_synced_keys(&directory, &local, &conflict).is_err());
        assert_eq!(std::fs::read(directory.join("ssh.key")).unwrap(), b"private");
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cloud_snapshot_categories_can_be_cleared_independently() {
        let original = json!({
            "servers": [{ "id": "server-1" }],
            "deletedServerIds": ["server-2"],
            "savedGroups": ["生产"],
            "collapsedGroups": ["生产"],
            "aiConfig": { "model": "example" },
            "aiConversations": [{ "id": "conversation-1" }],
        });

        let mut servers = original.clone();
        super::clear_snapshot_category(&mut servers, "servers").expect("clear servers");
        assert_eq!(servers["servers"], json!([]));
        assert_eq!(servers["deletedServerIds"], json!([]));
        assert_eq!(servers["savedGroups"], original["savedGroups"]);

        let mut groups = original.clone();
        super::clear_snapshot_category(&mut groups, "groups").expect("clear groups");
        assert_eq!(groups["savedGroups"], json!([]));
        assert_eq!(groups["collapsedGroups"], json!([]));

        let mut ai_config = original.clone();
        super::clear_snapshot_category(&mut ai_config, "ai-config").expect("clear ai config");
        assert!(ai_config["aiConfig"].is_null());

        let mut conversations = original;
        super::clear_snapshot_category(&mut conversations, "conversations")
            .expect("clear conversations");
        assert_eq!(conversations["aiConversations"], json!([]));
    }

    #[test]
    fn sync_summary_reports_the_saved_content_scope() {
        let snapshot = json!({
            "servers": [{ "id": "server-1" }, { "id": "server-2" }],
            "savedGroups": ["Production"],
            "collapsedGroups": ["Production"],
            "aiConfig": { "model": "gpt-5" },
            "aiConversations": [{ "id": "conversation-1" }]
        });
        let summary = super::summarize_snapshot(&snapshot, 512);
        assert_eq!(summary.server_count, 2);
        assert_eq!(summary.group_count, 1);
        assert_eq!(summary.collapsed_group_count, 1);
        assert_eq!(summary.conversation_count, 1);
        assert!(summary.has_ai_config);
        assert_eq!(summary.encrypted_bytes, 512);
    }

    #[test]
    fn external_server_keys_join_the_managed_backup_inventory() {
        let root = std::env::temp_dir().join(format!(
            "sshstar-key-inventory-test-{}",
            uuid::Uuid::new_v4()
        ));
        let managed = root.join(".sshStar");
        let external = root.join("id_ed25519");
        std::fs::create_dir_all(&managed).expect("managed directory should be created");
        std::fs::write(&external, b"private-key").expect("external key should be written");
        let servers = vec![super::ServerKeyProfile {
            id: "server-1".to_string(),
            name: "Production".to_string(),
            auth_type: "key".to_string(),
            private_key_path: Some(external.to_string_lossy().to_string()),
            jump_host: None,
        }];

        let inventory = super::collect_key_inventory_in(&managed, &servers, true)
            .expect("external server key should be collected");
        assert_eq!(inventory.files.len(), 1);
        assert_eq!(inventory.files[0].info.size, 11);
        assert!(!inventory.files[0].managed);
        assert!(super::is_key_file_name(&inventory.files[0].info.name));
        assert_eq!(inventory.path_updates.len(), 1);
        assert_eq!(
            PathBuf::from(&inventory.path_updates[0].private_key_path),
            managed.join(&inventory.files[0].info.name)
        );

        std::fs::remove_dir_all(root).expect("test directory should be removed");
    }

    #[test]
    fn stale_key_backup_cannot_revert_a_managed_path_after_rotation() {
        let directory = Path::new("current/.sshStar");
        let server = serde_json::from_value(json!({
            "id": "server", "authType": "key", "privateKeyPath": directory.join("new.key")
        })).unwrap();
        let mut bundle: super::KeyBundle = serde_json::from_value(json!({
            "version": 1, "createdAt": 1,
            "files": [{"name": "old.key", "content": "b2xk"}],
            "serverPaths": [{"serverId": "server", "jumpHost": false, "fileName": "old.key"}]
        })).unwrap();
        let servers = [server];
        assert!(super::restored_key_path_updates(&bundle, &servers, directory).is_empty());
        bundle.files.push(super::KeyBundleFile {
            name: "new.key".into(),
            content: "bmV3".into(),
        });
        let updates = super::restored_key_path_updates(&bundle, &servers, directory);
        assert_eq!(Path::new(&updates[0].private_key_path), directory.join("new.key"));
    }

    #[test]
    #[ignore = "run test/sshLoginKeys.sh with OpenSSH on Linux"]
    fn openssh_login_key_migration() {
        use std::{env, fs};
        let root = PathBuf::from(env::var_os("SSHSTAR_KEY_TEST_DIR").unwrap());
        let directory = super::sshstar_directory().unwrap();
        let port: u16 = env::var("SSHSTAR_KEY_TEST_PORT").unwrap().parse().unwrap();
        let username = env::var("SSHSTAR_KEY_TEST_USER").unwrap();
        let bundle_file = root.join("backup");
        let profiles = root.join("servers.json").to_str().unwrap().to_owned();
        let passphrase = "integration-only";
        let login = |profile: &serde_json::Value| {
            let mut server: crate::ServerProfile = serde_json::from_value(profile.clone()).unwrap();
            server.passphrase = Some(passphrase.into());
            crate::connect_ssh(&server).map(|session| session.authenticated())
        };
        if directory == root.join("a/.sshStar") {
            let mut profile = json!({
                "id": "test", "host": "127.0.0.1", "port": port, "username": username,
                "authType": "key", "privateKeyPath": root.join("rejected"),
                "jumpHost": {
                    "enabled": true, "host": "127.0.0.1", "port": port, "username": username,
                    "authType": "key", "privateKeyPath": root.join("jump")
                }
            });
            assert!(login(&profile).unwrap_err().contains("私钥认证失败"));
            assert!(super::list_sshstar_key_files(&directory)
                .unwrap()
                .is_empty());
            profile["privateKeyPath"] = json!(root.join("primary"));
            assert!(login(&profile).unwrap());
            assert_eq!(super::list_sshstar_key_files(&directory).unwrap().len(), 2);
            for (role, file) in [("", "primary"), ("/jumpHost", "jump")] {
                let original = fs::read(root.join(file)).unwrap();
                let managed = directory.join(format!("ssh-{}.key", crate::sha256_hex(&original)));
                assert!(fs::read(&managed).unwrap() == original);
                profile.pointer_mut(role).unwrap()["privateKeyPath"] = json!(managed);
            }
            let server = serde_json::from_value(profile.clone()).unwrap();
            let prepared = super::build_key_bundle(&[server]).unwrap();
            assert!(prepared.managed_copies.is_empty());
            assert_eq!(prepared.bundle.server_paths.len(), 2);
            let raw = serde_json::to_vec(&prepared.bundle).unwrap();
            fs::write(
                bundle_file,
                super::encrypt_with_passphrase(&raw, passphrase).unwrap(),
            )
            .unwrap();
            let document = json!({"servers": [profile]});
            crate::server_transfer::write_server_export_file(
                profiles.clone(),
                document.to_string(),
            )
            .unwrap();
            let exported = fs::read_to_string(profiles).unwrap();
            assert_eq!(exported.matches("sshstar-key://").count(), 2);
            assert!(!exported.contains(root.to_str().unwrap()));
        } else {
            assert_eq!(directory, root.join("b/.sshStar"));
            let imported = crate::server_transfer::read_server_import_file(profiles).unwrap();
            let mut data: serde_json::Value = serde_json::from_str(&imported).unwrap();
            let profile = &mut data["servers"][0];
            assert!(login(profile).unwrap_err().contains("同步密钥"));
            let local = super::build_key_bundle(&[]).unwrap().bundle;
            let backup = fs::read_to_string(bundle_file).unwrap();
            let raw = super::decrypt_with_passphrase(&backup, passphrase).unwrap();
            let (remote, files) = super::decode_key_bundle(&raw).unwrap();
            super::merge_key_bundles(&local, Some(&remote)).unwrap();
            super::persist_synced_keys(&directory, &local, &files).unwrap();
            assert!(login(profile).unwrap());
            profile["jumpHost"]["enabled"] = json!(false);
            assert!(login(profile).unwrap());
            assert_eq!(super::list_sshstar_key_files(&directory).unwrap().len(), 4);
        }
    }

    #[test]
    fn portable_server_key_paths_round_trip_for_primary_and_jump_hosts() {
        let directory = PathBuf::from("test-home").join(".sshStar");
        let primary = directory.join("primary.key").to_string_lossy().to_string();
        let jump = directory.join("jump.key").to_string_lossy().to_string();
        let snapshot = json!({
            "servers": [{
                "id": "server-1",
                "privateKeyPath": primary,
                "jumpHost": { "privateKeyPath": jump }
            }]
        });

        let portable = super::make_snapshot_key_paths_portable(snapshot, &directory)
            .expect("managed paths should become portable");
        assert_eq!(
            portable["servers"][0]["privateKeyPath"],
            "sshstar-key://primary.key"
        );
        assert_eq!(
            portable["servers"][0]["jumpHost"]["privateKeyPath"],
            "sshstar-key://jump.key"
        );

        let restored = super::resolve_snapshot_key_paths(portable, &directory)
            .expect("portable paths should resolve locally");
        assert_eq!(
            restored["servers"][0]["privateKeyPath"],
            directory.join("primary.key").to_string_lossy().as_ref()
        );
        assert_eq!(
            restored["servers"][0]["jumpHost"]["privateKeyPath"],
            directory.join("jump.key").to_string_lossy().as_ref()
        );
    }

    #[test]
    fn invalid_local_reference_does_not_block_other_servers_or_allow_traversal() {
        let directory = Path::new("home/.sshStar");
        let mut servers = [
            json!({"privateKeyPath": "sshstar-key://../bad.key"}),
            json!({"privateKeyPath": "sshstar-key://working.key"}),
        ];
        super::resolve_server_key_paths(&mut servers, directory, false).unwrap();
        assert_eq!(servers[0]["privateKeyPath"], "sshstar-key://../bad.key");
        assert_eq!(servers[1]["privateKeyPath"], json!(directory.join("working.key")));
        assert!(super::resolve_snapshot_key_paths(json!(servers), directory).is_err());
        assert!(super::resolve_snapshot_key_paths(json!({"data": servers}), directory).is_err());
    }

    #[test]
    fn portable_server_key_paths_reject_traversal() {
        let snapshot = json!({
            "servers": [{ "privateKeyPath": "sshstar-key://../escape.key" }]
        });
        assert!(
            super::resolve_snapshot_key_paths(snapshot, PathBuf::from("keys").as_path()).is_err()
        );
    }
}
