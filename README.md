# OpenCode Desktop Voice

Native voice input and response-only text-to-speech for OpenCode Desktop.

The plugin adds a composer pill and palette commands for:

- **Local speech-to-text** with `whisper-cli`, inserting the transcript into the current composer.
- **Streaming text-to-speech** with Kokoro, starting while the assistant response is still arriving rather than waiting for the turn to finish.
- **Response-only reading**: only assistant response text is spoken. Reasoning/thinking, tool calls, tool arguments, and tool output are never sent to TTS.
- **Clean audio**: Kokoro WAV responses are sanitized before playback to remove trailing-silence impulse spikes, trim excess silence, and fade the edges so chunks do not end with clicks or pops.

Requires OpenCode Desktop with GUI plugin contract `1.22` (tested on `2.6.4`).

## Files

- `plugin.toml` — plugin manifest, contract version, capabilities, and the persistent `auto-speak` store.
- `init.js` — window-half implementation: composer pill, commands, Whisper STT, streaming Kokoro TTS, text filtering, and WAV cleanup.

## Requirements

- **OpenCode Desktop 2.6.4+** with plugin support (contract `1.22`).
- **Whisper.cpp** CLI (`whisper-cli`) plus a model, by default `~/.local/share/whisper-cpp/ggml-base.en.bin`.
- **Kokoro TTS** server exposing an OpenAI-compatible `POST /v1/audio/speech` endpoint, returning 16-bit WAV.
- Working audio output and microphone capture on the host, using the host's Audio service for capture and playback.
- Approval of the plugin's capabilities: `network`, `process`, and `microphone`.

## Installation

1. Place this folder at a stable path, for example:

   ```text
   ~/.config/opencode/plugins/voice-desktop
   ```

2. Register it in `~/.config/opencode/opencode.jsonc`:

   ```jsonc
   {
     "plugins": [
       {
         "package": "~/.config/opencode/plugins/voice-desktop"
       }
     ]
   }
   ```

   Use an absolute path if your Desktop build does not expand `~`. Plugin options are optional and can be placed under `"options"`:

   ```jsonc
   {
     "plugins": [
       {
         "package": "/home/you/.config/opencode/plugins/voice-desktop",
         "options": {
           "autoSpeak": true,
           "kokoroEndpoint": "http://127.0.0.1:8881/v1",
           "kokoroModel": "kokoro",
           "kokoroVoice": "af_heart",
           "whisperModel": "ggml-base.en.bin"
         }
       }
     ]
   }
   ```

3. Start or reload OpenCode Desktop. Approve **Enable plugin "Voice Desktop"** and its requested capabilities. The plugin requires re-approval after local source changes.

## Configuration

All options are optional.

| Option | Default | Description |
|---|---|---|
| `autoSpeak` | `true` | Read new assistant responses aloud automatically. The pill menu can also toggle this; the choice is saved in the global `auto-speak` store. |
| `kokoroEndpoint` | `http://127.0.0.1:8881/v1` | Base URL of the Kokoro API. A full `/audio/speech` URL is also accepted. |
| `kokoroModel` | `kokoro` | Value sent as `model` to `/v1/audio/speech`. |
| `kokoroVoice` | `af_heart` | Value sent as `voice`. |
| `kokoroApiKey` | `""` | Optional bearer token for the Kokoro endpoint. |
| `whisperModel` | `ggml-base.en.bin` | Model file name under `~/.local/share/whisper-cpp`, or an absolute/path-containing model path. |
| `whisperLanguage` | `""` | Whisper language code. When empty, uses `en` for `.en.bin` models and `auto` otherwise. |
| `whisperCli` | `""` | Optional path to the `whisper-cli` executable. Uses `whisper-cli` from `PATH` when empty. |
| `maxSpeechChars` | `900` | Maximum characters per Kokoro request (minimum 200). Text is split at sentence boundaries. |

The plugin sends speech requests as JSON with `model`, `input`, `voice`, and `response_format: "wav"`.

## Usage

Click the composer pill to open its menu:

- **Start voice input** / **Stop recording and transcribe** — records microphone audio, transcribes locally with Whisper, and inserts the text at the composer cursor.
- **Read last response** — reads the latest assistant response with Kokoro.
- **Stop speaking** — cancels synthesis and stops playback immediately.
- **Turn auto-read on/off** — toggles automatic streaming playback for new assistant responses.

The same actions are available as commands and slash commands:

- `Voice: Start/stop recording` — `mod+shift+space`, `/voice-record`
- `Voice: Read last response` — `/voice-speak`
- `Voice: Stop speaking`
- `Voice: Toggle auto-read` — `/voice-auto`

## Response-only speech behavior

- TTS subscribes only to `session.text.` and `session.execution.` events. Reasoning and tool events are not connected to the speech pipeline.
- Only assistant response text is queued. Markdown is converted to readable plain text; fenced code is announced as “Code block.” instead of read verbatim; emoji and pictographs are stripped before synthesis.
- Streaming speech begins as response text arrives and continues until the assistant turn completes. Failed, interrupted, or aborted turns stop speech, and old queued speech is dropped when execution restarts.
- Each Kokoro WAV is normalized before playback: the RIFF/data sizes are fixed, trailing silence is trimmed, isolated full-scale tail impulses are removed, and short fades are applied to both ends. This removes the end-of-clip click/pop some Kokoro responses otherwise produce.

## Privacy

The plugin has no telemetry. Microphone audio stays on the local machine and is sent only to the local Whisper process. Response text is sent only to the configured Kokoro endpoint. Keep private endpoints, API keys, and personal paths in your local OpenCode configuration and out of this repository.

## License

MIT
