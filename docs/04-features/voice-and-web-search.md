# Voice Interaction (ASR / TTS) & MCP-First Web Search

> **Scope**: Three-stage decoupled voice pipeline (Client-VAD → Local SenseVoice / Online ASR → Chat Input → Any Target Agent → Optional TTS) and MCP-first Web Search (SearXNG, Exa, Jina, Tavily, Brave via MCP Hub & OpenAPI—zero built-in search adapters).  
> **Status**: Voice — only browser-native dictation exists today (Web Speech API `SpeechRecognition` mic button in the chat composer, `packages/ui/src/components/ai-elements/prompt-input.tsx`) plus the `voice` credential `serviceType`; server ASR/TTS, `/api/voice/*`, `voice.*` settings, Client-VAD and the hotkey are planned. Web Search — MCP-first via MCP Hub is implemented; market presets ship SearXNG (OpenAPI), Exa, Jina, and Tavily (Brave and the `web-research` group template are planned).  
> **Related Specs**: [MCP Hub & Tool Governance](../03-protocols/mcp-hub.md) · [Credentials & Auth](../01-architecture/credentials-and-auth.md) · [Canvas, A2UI & Sharing](./canvas-artifacts-sharing.md)

---

## 1. Voice Interaction: Three-Stage Decoupled Pipeline (Planned, except browser dictation)

Nango deliberately adopts a **three-stage voice architecture** rather than binding chat to an end-to-end realtime voice LLM. Audio is transcribed into text inside the chat composer so the user can review/edit and dispatch to **any target model or external agent** freely.

```mermaid
flowchart LR
    Mic["Microphone + Client-VAD<br/>(Hotkey: Ctrl/Cmd+Shift+M)"] -->|"WAV / WebM audio"| API1["POST /api/voice/transcribe<br/>(RuntimeGateway)"]
    API1 --> ASR{"ASR Provider<br/>(settings.yaml + Vault)"}
    ASR -->|"Local Offline"| SV["SenseVoice HTTP / FunASR WS"]
    ASR -->|"Online / Compatible"| SDK1["Vercel AI SDK v7 transcribe()<br/>(OpenAI Whisper / gpt-4o-transcribe / Deepgram)"]
    SV & SDK1 -->|"text"| Composer["Chat Composer Input<br/>(User edits or auto-sends to ANY Agent)"]
    Composer -->|"Agent Reply"| Speak["Optional Play Button<br/>POST /api/voice/speak"]
    Speak --> TTS["Vercel AI SDK v7 generateSpeech()<br/>(OpenAI / Kokoro / Edge-TTS) or Browser Web Speech"]
```

### 1.1 ASR (Speech-to-Text) Backends
1. **Local Offline Primary (`sensevoice` / `funasr`)**:
   - Thin adapter targeting local `sensevoice-asr-server` (HTTP multipart) or FunASR (16 kHz 16-bit mono PCM over WebSocket).
   - Zero audio leaves the machine; uses `CredentialVault` with `authType: "none"` (no placeholder strings needed).
2. **Online / OpenAI-Compatible (`openai` / `deepgram` / compatible)**:
   - Uses **Vercel AI SDK v7 native `transcribe()`** (or standard `/v1/audio/transcriptions`), requiring only credential + model configuration—zero custom provider SDK wrappers.

### 1.2 TTS (Text-to-Speech) Backends
- **Online / OpenAI-Compatible** (`openai`, `kokoro`, `edge-tts` gateway): Uses **Vercel AI SDK v7 native `generateSpeech()`** (or `/v1/audio/speech`), streaming `audio/mpeg` back to the UI audio player.
- **Zero-Config Fallback**: Browser native `window.speechSynthesis` when no TTS credential is configured.
- **Implemented today (ASR fallback)**: The composer mic button uses the browser `SpeechRecognition` API (language from `navigator.language`) and appends the live transcript to the input; no audio reaches the daemon.

