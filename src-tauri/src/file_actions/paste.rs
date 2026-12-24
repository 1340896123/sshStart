use super::{
    connect_ssh, remote_parent_and_name, remove_tree, shell_quote, successful_output,
    validate_path, ServerProfile,
};
use crate::command::{run_on_session, CommandControl};
use ssh2::{ErrorCode, RenameFlags, Session, Sftp};
use std::{collections::HashSet, path::Path};

fn child(dir: &str, name: &str) -> String {
    format!("{}/{name}", dir.trim_end_matches('/'))
}

fn directory(sftp: &Sftp, path: &str) -> Result<String, String> {
    let resolved = sftp
        .realpath(Path::new(path))
        .map_err(|error| format!("无法解析目录 {path}：{error}"))?;
    let dir = resolved.to_str().ok_or("目录路径不是有效的 UTF-8")?;
    if dir != "/" {
        validate_path(dir)?;
    }
    super::require_directory(sftp, &resolved)?;
    Ok(dir.to_owned())
}

fn exists(sftp: &Sftp, path: &str) -> Result<bool, String> {
    match sftp.lstat(Path::new(path)) {
        Ok(_) => Ok(true),
        Err(error) if error.code() == ErrorCode::SFTP(2) => Ok(false), // SSH_FX_NO_SUCH_FILE
        Err(error) => Err(format!("检查路径 {path} 失败：{error}")),
    }
}

fn numbered_name(name: &str, is_dir: bool, names: &HashSet<String>) -> String {
    let split = if is_dir {
        name.len()
    } else {
        let lower = name.to_ascii_lowercase();
        [".tar.gz", ".tar.bz2", ".tar.xz"]
            .iter()
            .find_map(|suffix| {
                lower
                    .strip_suffix(suffix)
                    .filter(|stem| !stem.is_empty())
                    .map(str::len)
            })
            .or_else(|| name.rfind('.').filter(|index| *index > 0))
            .unwrap_or(name.len())
    };
    let (stem, extension) = name.split_at(split);
    let mut number = 2;
    loop {
        let candidate = format!("{stem} ({number}){extension}");
        if !names.contains(&candidate) {
            return candidate;
        }
        number += 1;
    }
}

fn available_name(sftp: &Sftp, dir: &str, name: &str, is_dir: bool) -> Result<String, String> {
    if !exists(sftp, &child(dir, name))? {
        return Ok(name.to_owned());
    }
    // Avoid one round trip per existing copy. Publication still refuses overwrites.
    let names = sftp
        .readdir(Path::new(dir))
        .map_err(|error| format!("读取目标目录失败：{error}"))?
        .into_iter()
        .filter_map(|(path, _)| Some(path.file_name()?.to_str()?.to_owned()))
        .collect();
    Ok(numbered_name(name, is_dir, &names))
}

fn copy_entry(
    session: &Session,
    sftp: &Sftp,
    source: &str,
    dir: &str,
    target: &str,
) -> Result<(), String> {
    // Keep partial data private. Publish with a non-overwriting SFTP rename only
    // after cp has finished, including for symlinks and empty directories.
    let staging = child(dir, &format!(".sshstar-paste-{}", uuid::Uuid::new_v4()));
    sftp.mkdir(Path::new(&staging), 0o700)
        .map_err(|error| format!("无法在目标目录中创建临时目录：{error}"))?;
    let item = child(&staging, "item");
    let command = format!("cp -a -- {} {}", shell_quote(source), shell_quote(&item));
    let result = run_on_session(session, &command, &CommandControl::default())
        .and_then(|result| successful_output(result, "复制"))
        .and_then(|_| {
            sftp.rename(
                Path::new(&item),
                Path::new(target),
                Some(RenameFlags::empty()),
            )
            .map_err(|error| format!("无法保存到 {target}，请检查重名或写入权限：{error}"))
        });
    if let Err(error) = result {
        return match remove_tree(sftp, Path::new(&staging)) {
            Ok(()) => Err(error),
            Err(cleanup) => Err(format!("{error}。临时目录 {staging} 未清理：{cleanup}")),
        };
    }
    // The copy is committed even if the connection closes during cleanup.
    let _ = sftp.rmdir(Path::new(&staging));
    Ok(())
}

fn move_entry(session: &Session, sftp: &Sftp, source: &str, target: &str) -> Result<(), String> {
    match sftp.rename(
        Path::new(source),
        Path::new(target),
        Some(RenameFlags::empty()),
    ) {
        Ok(()) => return Ok(()),
        // OpenSSH reports a cross-device rename as SSH_FX_FAILURE.
        Err(error) if matches!(error.code(), ErrorCode::SFTP(4 | 8)) => {}
        Err(error) => return Err(format!("移动失败：{error}")),
    }
    if exists(sftp, target)? {
        return Err("目标已存在，请重新粘贴。".into());
    }
    // Let the server handle cross-filesystem moves. -T prevents nesting under
    // an existing directory and -n keeps a concurrent writer's file intact.
    let command = format!("mv -nT -- {} {}", shell_quote(source), shell_quote(target));
    let result = run_on_session(session, &command, &CommandControl::default())?;
    successful_output(result, "移动")?;
    if exists(sftp, source)? || !exists(sftp, target)? {
        return Err("移动未完成，请刷新并检查源目录和目标目录。".into());
    }
    Ok(())
}

