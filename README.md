# Live2D Companion (`live2d-companion`)

Interactive WebGL 2.5D / Cubism Live2D teacher companion plugin for [LearnHarness](https://github.com/amosblomqvist/learnharness) (`>= 0.9.3`), with built-in local **Kokoro-82M** & **Edge Neural TTS**, **60fps real-time RMS audio lip-sync**, and 46 pre-rendered voice lines.

![Live2D Companion Expressions](docs/preview.png)

> License: **MIT + No Capture License (`MITNC-1.1` / `LicenseRef-MITNC-1.1`)** — source-available (not OSI Open Source). See [LICENSE](LICENSE).

## Features / 核心功能

- **Dual Live2D Rendering Engines / 双引擎渲染**
  - **Built-in WebGL 2.5D soft-body layered engine** (44 sprite layers, gaze tracking, breathing, hair/clothing sway, head-pat rubbing, cheek pinch/poke, glasses glint & toggle, bond progression).
  - **Optional Cubism 4/5 WebGL runtime** (`assets/cubism-runtime.js`, lazy-loaded via PixiJS v7 + `pixi-live2d-display-lipsyncpatch` only when you switch to Cubism mode and supply `.model3.json` + `live2dcubismcore.min.js`).
- **4 Presentation Modes / 4 种展示形态**
  - **Bottom Podium Roam (`roam`)**: Non-blocking (`pointer-events: none` container) bottom roaming companion inside active sessions.
  - **Native Right Side Panel (`panel`)**: Docks cleanly into LearnHarness's resizable right split via `ctx.registerSidePanel`.
  - **Draggable Floating Window (`floating`)**: Resizable bottom-right floating companion card.
  - **Focus Interactive Stage**: Full-body overlay via `ctx.ui.openSurface` with multi-zone touch hints and expression previews.
- **Built-in TTS & 60fps Audio Lip-Sync / 内置语音与口型同步**
  - **Edge Neural TTS** (natural Chinese/English voices via `uv`, no API key required).
  - **Kokoro-82M v1.1-zh offline neural TTS** (on-demand ~380 MB download to plugin data; automatically reuses `<learning-data>/tts-models/kokoro-v1.1-zh` when already present).
  - **macOS `/usr/bin/say`** zero-download fallback on macOS.
  - **Browser SpeechSynthesis** fallback on any platform.
  - **46 pre-rendered MP3 voice lines** for instant zero-latency companion bubbles.
  - Streaming sentence chunker (skips or announces fenced code blocks & display LaTeX).
- **Native Session Integration / 会话集成**
  - Compact top-bar toggle (`registerTopBarItem`) + keyboard shortcut (`alt+c`).
  - Per-message **朗读 / 停止朗读** buttons via `registerTranscriptEntryAction`.
  - Selection toolbar **朗读选中** action via `registerSelectionAction`.
  - Passive `registerSubmissionInterceptor` observer for quiz/practice reactions (never mutates learner submissions).
  - Dedicated Settings page (`registerSettings`).

## Prerequisites & Runtime Notes / 依赖与运行时说明

- **LearnHarness `0.9.3` or newer** (Community plugins enabled).
- **Optional [`uv`](https://docs.astral.sh/uv/)**: Needed only for the Edge Neural and Kokoro-82M Python workers spawned by `backend.cjs` on demand. Without `uv`, macOS `say` and browser speech still work immediately.
- **Network / Local Process Notes**:
  - Edge Neural TTS sends spoken sentence chunks to Microsoft Edge TTS via `edge-tts`.
  - Kokoro-82M downloads model weights (~380 MB from Hugging Face / GitHub Releases) only when triggered.
  - Roam/Floating overlays attach a non-blocking session portal on `document.body` (cleaned up on navigation, close, or deactivation).

## Installation / 安装方式

### Option 1: Prebuilt Release ZIP (Recommended / 推荐)

1. Download `live2d-companion-1.0.0.zip` from [Releases](../../releases/latest).
2. Open LearnHarness → **Settings → Community plugins** → disable Restricted mode → open the `plugins/` folder.
3. Extract the ZIP contents into `<plugins-dir>/live2d-companion/dist/` (so `dist/manifest.json` exists directly inside `dist/`).
4. Click **Refresh**, then enable **Live2D Companion**.

*(Once listed in the official catalog, it will also be installable directly from **Browse**.)*

### Option 2: Build from Source / 源码构建

Requires LearnHarness Plugin API v1 `.sdk/` declarations (either copy `types/` from the downloaded authoring skill into `.sdk/`, or point `LEARNHARNESS_REPO` at a local checkout):

```sh
git clone https://github.com/xingBaGan/learnharness-live2d-companion.git
cd learnharness-live2d-companion
npm run sdk   # uses LEARNHARNESS_REPO (default: ../learnharness)
npm install
npm run typecheck && npm test && npm run build
npm run install:local -- "<path-to-learnharness-plugins-dir>"
```

## Development / 开发命令

- `npm run typecheck` — TypeScript strict check
- `npm test` — unit tests (reaction engine, roaming physics, touch/bond, TTS sanitizer & chunker)
- `npm run build` — bundles `dist/main.js`, `dist/assets/cubism-runtime.js`, `dist/backend.cjs`, `dist/styles.css`, and assets
- `npm run install:local -- "<plugins-dir>"` — safe atomic install into `<plugins-dir>/live2d-companion/dist`

## License / 许可证

Licensed under the **MIT + No Capture License (`MITNC-1.1`)** (`LicenseRef-MITNC-1.1`). Source-available; not OSI Open Source. See [LICENSE](LICENSE).
