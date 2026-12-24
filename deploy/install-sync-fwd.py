"""更新 fwd 上已由 systemd 管理的云同步服务。"""

import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen


# 这些路径来自 fwd 上正在运行的 portico-sync.service。
SERVICE = "portico-sync.service"
APP_ROOT = Path("/opt/portico-sync")
DATABASE = Path("/var/lib/portico-sync/portico-sync.sqlite")
BACKUPS = Path("/var/backups/portico-sync")
NODE = "/usr/local/bin/node"
HEALTH_URL = "http://127.0.0.1:18787/healthz"
SOURCE_FILES = ("app.mjs", "index.mjs")
UPLOAD_OVERRIDE = Path("/etc/systemd/system/portico-sync.service.d/sshstar-uploads.conf")
UPLOAD_SETTINGS = b"[Service]\nEnvironment=SSHSTAR_SYNC_UNLIMITED_UPLOADS=1\n"


def run(*args, **options):
    return subprocess.run(args, check=True, **options)


def service_property(name):
    return run(
        "systemctl", "show", SERVICE, "--property", name, "--value",
        stdout=subprocess.PIPE, universal_newlines=True,
    ).stdout.strip()


def check_health():
    last_error = "服务未返回正常状态"
    for _ in range(20):
        try:
            with urlopen(HEALTH_URL, timeout=2) as response:
                if json.load(response)["status"] == "ok":
                    run("systemctl", "is-active", "--quiet", SERVICE)
                    return
        except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
            last_error = str(error)
        time.sleep(0.5)
    raise RuntimeError(f"{HEALTH_URL} 检查失败，{last_error}")


def replace_file(path, content):
    # 在目标目录写好临时文件，再一次替换，避免留下写到一半的文件。
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as pending:
        temporary = Path(pending.name)
        try:
            pending.write(content)
            pending.close()
            temporary.chmod(0o644)
            temporary.replace(path)
        finally:
            if temporary.exists():
                temporary.unlink()


def deploy(staging):
    if service_property("WorkingDirectory") != str(APP_ROOT):
        raise RuntimeError(f"{SERVICE} 的工作目录应为 {APP_ROOT}")
    pid = int(service_property("MainPID"))
    if pid <= 0:
        raise RuntimeError(f"{SERVICE} 当前未运行")
    environment = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    if os.fsencode(f"SSHSTAR_SYNC_DATABASE_PATH={DATABASE}") not in environment:
        raise RuntimeError(f"{SERVICE} 当前使用的数据库和预期路径 {DATABASE} 不一致")

    source = APP_ROOT / "src"
    candidate = {}
    for name in SOURCE_FILES:
        run(NODE, "--check", staging / name)
        candidate[name] = (staging / name).read_bytes()

    add_upload_override = not UPLOAD_OVERRIDE.exists()
    if not add_upload_override and UPLOAD_OVERRIDE.read_bytes() != UPLOAD_SETTINGS:
        raise RuntimeError(f"已有上传设置与发布配置不同，请检查 {UPLOAD_OVERRIDE}")
    if not add_upload_override and all((source / name).read_bytes() == data for name, data in candidate.items()):
        check_health()
        print(f"{SERVICE} 已运行本次发布的代码，服务状态正常", flush=True)
        return

    BACKUPS.mkdir(parents=True, exist_ok=True)
    backup = Path(tempfile.mkdtemp(prefix="sshstar-", dir=BACKUPS))
    for name in SOURCE_FILES:
        shutil.copy2(source / name, backup / name)
    # SQLite 的备份命令包含 WAL 中已提交的内容，备份时服务可以继续运行。
    run("sqlite3", "-readonly", "-cmd", ".timeout 10000", DATABASE,
        f".backup {backup / 'database.sqlite'}", timeout=90)
    print(f"已备份云同步服务代码和数据库到 {backup}", flush=True)

    try:
        run("systemctl", "stop", SERVICE)
        for name, content in candidate.items():
            replace_file(source / name, content)
        if add_upload_override:
            UPLOAD_OVERRIDE.parent.mkdir(parents=True, exist_ok=True)
            replace_file(UPLOAD_OVERRIDE, UPLOAD_SETTINGS)
            run("systemctl", "daemon-reload")
        run("systemctl", "start", SERVICE)
        check_health()
    except Exception as error:
        print(f"新版云同步服务启动或检查失败，开始恢复旧版，{error}", file=sys.stderr)
        try:
            run("systemctl", "stop", SERVICE)
            for name in SOURCE_FILES:
                replace_file(source / name, (backup / name).read_bytes())
            if add_upload_override and UPLOAD_OVERRIDE.exists():
                UPLOAD_OVERRIDE.unlink()
                run("systemctl", "daemon-reload")
            run("systemctl", "start", SERVICE)
            check_health()
        except Exception as rollback_error:
            raise RuntimeError(f"自动恢复失败，备份位于 {backup}，{rollback_error}") from rollback_error
        raise RuntimeError(f"已恢复部署前的服务，部署失败原因是 {error}") from error

    print(f"{SERVICE} 已重启，{HEALTH_URL} 返回正常状态", flush=True)


if __name__ == "__main__":
    try:
        with open("/run/lock/sshstar-sync-deploy.lock", "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError("fwd 上已有一个云同步发布正在运行")
            deploy(Path(__file__).resolve().parent)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"云同步部署失败，{error}")