### 1.3 Configuration, Credentials & Boundaries
- **Settings (`~/Nango/space/config/settings.yaml`)**: `voice.vad.enabled`, `voice.asr.credentialRef`, `voice.asr.model`, `voice.asr.language`, `voice.tts.credentialRef`, `voice.tts.model`, `voice.tts.voice`.
- **Credentials**: Stored in `CredentialVault` under `serviceType: "voice"` (enum value already exists).
- **No Audio Bloat in Kernel**: Raw audio buffers are processed ephemerally in `RuntimeGateway` and **never persisted** into SQLite `run_event` or `BlobStore`.
- **Team Server Note**: When accessing a remote Team Server from a browser, Client-VAD microphone capture requires **HTTPS** (browser secure context). A single internal `sensevoice-asr-server` on the LAN can be shared by the whole team.

---

## 2. Web Search: MCP-First (Zero Built-In Search Adapters)

Following V2's **"MCP-first, no redundant built-in tools"** rule, V1's 5 custom search adapters (`exa`, `jina`, `searxng`, `tavily`, `brave`) are **retired** and replaced cleanly by [MCP Hub](../03-protocols/mcp-hub.md):

1. **Standard MCP Servers**: Exa MCP, Jina MCP (Search + Web Reader), Tavily MCP, Brave Search MCP, and SearXNG MCP connect directly over `stdio` or `streamable-http`—inheriting `AuthResolver` secret isolation, external output sanitization, `BlobStore` spill, and `SecurityGateway` governance automatically.
2. **Curated MCP Market Presets (`packages/domains/mcp-hub/src/market-catalog.ts`, `MCP_MARKET_CATALOG`)**:
   - Ships one-click templates for **SearXNG (`searxng-local`, local privacy-first)**, **Jina** (`jina-reader`), **Exa** (`exa-search`), and **Tavily** (`tavily-search`), alongside non-search presets (Playwright, Context7, GitHub). Planned: **Brave** and a pre-configured `web-research` virtual tool group.
3. **Zero-Process Local SearXNG Option (OpenAPI Ingestion)**:
   - For users running a local SearXNG instance without an extra MCP sidecar, the `searxng-local` preset uses `transport: "openapi"` (`baseUrl` / `specUrl` at `http://127.0.0.1:8080`, `toolFilter: ["read-only"]`), so read-only operations from the instance's OpenAPI spec are exposed as tools with zero custom TypeScript adapter code.
4. **Canvas Presentation (Planned)**: Final user-facing research results render in **Canvas** as A2UI citation cards (basic `List` / `Card` components), while intermediate background lookups stay collapsed inside the chat tool trace.

---

## 3. Implementation & Verification Checklist (P3 / P4)

1. **Voice (`packages/runtime/src/voice/` + `packages/ui`)**:
   - ~~Add `serviceType: "voice"` to `CredentialServiceTypeSchema`~~ (done); add `voice.*` keys to `CONFIG_DEFAULTS`.
   - Implement thin `transcribeAudio()` (SenseVoice / FunASR + AI SDK `transcribe`) and `synthesizeSpeech()` (AI SDK `generateSpeech`) wired to `POST /api/voice/transcribe` and `POST /api/voice/speak` in `RuntimeGateway`.
   - Port Client-VAD hook (`useStreamingASR`) and `Ctrl/Cmd+Shift+M` hotkey into `ChatPanel` composer.
2. **Web Search (`packages/domains/mcp-hub/`)**:
   - Done: SearXNG (OpenAPI preset), Jina, Exa, Tavily in `market-catalog.ts`. Planned: Brave, SearXNG MCP variant, and default `web-research` group template.

### Verification Gate
- **Voice tests**: Mock SenseVoice HTTP and OpenAI-compatible transcription return text to `/api/voice/transcribe`; `/api/voice/speak` streams audio; both routes enforce `LocalAuthManager` and never log secrets or persist audio to SQLite.
- **Web Search tests**: Local SearXNG OpenAPI preset resolves and executes through `McpHubToolProvider` with `requiresApproval: false` (`GET`) and external output sanitization applied.
