# sshStar

**产品官网与下载：[sshstar.123756.xyz](https://sshstar.123756.xyz/)**

sshStar is a compact Tauri desktop workspace for managing SSH servers. Each server can have multiple isolated sessions with its own terminal buffer, remote file location, selection, and AI conversation.

The desktop product, window title, and executable are named `sshStar` (`sshStar.exe` on Windows). Application data and credentials use the `com.sshstar.app` identifier. The Windows database is stored at `%APPDATA%/com.sshstar.app/sshStar.sqlite3`, and encryption keys and managed SSH private keys are stored at `~/.sshStar/`. The application starts with independent data and credentials under this identity.

## Linux x86_64

从 [GitHub Releases](https://github.com/1340896123/sshStart/releases/latest) 下载一种安装包。Ubuntu 或 Debian 使用 `sudo apt install ./sshStar_*_amd64.deb`，Fedora 使用 `sudo dnf install ./sshStar-*.x86_64.rpm`。使用 AppImage 时，先执行 `chmod +x sshStar_*_amd64.AppImage`，再启动该文件。v0.1.11 使用 Ubuntu 24.04 构建，需要 glibc 2.39 或更新版本。

保存 SSH 密码、私钥口令和 AI 密钥需要桌面会话中已解锁的 Secret Service，例如 GNOME Keyring。Linux 版的校验值在 `SHA256SUMS-linux-x86_64.txt` 中。在下载目录运行 `sha256sum --check --ignore-missing SHA256SUMS-linux-x86_64.txt` 可校验已下载的安装包。

## Included

- Server profiles grouped by environment, with password or private-key authentication
- Native Rust SSH PTY sessions rendered with xterm.js
- SFTP directory browsing, upload, download, file and folder creation, renaming, compression, extraction, and deletion
- OpenAI-compatible assistant with SSH command tools and visible reasoning summaries
- Configurable AI tool catalog in settings: terminal jobs, file/SFTP, system metrics, process/network diagnostics, Docker/systemd, logs, snippets, and risk checks
- High-risk AI command blocking; explicit `/run <command>` remains available to the operator
- Remote command changes follow the selected approval mode; request and reviewer modes keep an inline approval step for each command
- Secrets stored in the operating-system credential vault; all SQLite app state is encrypted at rest
- Optional end-to-end cloud sync for server profiles, settings, and referenced SSH private keys; the cloud receives only AES-256-GCM ciphertext
- SSH host-key verification through `~/.ssh/known_hosts`, including trust on first use

## 远程文件管理

在远程文件列表中右键可复制名称或路径、新建文件和文件夹、在新标签页打开目录。右键菜单和工具栏的删除操作一致。空目录直接删除，非空目录确认后才删除全部内容，普通文件单独确认。删除目录时不会跟随其中的符号链接。若中途遇到权限或网络错误，已删除的内容无法恢复。

同一 SSH 会话内的文件列表共用文件剪贴板，不同会话互相独立。选中文件或文件夹后，使用右键菜单或 Ctrl+C / Ctrl+X 复制或剪切，切换到目标标签页按 Ctrl+V，也可右键目标文件夹直接粘贴。复制后可以多次粘贴，剪切成功后自动清空，按 Esc 可取消。同名项自动加序号。复制在服务器上使用 `cp -a`，移动优先使用 SFTP，跨文件系统时需要远端支持 `mv -nT`。

右键压缩包可直接解压到同级的新目录，遇到同名项时自动加序号。远端需要 Python 3 和 SSH 命令执行权限。支持 ZIP、TAR、TAR.GZ、TAR.BZ2、TAR.XZ 及单文件 GZ、BZ2、XZ。包含链接、特殊文件或越界路径的压缩包会被拒绝。

## Run

```powershell
npm install
npm run tauri dev
```

The browser-only preview is available with `npm run dev`. It uses interactive demo terminal, file, and AI data; native SSH, SFTP, system credentials, and remote AI tools require Tauri.

## Windows 安装包与官网发布

在 Windows x64 安装 PowerShell 7（`pwsh`）、Node.js 24、Rust stable MSVC、Visual Studio C++ 生成工具和 WebView2。在仓库根目录执行 `npm ci` 后，按需要选择命令。

| 命令 | 结果 |
| --- | --- |
| `npm run build:win` | 构建一次桌面应用，将 NSIS EXE 和 MSI 安装包复制到 `output/release-v<版本号>/`。 |
| `npm run publish:win` | 自动运行 `build:win`，把本次 EXE 和 MSI 压缩为 ZIP，生成 SHA-256 校验文件并部署到 [官网](https://sshstar.123756.xyz/)。 |
| `npm run publish:win -- -PackageOnly` | 执行相同构建和官网打包，生成本地文件后停止，不连接发布服务器。 |

ZIP、`release.json` 和 `SHA256SUMS.txt` 与安装包放在同一个版本目录。官网部署包保存在 `output/website-deploy/`。重新构建桌面前端时，清空 `dist/` 不会影响这些文件。

发布使用本机已有的 SSH 别名 `fwd`，需要能够通过 `ssh -o BatchMode=yes fwd` 登录并部署网站。详见[官网部署说明](website/README.md)。版本取自 `package.json`、`src-tauri/tauri.conf.json` 和 `src-tauri/Cargo.toml`，三个版本应保持一致。命令不会修改版本号或创建 GitHub Release。

## Build

The independent product website lives in [`website/`](website/README.md). Run `npm run dev:website` for local development, `npm run build:website` to build it, and `npm run deploy:website` to publish it to the `fwd` SSH host. See the website README for dependency installation, release asset verification, and deployment details.

The AI runtime uses [Rig 0.47.2](https://github.com/0xPlaygrounds/rig/releases/tag/v0.47.2).
`rust-toolchain.toml` selects Rust stable. Run `rustup update stable` to update an existing installation.

```powershell
npm run build
$env:CARGO_INCREMENTAL = "0"
$env:RUSTFLAGS = "-C lto=off -C embed-bitcode=no"
npm run tauri build
```

AI settings accept endpoints implementing the OpenAI `chat/completions` schema and function tool calls. Providers that return `reasoning_content` are supported; otherwise sshStar requests a concise reasoning summary without exposing hidden chain-of-thought.

In **Settings → 模型提供商**, the left tree groups models under their providers. Select a provider to edit its Base URL, API mode (Chat Completions or Responses), and API key on the right; select a model to edit its ID, available reasoning levels, and default level. Add models manually or from the provider's model list. The tree supports collapsing providers and arrow-key navigation. The AI assistant composer switches between configured providers, models, and reasoning levels, remembering the last selection for each model. Existing single-provider settings migrate automatically; provider keys remain in the system credential store and are included only in encrypted cloud sync.

### 自动压缩上下文

在 **设置 → Agent** 中按实际模型填写「最大上下文」。自动压缩默认开启，阈值可设为 1%–100%，默认 80%。例如最大上下文为 128,000 Token 时，默认在预计输入达到 102,400 Token 时触发。这个比例用于决定何时开始压缩，不能保证单条超长输入一定能放进模型窗口。

每次发送消息或返回 SSH 命令结果前，sshStar 都会结合最近一次的输入用量和本次请求估算占用。达到阈值时，当前模型会在不调用 SSH 工具的情况下总结较早的记录。摘要会随会话保存，后续请求会复用它。原始聊天记录保持完整，关闭自动压缩后会恢复发送完整历史。

生成摘要会额外消耗 Token。模型无法生成可用摘要时，助手会改用本地摘录。点击输入框下方的「上下文用量」可查看阈值和最近一次压缩方式。

## 私钥保存与换机

使用私钥成功登录后，sshStar 会将目标服务器和已启用跳板机的私钥复制到当前用户的 `~/.sshStar`（Windows 为 `%USERPROFILE%\.sshStar`），并更新服务器配置和已打开会话的私钥路径。原文件保留，内容相同的外部私钥只保存一份。若原文件有口令，副本仍需同一口令。更换私钥时，在服务器编辑窗口重新指定新文件并成功登录即可。

应用数据同步和导出的服务器列表只记录私钥引用，导入时会按当前用户的目录解析。换机时，在原设备打开 **设置 → 云端同步 → 密钥文件同步**，输入加密口令并点击 **同步密钥**。在新设备登录同一账号，使用相同口令同步密钥，即可恢复文件。也可以在两台设备间自行安全迁移对应的 `ssh-*.key` 文件。请保管好应用目录中的私钥副本。

## AI 会话增量同步

建议先升级同步服务，再升级所有桌面客户端。新版服务启动后会自动创建会话表。客户端首次同步时逐条加密迁移旧会话，完成后才从配置快照中移除会话正文。旧服务仍可使用完整快照同步。旧客户端无法读取已经拆分的会话。

应用启动、恢复联网和手动同步时检查版本。编辑配置后约 2 秒、AI 回复结束后约 3 秒合并同步。流式输出和审批过程保留在本机。历史列表分批展示，每批 30 条。删除单条会话会同步到其他设备。网络失败后依次等待 5 秒、15 秒和 60 秒重试。

完整接口、兼容方式及清除规则见 [同步协议](server/docs/sync-data-contract.md)。

## Cloud sync service contract

Cloud sync is intentionally backend-agnostic. Configure the API root in Settings → Cloud Sync (or set `VITE_SSHSTAR_SYNC_API_URL` before building). The service must expose:

- `POST /auth/register` and `POST /auth/login` with `{ "email": string, "password": string }`, returning `{ "token": string, "refreshToken": string, "email": string, "expiresAt": number, "refreshExpiresAt": number }`. Expiration values are Unix seconds; an `accessToken` field is also accepted in place of `token`.
- `POST /auth/refresh` with `{ "accessToken": string, "refreshToken": string }`, returning the same token response. The access token may be expired, but its signature and session must match the valid refresh token. Return `401` only when the token pair cannot renew the session.
- `GET /sync/data` with a bearer token, returning `{ "ciphertext": string, "updatedAt": number }`; return `404` when the account has no snapshot yet.
- `PUT /sync/data` with a bearer token and `{ "ciphertext": string, "updatedAt": number, "expectedUpdatedAt"?: number | null }`. When `expectedUpdatedAt` is supplied, return `409` if the current version differs.
- `DELETE /sync/data` with a bearer token to remove the application snapshot.
- `GET /sync/keys` with a bearer token, returning `{ "ciphertext": string, "updatedAt": number }`; return `404` before the first key backup.
- `PUT /sync/keys` with a bearer token and `{ "ciphertext": string, "updatedAt": number, "expectedUpdatedAt"?: number | null }`. When `expectedUpdatedAt` is supplied, return `409` if the current version differs.
- `DELETE /sync/keys` with a bearer token to remove the encrypted key backup.
- `DELETE /sync` with a bearer token to remove both snapshots.

In **设置 → 云端同步 → 密钥文件同步**, enter the same passphrase (8–256 characters) on each device and select **同步密钥**. The desktop decrypts the existing backup, merges keys from both devices, uploads only if the backup changes, and restores missing local files. If two SSH keys share a name but differ, rename the local file and retry. When restoring a different account key, the desktop checks it against the cloud snapshot if one exists and keeps the previous key locally as `cloud.key.<id>.bak`. Restoring keys also refreshes application data.

Application snapshot ciphertext uses a dedicated AES-256-GCM key stored at `~/.sshStar/cloud.key`; `~/.sshStar/sync.key` remains local to the device and encrypts its SQLite state. Key backups contain `cloud.key`, other managed `~/.sshStar/*.key` files, and private keys referenced by server and jump-host profiles, but never upload the device-local `sync.key`. Backups containing `sync.key` are rejected. Referenced keys are copied into the managed `~/.sshStar` directory, and synchronized profiles use portable key paths that resolve against each device's home directory. Key backups are independently encrypted with AES-256-GCM using a PBKDF2-SHA256 key derived from the user's custom passphrase. Neither encryption key nor passphrase is sent to the service. Authentication passwords should be hashed by the service and must not be stored as plaintext.

The desktop stores both authentication tokens together in the operating-system credential vault, bound to the issuing API root. When a sync request returns `401`, it refreshes the access token and retries the original request once, including the original upload body and expected version. Concurrent failures reuse a completed refresh. Temporary network/server failures preserve the saved session; a rejected refresh or a second `401` requires login. App restarts and upgrades reuse the saved session.

Desktop clients merge cloud snapshots before uploading them. Server profiles use per-record logical revisions, the server list order has its own revision, and groups, collapsed state, and settings use category revisions. Profiles that exist on only one device are retained, explicit server deletions are synchronized with tombstones, and conditional writes retry after concurrent updates instead of overwriting another device's snapshot.

## Included cloud sync backend

The repository includes a self-hosted implementation in `server/`. It uses Node.js 24's built-in HTTP, cryptography, and SQLite support, hashes passwords with scrypt, issues 15-minute HMAC-SHA256 access tokens and 30-day refresh tokens, rate-limits authentication attempts, and stores application snapshots and key backups per account without decrypting them. Successful refreshes extend the refresh lifetime by 30 days; refresh tokens are stored only as SHA-256 hashes in SQLite.

```powershell
$env:SSHSTAR_SYNC_TOKEN_SECRET = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
npm run sync-server
```

Configure the desktop app with `http://127.0.0.1:8787` for local development. For a public deployment, serve it behind HTTPS. See `server/README.md` for environment variables, Docker usage, and tests.

运行 `npm run publish:fwd` 可一并部署云同步服务和产品官网。脚本先运行服务端测试、备份代码和 SQLite 数据库、更新 `portico-sync.service` 并检查 [云同步服务状态](https://sshdw.123756.xyz/healthz)，然后构建和发布官网，沿用线上已有的 Windows 安装包。发布机需要 PowerShell 7、OpenSSH、tar 和可免交互登录 fwd 的管理员账号。要更新官网提供的 Windows 安装包，运行 `npm run publish:win`。

使用 Docker Compose 自托管云同步服务可参阅[部署说明](docs/docker-sync-deployment.md)。
