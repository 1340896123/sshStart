mod paste;

use super::{
    connect_ssh, remote_parent_and_name, run_command_sync, shell_quote, successful_output,
    ServerProfile, BASE64_STANDARD, PYTHON_BOOTSTRAP,
};
use base64::Engine;
use serde::Serialize;
use ssh2::{OpenFlags, OpenType, Sftp};
use std::path::Path;

fn validate_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/')
        || path.ends_with('/')
        || path.contains(['\0', '\\', '\u{fffd}'])
        || path.split('/').any(|part| matches!(part, "." | ".."))
    {
        return Err("请选择有效的远程文件或子目录，不能操作根目录或相对路径".into());
    }
    Ok(())
}

fn open_sftp(server: &ServerProfile) -> Result<Sftp, String> {
    connect_ssh(server)?
        .sftp()
        .map_err(|error| format!("SFTP 初始化失败: {error}"))
}

#[tauri::command]
pub(super) async fn paste_remote_path(
    server: ServerProfile,
    source_path: String,
    destination_dir: String,
    is_dir: bool,
    cut: bool,
) -> Result<String, String> {
    if !destination_dir.starts_with('/') {
        return Err("粘贴目标必须是绝对路径".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        paste::paste(&server, &source_path, &destination_dir, is_dir, cut)
    })
    .await
    .map_err(|error| format!("粘贴任务失败: {error}"))?
}

#[tauri::command]
pub(super) async fn create_remote_file(server: ServerProfile, path: String) -> Result<(), String> {
    validate_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sftp = open_sftp(&server)?;
        sftp.open_mode(
            Path::new(&path),
            OpenFlags::WRITE | OpenFlags::EXCLUSIVE,
            0o644,
            OpenType::File,
        )
        .and_then(|mut file| file.close())
        .map_err(|error| format!("新建文件失败，请检查同名文件和写入权限: {error}"))
    })
    .await
    .map_err(|error| format!("创建文件任务失败: {error}"))?
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum DeleteResult {
    Deleted,
    NotEmpty,
}

fn require_directory(sftp: &Sftp, path: &Path) -> Result<(), String> {
    let stat = sftp
        .lstat(path)
        .map_err(|error| format!("无法检查目录 {}: {error}", path.display()))?;
    if !stat.is_dir() {
        return Err(format!("目录类型已变更，请刷新后重试：{}", path.display()));
    }
    Ok(())
}

