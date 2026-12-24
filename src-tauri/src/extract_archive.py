"""Extract on the SSH host into one new, private directory."""
import bz2
import gzip
import lzma
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import shutil
import stat
import sys
import tarfile
import zipfile


def target_path(root, name):
    path = PurePosixPath(name)
    if path.is_absolute() or PureWindowsPath(name).drive or ".." in path.parts or "\\" in name or "\0" in name:
        raise ValueError("压缩包包含不安全的路径: " + repr(name))
    return root / path


def write_file(path, stream, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    with stream, path.open("xb") as output:
        shutil.copyfileobj(stream, output, 1024 * 1024)
    if mode & 0o111:
        path.chmod(path.stat().st_mode | (mode & 0o111))


def extract(archive, root):
    name = archive.name.lower()
    if name.endswith(".zip"):
        with zipfile.ZipFile(archive) as package:
            for entry in package.infolist():
                path = target_path(root, entry.orig_filename)
                mode = entry.external_attr >> 16
                if stat.S_IFMT(mode) not in (0, stat.S_IFDIR, stat.S_IFREG):
                    raise ValueError("不支持解压链接或特殊文件: " + entry.filename)
                if entry.is_dir():
                    path.mkdir(parents=True, exist_ok=True)
                else:
                    write_file(path, package.open(entry), mode)
    elif name.endswith((".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz", ".tbz2", ".tar.xz", ".txz")):
        with tarfile.open(archive, "r|*") as package:
            for entry in package:
                path = target_path(root, entry.name)
                if entry.isdir():
                    path.mkdir(parents=True, exist_ok=True)
                elif entry.isfile():
                    write_file(path, package.extractfile(entry), entry.mode)
                else:
                    raise ValueError("不支持解压链接或特殊文件: " + entry.name)
    else:
        opener = {".gz": gzip.open, ".bz2": bz2.open, ".xz": lzma.open}.get(archive.suffix.lower())
        if not opener:
            raise ValueError("不支持的压缩格式")
        write_file(target_path(root, archive.stem), opener(archive, "rb"), 0)


def main(archive, root):
    if not stat.S_ISREG(archive.lstat().st_mode):
        raise ValueError("请选择普通压缩文件")
    try:
        root.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("目标已存在，请刷新后重试: " + str(root)) from None
    try:
        extract(archive, root)
    except Exception:
        shutil.rmtree(root)
        raise


if __name__ == "__main__":
    try:
        main(Path(sys.argv[-2]), Path(sys.argv[-1]))
    except Exception as error:
        sys.exit(str(error))
