use crate::cloud_sync::{make_server_key_paths_portable, resolve_server_key_paths};
use crate::crypto::{decrypt_json, encrypt_json, ensure_key, sshstar_directory};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

const SERVERS_KEY: &str = "servers";
const DELETED_SERVER_IDS_KEY: &str = "deleted_server_ids";
const SERVER_GROUPS_KEY: &str = "server_groups";
const AI_CONFIG_KEY: &str = "ai_config";
const AI_CONVERSATIONS_KEY: &str = "ai_conversations";
const COLLAPSED_GROUPS_KEY: &str = "collapsed_groups";
const SYNC_METADATA_KEY: &str = "sync_metadata";

pub struct AppDatabase {
    connection: Mutex<Connection>,
}

impl AppDatabase {
    pub fn initialize(app: &AppHandle) -> Result<Self, String> {
        ensure_key()?;
        let app_data_dir = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("获取应用数据目录失败: {error}"))?;
        fs::create_dir_all(&app_data_dir)
            .map_err(|error| format!("创建应用数据目录失败: {error}"))?;
        let database_path = app_data_dir.join("sshStar.sqlite3");
        let connection = Connection::open(&database_path)
            .map_err(|error| format!("打开 SQLite 数据库失败: {error}"))?;
        connection
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE IF NOT EXISTS app_state (
                   key TEXT PRIMARY KEY NOT NULL,
                   value TEXT NOT NULL
                 );",
            )
            .map_err(|error| format!("初始化 SQLite 数据库失败: {error}"))?;
        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    fn read_value(&self, key: &str) -> Result<Option<Value>, String> {
        let connection = self
            .connection
            .lock()
            .map_err(|_| "SQLite 状态锁已损坏".to_string())?;
        let raw = connection
            .query_row(
                "SELECT value FROM app_state WHERE key = ?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| format!("读取 SQLite 状态失败: {error}"))?;
        raw.map(|value| decrypt_json(&value)).transpose()
    }

    fn write_changes(&self, changes: Vec<(&str, Value)>) -> Result<(), String> {
        let encrypted = changes
            .into_iter()
            .map(|(key, value)| encrypt_json(&value).map(|data| (key, data)))
            .collect::<Result<Vec<_>, _>>()?;
        let mut connection = self
            .connection
            .lock()
            .map_err(|_| "SQLite 状态锁已损坏".to_string())?;
        let transaction = connection.transaction().map_err(|e| e.to_string())?;
        for (key, value) in encrypted {
            transaction
                .execute(
                    "INSERT INTO app_state (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, value],
                )
                .map_err(|error| format!("写入 SQLite 状态失败: {error}"))?;
        }
        transaction
            .commit()
            .map_err(|e| format!("保存同步状态失败: {e}"))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStorageState {
    servers: Vec<Value>,
    deleted_server_ids: Vec<String>,
    saved_groups: Vec<String>,
    ai_config: Option<Value>,
    ai_conversations: Vec<Value>,
    collapsed_groups: Vec<String>,
    sync_meta: Option<Value>,
}

fn read_array(database: &AppDatabase, key: &str) -> Result<Vec<Value>, String> {
    match database.read_value(key)? {
        None => Ok(Vec::new()),
        Some(Value::Array(values)) => Ok(values),
        Some(_) => Err(format!("SQLite 状态 {key} 不是数组")),
    }
}

fn read_string_array(database: &AppDatabase, key: &str) -> Result<Vec<String>, String> {
    read_array(database, key)?
        .into_iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_string)
                .ok_or_else(|| format!("SQLite 状态 {key} 包含非字符串值"))
        })
        .collect()
}

fn strip_secret_fields(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.remove("password");
    object.remove("passphrase");
    if let Some(Value::Object(jump_host)) = object.get_mut("jumpHost") {
        jump_host.remove("password");
        jump_host.remove("passphrase");
    }
}

fn strip_ai_secret(value: &mut Value) {
    if let Some(object) = value.as_object_mut() {
        object.remove("apiKey");
        if let Some(providers) = object.get_mut("providers").and_then(Value::as_array_mut) {
            for provider in providers {
                if let Some(provider) = provider.as_object_mut() {
                    provider.remove("apiKey");
                }
            }
        }
    }
}

#[cfg(test)]
mod provider_secret_tests {
    #[test]
    fn persisted_provider_configs_exclude_all_api_keys() {
        let mut config = serde_json::json!({
            "apiKey": "active-key",
            "providers": [
                {"id": "first", "apiKey": "first-key", "models": [{"id": "model-a"}]},
                {"id": "second", "apiKey": "second-key"}
            ]
        });
        super::strip_ai_secret(&mut config);
        assert!(config.get("apiKey").is_none());
        for provider in config["providers"].as_array().unwrap() {
            assert!(provider.get("apiKey").is_none());
        }
        assert_eq!(config["providers"][0]["models"][0]["id"], "model-a");
    }
}

#[tauri::command]
pub fn load_app_state(database: State<'_, AppDatabase>) -> Result<AppStorageState, String> {
    let mut servers = read_array(&database, SERVERS_KEY)?;
    resolve_server_key_paths(&mut servers, &sshstar_directory()?, false)?;
    Ok(AppStorageState {
        servers,
        deleted_server_ids: read_string_array(&database, DELETED_SERVER_IDS_KEY)?,
        saved_groups: read_string_array(&database, SERVER_GROUPS_KEY)?,
        ai_config: database.read_value(AI_CONFIG_KEY)?,
        ai_conversations: read_array(&database, AI_CONVERSATIONS_KEY)?,
        collapsed_groups: read_string_array(&database, COLLAPSED_GROUPS_KEY)?,
        sync_meta: database.read_value(SYNC_METADATA_KEY)?,
    })
}

// Persist a changed category and its acknowledged versions in the same transaction.
// A crash must never leave a newer download cursor than the stored conversations.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppChanges {
    servers: Option<Vec<Value>>,
    deleted_server_ids: Option<Vec<String>>,
    saved_groups: Option<Vec<String>>,
    ai_config: Option<Value>,
    ai_conversations: Option<Vec<Value>>,
    collapsed_groups: Option<Vec<String>>,
    sync_meta: Option<Value>,
}

#[tauri::command]
pub fn save_app_changes(
    database: State<'_, AppDatabase>,
    changes: AppChanges,
) -> Result<(), String> {
    let mut values = vec![];
    if let Some(mut servers) = changes.servers {
        servers.iter_mut().for_each(strip_secret_fields);
        make_server_key_paths_portable(&mut servers, &sshstar_directory()?)?;
        values.push((SERVERS_KEY, Value::Array(servers)));
    }
    if let Some(mut config) = changes.ai_config {
        strip_ai_secret(&mut config);
        values.push((AI_CONFIG_KEY, config));
    }
    if let Some(conversations) = changes.ai_conversations {
        values.push((AI_CONVERSATIONS_KEY, Value::Array(conversations)));
    }
    if let Some(metadata) = changes.sync_meta {
        values.push((SYNC_METADATA_KEY, metadata));
    }
    for (key, items) in [
        (DELETED_SERVER_IDS_KEY, changes.deleted_server_ids),
        (SERVER_GROUPS_KEY, changes.saved_groups),
        (COLLAPSED_GROUPS_KEY, changes.collapsed_groups),
    ] {
        if let Some(items) = items {
            values.push((
                key,
                Value::Array(items.into_iter().map(Value::String).collect()),
            ));
        }
    }
    database.write_changes(values)
}