fn remove_tree(sftp: &Sftp, root: &Path) -> Result<(), String> {
    // Visit directories after their children without using the Rust call stack.
    let mut pending = vec![(root.to_owned(), false)];
    while let Some((path, visited)) = pending.pop() {
        if visited {
            sftp.rmdir(&path)
                .map_err(|error| format!("删除目录 {} 失败: {error}", path.display()))?;
            continue;
        }
        // Check again just before descending. Never open a link as a directory.
        require_directory(sftp, &path)?;
        let entries = sftp
            .readdir(&path)
            .map_err(|error| format!("读取目录 {} 失败: {error}", path.display()))?;
        pending.push((path.clone(), true));
        for (child, stat) in entries {
            if child.parent() != Some(&path) || child.file_name().is_none() {
                return Err(format!("目录中存在无效路径：{}", child.display()));
            }
            if stat.is_dir() {
                pending.push((child, false));
            } else {
                // unlink also removes broken links and links to directories.
                sftp.unlink(&child)
                    .map_err(|error| format!("删除 {} 失败: {error}", child.display()))?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn delete_remote_path(
    server: ServerProfile,
    path: String,
    is_dir: bool,
    recursive: bool,
) -> Result<DeleteResult, String> {
    validate_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let sftp = open_sftp(&server)?;
        let path = Path::new(&path);
        if !is_dir {
            sftp.unlink(path)
                .map_err(|error| format!("删除文件失败: {error}"))?;
        } else if recursive {
            remove_tree(&sftp, path)?;
        } else {
            require_directory(&sftp, path)?;
            // rmdir never removes children. SFTP v3 can return generic failure
            // for both non-empty directories and permission errors.
            if let Err(error) = sftp.rmdir(path) {
                let mut dir = sftp.opendir(path).map_err(|read_error| {
                    format!("删除目录失败: {error}，无法检查目录: {read_error}")
                })?;
                while let Ok((name, _)) = dir.readdir() {
                    if name != Path::new(".") && name != Path::new("..") {
                        return Ok(DeleteResult::NotEmpty);
                    }
                }
                return Err(format!("删除目录失败: {error}"));
            }
        }
        Ok(DeleteResult::Deleted)
    })
    .await
    .map_err(|error| format!("删除任务失败: {error}"))?
}

fn extraction_command(archive: &str, destination: &str) -> Result<String, String> {
    validate_path(archive)?;
    validate_path(destination)?;
    if remote_parent_and_name(archive)?.0 != remote_parent_and_name(destination)?.0
        || destination == archive
    {
        return Err("解压目录必须与压缩包同级，且不能与压缩包同名".into());
    }
    // Run exactly once. Isolated mode keeps modules in the remote working
    // directory out of Python's import path.
    Ok(format!(
        "command -v python3 >/dev/null || {{ echo '解压需要远程服务器安装 Python 3' >&2; exit 127; }}; python3 -I -c '{PYTHON_BOOTSTRAP}' '{}' {} {}",
        BASE64_STANDARD.encode(include_bytes!("extract_archive.py")),
        shell_quote(archive),
        shell_quote(destination),
    ))
}

#[tauri::command]
pub(super) async fn extract_remote_archive(
    server: ServerProfile,
    archive_path: String,
    destination_path: String,
) -> Result<(), String> {
    let command = extraction_command(&archive_path, &destination_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = run_command_sync(&server, &command)?;
        successful_output(result, "解压").map(|_| ())
    })
    .await
    .map_err(|error| format!("解压任务失败: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_accepts_concrete_remote_targets() {
        for path in [
            "", "/", "//", ".", "/.", "/a/..", "/a/../b", "a/b", "/a\\b", "/link/", "/a\0b",
        ] {
            assert!(validate_path(path).is_err(), "{path:?}");
        }
        assert!(extraction_command("/a/b.zip", "/a/b.zip").is_err());
        assert!(extraction_command("/a/b.zip", "/other/b").is_err());
        assert!(extraction_command("/a/b's.zip", "/a/b's").is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "run test/sshFileActions.sh against loopback OpenSSH"]
    fn openssh_file_actions() {
        use std::{env, fs, os::unix::fs::symlink, path::PathBuf};
        let root = PathBuf::from(env::var_os("SSHSTAR_FILE_TEST_DIR").unwrap());
        let server = ServerProfile {
            id: "file-actions-test".into(),
            host: "127.0.0.1".into(),
            port: env::var("SSHSTAR_FILE_TEST_PORT").unwrap().parse().unwrap(),
            username: env::var("SSHSTAR_FILE_TEST_USER").unwrap(),
            auth_type: "key".into(),
            password: None,
            private_key_path: Some(root.join("client").to_str().unwrap().to_owned()),
            passphrase: None,
            jump_host: None,
        };
        crate::upload::check_openssh_upload(&server, tempfile::tempdir_in(&root).unwrap().path());
        paste::check_openssh_paste(&server, tempfile::tempdir_in(&root).unwrap().path());
        let work = tempfile::tempdir_in(root).unwrap();
        let path = |name: &str| work.path().join(name).to_str().unwrap().to_owned();
        let remove = |name: &str, dir, recursive| {
            tauri::async_runtime::block_on(delete_remote_path(
                server.clone(),
                path(name),
                dir,
                recursive,
            ))
        };

        fs::write(path("odd\\name"), "literal").unwrap();
        let entries = tauri::async_runtime::block_on(crate::list_directory(
            server.clone(),
            work.path().to_str().unwrap().to_owned(),
        ))
        .unwrap();
        assert_eq!(entries[0].path, path("odd\\name"));
        assert!(remove("odd\\name", false, false).is_err());

        fs::create_dir(path("empty")).unwrap();
        assert_eq!(remove("empty", true, false).unwrap(), DeleteResult::Deleted);
        assert!(!Path::new(&path("empty")).exists());

        let create =
            || tauri::async_runtime::block_on(create_remote_file(server.clone(), path("note.txt")));
        create().unwrap();
        assert_eq!(fs::metadata(path("note.txt")).unwrap().len(), 0);
        fs::write(path("note.txt"), "keep").unwrap();
        assert!(create().is_err());
        assert_eq!(fs::read_to_string(path("note.txt")).unwrap(), "keep");

        fs::create_dir(path("tree")).unwrap();
        fs::write(path("tree/.hidden"), "preserve").unwrap();
        assert_eq!(remove("tree", true, false).unwrap(), DeleteResult::NotEmpty);
        assert_eq!(
            fs::read_to_string(path("tree/.hidden")).unwrap(),
            "preserve"
        );
        fs::create_dir_all(path("tree/a/b")).unwrap();
        fs::write(path("tree/a/b/中文 ' $.txt"), "data").unwrap();
        fs::create_dir(path("outside")).unwrap();
        fs::write(path("outside/keep"), "outside").unwrap();
        symlink(path("outside"), path("tree/link")).unwrap();
        symlink(path("missing"), path("tree/broken")).unwrap();
        assert_eq!(remove("tree", true, true).unwrap(), DeleteResult::Deleted);
        assert!(!Path::new(&path("tree")).exists());
        assert_eq!(fs::read_to_string(path("outside/keep")).unwrap(), "outside");

        symlink(path("outside"), path("replaced")).unwrap();
        assert!(remove("replaced", true, true).is_err());
        assert_eq!(
            remove("replaced", false, false).unwrap(),
            DeleteResult::Deleted
        );
        assert!(Path::new(&path("outside/keep")).exists());

        let archive = path("测试 ' $(false).tar.gz");
        tauri::async_runtime::block_on(crate::compress_remote_path(
            server.clone(),
            path("note.txt"),
            archive.clone(),
        ))
        .unwrap();
        let extract = || {
            tauri::async_runtime::block_on(extract_remote_archive(
                server.clone(),
                archive.clone(),
                path("解压 ' $(false)"),
            ))
        };
        extract().unwrap();
        let note = path("解压 ' $(false)/note.txt");
        assert_eq!(fs::read_to_string(&note).unwrap(), "keep");
        fs::write(&note, "changed").unwrap();
        assert!(extract().is_err());
        assert_eq!(fs::read_to_string(&note).unwrap(), "changed");
        assert_eq!(
            remove("note.txt", false, false).unwrap(),
            DeleteResult::Deleted
        );
    }
}
