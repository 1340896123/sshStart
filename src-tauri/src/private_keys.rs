use crate::{cloud_sync, crypto::sshstar_directory, log_backend_event, sha256_hex, ServerProfile};
use serde::Serialize;
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    path::Path,
    sync::OnceLock,
};
use tauri::{AppHandle, Emitter};
use zeroize::Zeroizing;

// SSH connections also originate in SFTP, monitoring and AI worker threads.
static EVENTS: OnceLock<AppHandle> = OnceLock::new();

pub(super) fn init_events(app: &AppHandle) {
    let _ = EVENTS.set(app.clone());
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeySource {
    host: String,
    port: u16,
    username: String,
    private_key_path: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginKeyUpdate {
    #[serde(flatten)]
    update: cloud_sync::ServerKeyPathUpdate,
    source: KeySource,
}

// Never serialize the key or read the source a second time after authentication.
pub(super) struct LoginKey {
    source: KeySource,
    contents: Zeroizing<String>,
}

impl LoginKey {
    pub(super) fn read(server: &ServerProfile) -> Result<Self, String> {
        let original = server
            .private_key_path
            .as_deref()
            .filter(|path| !path.trim().is_empty())
            .ok_or_else(|| "未配置私钥路径".to_string())?;
        let path = Path::new(original.trim());
        let file = fs::File::open(path).map_err(|error| {
            if error.kind() == ErrorKind::NotFound
                && sshstar_directory()
                    .is_ok_and(|dir| cloud_sync::managed_key_name(path, &dir).is_some())
            {
                "本机缺少该私钥，请在「设置 → 云端同步」中同步密钥，或重新选择私钥文件".to_string()
            } else {
                format!("读取私钥失败: {error}")
            }
        })?;
        if !file.metadata().map_err(|e| e.to_string())?.is_file() {
            return Err("私钥路径必须指向普通文件".to_string());
        }
        let mut contents = Zeroizing::new(String::new());
        file.take(cloud_sync::MAX_KEY_FILE_BYTES + 1)
            .read_to_string(&mut contents)
            .map_err(|error| format!("读取私钥失败: {error}"))?;
        if contents.len() as u64 > cloud_sync::MAX_KEY_FILE_BYTES {
            return Err("私钥文件超过 2 MiB 限制".to_string());
        }
        Ok(Self {
            source: KeySource {
                host: server.host.clone(),
                port: server.port,
                username: server.username.clone(),
                private_key_path: original.to_owned(),
            },
            contents,
        })
    }

    pub(super) fn contents(&self) -> &str {
        &self.contents
    }

    fn save(
        self,
        directory: &Path,
        server_id: &str,
        jump_host: bool,
    ) -> Result<Option<LoginKeyUpdate>, String> {
        let path = Path::new(&self.source.private_key_path);
        if cloud_sync::managed_key_name(path, directory).is_some()
            && fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
        {
            return Ok(None);
        }
        let bytes = self.contents.as_bytes();
        let destination = directory.join(format!("ssh-{}.key", sha256_hex(bytes)));
        fs::create_dir_all(directory).map_err(|e| format!("创建私钥目录失败: {e}"))?;
        // Publish complete files only. Concurrent sessions may save the same key.
        // NamedTempFile creates files with mode 0600 on Unix.
        let mut temp = tempfile::NamedTempFile::new_in(directory).map_err(|e| e.to_string())?;
        temp.write_all(bytes).map_err(|e| e.to_string())?;
        if let Err(error) = temp.persist_noclobber(&destination) {
            if error.error.kind() != ErrorKind::AlreadyExists {
                return Err(error.error.to_string());
            }
            let existing = fs::symlink_metadata(&destination).map_err(|e| e.to_string())?;
            if !existing.is_file()
                || existing.len() != bytes.len() as u64
                || Zeroizing::new(fs::read(&destination).map_err(|e| e.to_string())?).as_slice()
                    != bytes
            {
                return Err("应用目录中已存在冲突文件，未覆盖原文件".to_string());
            }
        }
        Ok(Some(LoginKeyUpdate {
            update: cloud_sync::ServerKeyPathUpdate {
                server_id: server_id.to_owned(),
                jump_host,
                private_key_path: destination
                    .to_str()
                    .ok_or("应用目录路径不是有效的 Unicode")?
                    .to_owned(),
            },
            source: self.source,
        }))
    }
}

pub(super) fn save_after_login(server_id: &str, primary: Option<LoginKey>, jump: Option<LoginKey>) {
    let mut updates = Vec::new();
    let mut warnings = Vec::new();
    for (jump_host, key) in [(false, primary), (true, jump)] {
        let Some(key) = key else { continue };
        match sshstar_directory().and_then(|dir| key.save(&dir, server_id, jump_host)) {
            Ok(Some(update)) => updates.push(update),
            Ok(None) => {}
            Err(error) => {
                let role = if jump_host { "跳板机" } else { "服务器" };
                warnings.push(format!("{role}私钥自动保存失败，仍使用原路径。{error}"));
            }
        }
    }
    if updates.is_empty() && warnings.is_empty() {
        return;
    }
    if let Some(app) = EVENTS.get() {
        if let Err(error) = app.emit(
            "ssh-login-keys",
            serde_json::json!({
                "updates": updates,
                "warnings": warnings,
            }),
        ) {
            log_backend_event(
                "warn",
                "ssh.login_keys.notify_failed",
                serde_json::json!({"error": error.to_string()}),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    fn profile(path: &Path) -> ServerProfile {
        serde_json::from_value(json!({
            "id": "test", "host": "127.0.0.1", "port": 22, "username": "test",
            "authType": "key", "privateKeyPath": path,
        }))
        .unwrap()
    }

    #[test]
    fn saves_only_the_bytes_used_for_authentication_and_reuses_concurrent_copies() {
        let home = tempfile::tempdir().unwrap();
        let managed = home.path().join(".sshStar");
        let source = home.path().join("id_ed25519");
        fs::write(&source, "initial").unwrap();
        let server = profile(&source);
        let keys: Vec<_> = (0..4).map(|_| LoginKey::read(&server).unwrap()).collect();
        fs::write(&source, "changed").unwrap();
        let results = std::thread::scope(|scope| {
            let tasks: Vec<_> = keys
                .into_iter()
                .map(|key| scope.spawn(|| key.save(&managed, "test", false).unwrap().unwrap()))
                .collect();
            tasks
                .into_iter()
                .map(|task| task.join().unwrap())
                .collect::<Vec<_>>()
        });
        let target = PathBuf::from(&results[0].update.private_key_path);
        assert_eq!(fs::read_dir(&managed).unwrap().count(), 1);
        assert_eq!(fs::read_to_string(&target).unwrap(), "initial");
        assert_eq!(fs::read_to_string(&source).unwrap(), "changed");
        assert!(LoginKey::read(&profile(&target))
            .unwrap()
            .save(&managed, "test", false)
            .unwrap()
            .is_none());
        let event = serde_json::to_value(&results[0]).unwrap();
        assert_eq!(event["serverId"], "test");
        assert_eq!(event["source"]["privateKeyPath"], json!(source));
        assert!(!event.to_string().contains("initial"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&target).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let rotated = LoginKey::read(&server)
            .unwrap()
            .save(&managed, "test", true)
            .unwrap()
            .unwrap();
        assert_ne!(
            results[0].update.private_key_path,
            rotated.update.private_key_path
        );
        assert!(rotated.update.jump_host);
        assert_eq!(fs::read_to_string(&target).unwrap(), "initial");
    }

    #[test]
    fn refuses_conflicting_destination_and_leaves_source_intact() {
        let home = tempfile::tempdir().unwrap();
        let source = home.path().join("external");
        fs::write(&source, "source").unwrap();
        let target = home
            .path()
            .join(format!("ssh-{}.key", sha256_hex(b"source")));
        fs::write(&target, "other!").unwrap();
        let key = LoginKey::read(&profile(&source)).unwrap();
        assert!(key.save(home.path(), "test", false).is_err());
        assert_eq!(fs::read_to_string(target).unwrap(), "other!");
        assert_eq!(fs::read_to_string(source).unwrap(), "source");
        assert_eq!(fs::read_dir(home.path()).unwrap().count(), 2);
    }
}
