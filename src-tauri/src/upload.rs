use super::TransferControl;
use std::io::{Read, Write};

const UPLOAD_BUFFER_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn copy_upload_bytes(
    source: &mut impl Read,
    target: &mut impl Write,
    total_bytes: u64,
    control: Option<&TransferControl>,
) -> Result<(), String> {
    // libssh2 sends multiple SFTP writes per call and returns only the bytes
    // acknowledged so far. Keep the unacknowledged suffix intact and append
    // more data before the outstanding writes run out.
    let mut buffer = vec![0; total_bytes.min(UPLOAD_BUFFER_BYTES as u64) as usize];
    let mut unread = total_bytes;
    let (mut start, mut end) = (0, 0);
    while unread > 0 || start < end {
        if let Some(control) = control {
            control.wait_until_running()?;
        }
        if unread > 0 && (start == end || start >= buffer.len() / 2) {
            buffer.copy_within(start..end, 0);
            end -= start;
            start = 0;
            let size = unread.min((buffer.len() - end) as u64) as usize;
            source
                .read_exact(&mut buffer[end..end + size])
                .map_err(|error| format!("读取本地文件失败: {error}"))?;
            unread -= size as u64;
            end += size;
            if let Some(control) = control {
                control.wait_until_running()?;
            }
        }
        let written = target
            .write(&buffer[start..end])
            .map_err(|error| format!("上传失败: {error}"))?;
        if written == 0 {
            return Err("上传失败: 写入 0 字节".into());
        }
        start += written;
    }
    target.flush().map_err(|error| format!("上传失败: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_short_source_instead_of_finishing_a_partial_upload() {
        let mut target = tempfile::tempfile().unwrap();
        let error =
            copy_upload_bytes(&mut &b"short"[..], &mut target, 50_u64 << 30, None).unwrap_err();
        assert!(error.contains("读取本地文件失败"));
        assert_eq!(target.metadata().unwrap().len(), 0);
    }

    #[test]
    fn empty_upload_succeeds_without_writing() {
        let mut target = tempfile::tempfile().unwrap();
        copy_upload_bytes(&mut std::io::empty(), &mut target, 0, None).unwrap();
        assert_eq!(target.metadata().unwrap().len(), 0);
    }
}

#[cfg(all(test, target_os = "linux"))]
pub(super) fn check_openssh_upload(server: &crate::ServerProfile, directory: &std::path::Path) {
    use std::{fs, sync::Arc};

    let source = directory.join("source.zip");
    let destination = directory.join("received.zip");
    let partial = directory.join(".received.zip.sshstar-partial-test");
    let upload = |control| {
        tauri::async_runtime::block_on(crate::upload_file_impl(
            server.clone(),
            source.to_string_lossy().into_owned(),
            destination.to_string_lossy().into_owned(),
            Some(Arc::new(control)),
            Some("test".into()),
            None,
        ))
    };

    // Exercise multiple refills, partial SFTP acknowledgements and an odd-sized tail.
    let bytes: Vec<_> = (0..UPLOAD_BUFFER_BYTES * 3 + 157)
        .map(|i| (i ^ (i >> 11) ^ (i >> 19)) as u8)
        .collect();
    fs::write(&source, &bytes).unwrap();
    fs::write(&destination, b"original").unwrap();
    let control = TransferControl::new();
    control.cancel();
    assert_eq!(upload(control).unwrap_err(), "传输已取消");
    assert_eq!(fs::read(&destination).unwrap(), b"original");
    assert!(!partial.exists());

    upload(TransferControl::new()).unwrap();
    assert!(fs::read(&destination).unwrap() == bytes);
    assert!(!partial.exists());
}
