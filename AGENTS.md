## Build and Packaging

- **Frontend build:** `npm run build` runs TypeScript checking followed by the Vite production build.
- **Windows installer build:** `npm run tauri build` builds the frontend, compiles the Rust/Tauri application, and creates both MSI and NSIS installers.
- **Required Rust toolchain:** use Rust stable (MSVC on Windows). `rust-toolchain.toml` selects the stable channel. Run `rustup update stable` to update an existing installation.
- **Recommended PowerShell environment:**

  ```powershell
  $env:CARGO_INCREMENTAL = "0"
  $env:RUSTFLAGS = "-C lto=off -C embed-bitcode=no"
  npm run tauri build
  ```

- **Build artifacts:** `src-tauri/target/release/bundle/msi/sshStar_0.1.3_x64_en-US.msi` and `src-tauri/target/release/bundle/nsis/sshStar_0.1.3_x64-setup.exe`. The `target` directory is generated output and is not committed.