pub(super) fn paste(
    server: &ServerProfile,
    source_path: &str,
    destination_dir: &str,
    is_dir: bool,
    cut: bool,
) -> Result<String, String> {
    validate_path(source_path)?;
    let destination_dir = destination_dir.trim_end_matches('/');
    let destination_dir = if destination_dir.is_empty() {
        "/"
    } else {
        destination_dir
    };
    if destination_dir != "/" {
        validate_path(destination_dir)?;
    }
    let (parent, name) = remote_parent_and_name(source_path)?;
    let session = connect_ssh(server)?;
    let sftp = session
        .sftp()
        .map_err(|error| format!("SFTP 初始化失败：{error}"))?;
    // Resolve parents, not the source itself. Copy/move the link, never its target.
    let parent = directory(&sftp, parent)?;
    let dir = directory(&sftp, destination_dir)?;
    let source = child(&parent, name);
    let stat = sftp
        .lstat(Path::new(&source))
        .map_err(|error| format!("无法读取源文件 {source_path}：{error}"))?;
    if stat.is_dir() != is_dir {
        return Err("源文件类型已改变，请重新复制或剪切。".into());
    }
    if is_dir && Path::new(&dir).starts_with(&source) {
        return Err("不能将文件夹粘贴到自身或其子目录中。".into());
    }
    if cut && parent == dir {
        return Ok(source_path.to_owned());
    }
    let name = available_name(&sftp, &dir, name, is_dir)?;
    let target = child(&dir, &name);
    if cut {
        move_entry(&session, &sftp, &source, &target)?;
    } else {
        copy_entry(&session, &sftp, &source, &dir, &target)?;
    }
    Ok(child(destination_dir, &name))
}

#[cfg(test)]
#[test]
fn numbered_copies_preserve_extensions_and_directory_names() {
    let names = HashSet::from(["备份 (2).TAR.GZ".into(), "备份 (3).TAR.GZ".into()]);
    assert_eq!(
        numbered_name("备份.TAR.GZ", false, &names),
        "备份 (4).TAR.GZ"
    );
    assert_eq!(numbered_name(".env", false, &names), ".env (2)");
    assert_eq!(numbered_name("file.txt", false, &names), "file (2).txt");
    assert_eq!(numbered_name("foo.bar", true, &names), "foo.bar (2)");
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn check_openssh_paste(server: &ServerProfile, work: &Path) {
    use std::{fs, os::unix::fs::symlink};
    let path = |name: &str| work.join(name).to_str().unwrap().to_owned();
    let apply = |name: &str, dir: &str, is_dir, cut| {
        tauri::async_runtime::block_on(super::paste_remote_path(
            server.clone(),
            path(name),
            path(dir),
            is_dir,
            cut,
        ))
    };
    let file = "中文 ' $(false).txt";
    fs::write(path(file), "original").unwrap();
    fs::create_dir_all(path("target/source")).unwrap();
    fs::create_dir_all(path("source/sub/empty")).unwrap();
    fs::write(path("source/sub/.hidden"), "data").unwrap();
    symlink(path("target"), path("source/link")).unwrap();
    symlink("missing", path("source/broken")).unwrap();
    symlink(path("source/sub"), path("alias")).unwrap();

    assert!(apply("source", "source", true, false).is_err());
    assert!(apply("source", "source/sub", true, true).is_err());
    assert!(apply("source", "alias", true, false).is_err());
    assert!(apply(file, "target", true, true).is_err());
    assert!(apply(file, "missing", false, true).is_err());
    assert_eq!(apply(file, "", false, true).unwrap(), path(file));
    assert_eq!(
        apply(file, "", false, false).unwrap(),
        path("中文 ' $(false) (2).txt")
    );
    let copy = apply(file, "target", false, false).unwrap();
    assert_eq!(fs::read_to_string(&copy).unwrap(), "original");
    fs::write(&copy, "keep").unwrap();
    let moved = apply(file, "target", false, true).unwrap();
    assert_eq!(moved, path("target/中文 ' $(false) (2).txt"));
    assert_eq!(fs::read_to_string(copy).unwrap(), "keep");
    assert_eq!(fs::read_to_string(moved).unwrap(), "original");
    assert!(!Path::new(&path(file)).exists());
    assert!(apply(file, "target", false, false).is_err());

    assert_eq!(
        apply("source", "target", true, false).unwrap(),
        path("target/source (2)")
    );
    assert_eq!(
        apply("source", "target", true, true).unwrap(),
        path("target/source (3)")
    );
    assert!(!Path::new(&path("source")).exists());
    for copy in ["target/source (2)", "target/source (3)"] {
        let root = work.join(copy);
        assert!(root.join("sub/empty").is_dir());
        assert_eq!(
            fs::read_to_string(root.join("sub/.hidden")).unwrap(),
            "data"
        );
        assert_eq!(
            fs::read_link(root.join("link")).unwrap(),
            work.join("target")
        );
        assert_eq!(
            fs::read_link(root.join("broken")).unwrap(),
            Path::new("missing")
        );
    }
    assert!(fs::read_dir(path("target")).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .starts_with(".sshstar-paste-")));

    // The checkout and temporary directory can reside on different filesystems.
    let other = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
    let moved = apply(
        "target/source (3)",
        other.path().to_str().unwrap(),
        true,
        true,
    )
    .unwrap();
    assert!(!work.join("target/source (3)").exists());
    assert_eq!(
        fs::read_to_string(Path::new(&moved).join("sub/.hidden")).unwrap(),
        "data"
    );
}
