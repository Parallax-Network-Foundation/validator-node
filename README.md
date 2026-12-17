# Parallax Validator Node

Desktop client for the **Parallax Network** Tier 2 Validator Node.

> **Early phase.** The node currently mirrors your account state from the network
> (balance, mining status, trust score) and signs in by QR code from the mobile app.
> Participation in validator consensus is on the roadmap. See the whitepaper on the
> network site for the full node architecture (Mobile, Validator and Core nodes).

## Features

- **QR sign-in** from the Parallax mobile app, with a 6-digit confirmation code. No
  password on desktop.
- **Live mirror** of account state, including the app's mining animation (and an honest
  `INACTIVE` state when no cycle is running).
- **Secure session persistence** in the OS credential vault (Windows Credential Manager,
  macOS Keychain, Linux Secret Service).
- **Signed auto-update.** See [AUTO-UPDATE.md](AUTO-UPDATE.md).

## Tech

Built with [Tauri](https://tauri.app) (Rust core + web UI). The network layer and the
session token live on the Rust side, outside the webview.

## Development

Prerequisites: Node.js, Rust (stable; MSVC toolchain on Windows), and the
[Tauri system dependencies](https://tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run tauri dev
```

## Build

```bash
npm run tauri build
```

## Links

- Network: https://parallaxnetwork.xyz

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
