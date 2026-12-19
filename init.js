"use strict";

// OpenCode Desktop GUI plugin (contract 1.22).
// Window half only: adds a composer pill, palette commands, local Whisper
// speech-to-text, and streaming response-only Kokoro text-to-speech.

const plugin = require("@opencode/plugin");

const DEFAULTS = {
  autoSpeak: true,
  kokoroEndpoint: "http://127.0.0.1:8881/v1",
  kokoroModel: "kokoro",
  kokoroVoice: "af_heart",
  kokoroApiKey: "",
  whisperModel: "ggml-base.en.bin",
  whisperLanguage: "",
  whisperCli: "",
  maxSpeechChars: 900,
};

function option(options, key) {
  const value = options ? options[key] : undefined;
  return value === undefined || value === null || value === "" ? DEFAULTS[key] : value;
}

function errorMessage(error) {
  return String((error && error.message) || error || "Unknown error");
}

function baseStatus() {
  return "Ready";
}

function joinPath(dir, name) {
  const base = String(dir || "").replace(/\/+$/, "");
  const rest = String(name || "").replace(/^\/+/, "");
  return base ? base + "/" + rest : rest;
}

function lastLine(text) {
  const lines = String(text || "").trim().split(/\r?\n/).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

// Remove emoji/pictographs (including ZWJ sequences, skin tones, flags and
// keycaps) so the TTS engine never tries to pronounce them.
function stripEmoji(input) {
  return String(input || "")
    .replace(/[0-9#*]\uFE0F?\u20E3/g, " ")
    .replace(
      /(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})(?:\uFE0F|\uFE0E)?(?:\u200D(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})(?:\uFE0F|\uFE0E)?)*/gu,
      " ",
    )
    .replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, " ")
    .replace(/[\uFE0E\uFE0F\u200D\u20E3\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}]/gu, "");
}

// Kokoro streams WAV with placeholder 0xFFFFFFFF size fields and appends a
// couple of isolated full-scale impulses in the trailing silence. They are
// inaudible as tones but make a sharp click/pop through speakers. Normalize
// the WAV header, trim trailing silence, remove isolated tail impulses and
// fade the edges so every chunk starts and ends cleanly.
function cleanWavBytes(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || []);
  if (bytes.length < 44) return bytes;
  const tagAt = (offset) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (tagAt(0) !== "RIFF" || tagAt(8) !== "WAVE") return bytes;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let fmt = null;
  let dataHeader = -1;
  let dataStart = -1;
  let declaredDataSize = 0;
  while (offset + 8 <= bytes.length) {
    const tag = tagAt(offset);
    const size = view.getUint32(offset + 4, true);
    if (tag === "fmt " && offset + 8 + 16 <= bytes.length) {
      fmt = {
        format: view.getUint16(offset + 8, true),
        channels: view.getUint16(offset + 10, true),
        sampleRate: view.getUint32(offset + 12, true),
        bits: view.getUint16(offset + 22, true),
      };
    }
    if (tag === "data") {
      dataHeader = offset;
      dataStart = offset + 8;
      declaredDataSize = size;
      break;
    }
    if (size > bytes.length - offset - 8) break;
    offset += 8 + size + (size & 1);
  }
  if (
    !fmt ||
    dataHeader < 0 ||
    dataStart > bytes.length ||
    fmt.format !== 1 ||
    fmt.bits !== 16 ||
    (fmt.channels !== 1 && fmt.channels !== 2) ||
    !fmt.sampleRate
  ) {
    return bytes;
  }

  let dataBytes = bytes.length - dataStart;
  if (declaredDataSize > 0 && declaredDataSize < dataBytes) {
    dataBytes = declaredDataSize;
  }
  const frameBytes = 2 * fmt.channels;
  dataBytes -= dataBytes % frameBytes;
  const totalFrames = dataBytes / frameBytes;
  if (!totalFrames) return bytes;

  const pcm = new Uint8Array(dataBytes);
  pcm.set(bytes.subarray(dataStart, dataStart + dataBytes));
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, dataBytes / 2);

  // Keep everything through the last block that contains real audio material.
  const block = Math.max(1, Math.round(fmt.sampleRate * 0.01));
  let framesToKeep = totalFrames;
  for (let end = totalFrames; end > 0; end -= block) {
    const start = Math.max(0, end - block);
    let active = 0;
    for (let f = start; f < end; f++) {
      const base = f * fmt.channels;
      let peak = Math.abs(samples[base]);
      if (fmt.channels === 2) peak = Math.max(peak, Math.abs(samples[base + 1]));
      if (peak > 48) active++;
    }
    if (active >= 3) {
      framesToKeep = end;
      break;
    }
  }

  // Defensively mute any isolated impulse left inside the last 40 ms.
  const spikeStart = Math.max(0, framesToKeep - Math.round(fmt.sampleRate * 0.04));
  for (let f = spikeStart; f < framesToKeep; f++) {
    const base = f * fmt.channels;
    for (let c = 0; c < fmt.channels; c++) {
      const value = samples[base + c];
      if (Math.abs(value) < 200) continue;
      let surrounded = false;
      for (let d = -3; d <= 3; d++) {
        if (!d) continue;
        const other = f + d;
        if (other < spikeStart || other >= framesToKeep) continue;
        if (Math.abs(samples[other * fmt.channels + c]) > Math.max(40, Math.abs(value) * 0.08)) {
          surrounded = true;
          break;
        }
      }
      if (!surrounded) samples[base + c] = 0;
    }
  }

  // Short fades at both ends remove any residual discontinuity. The final
  // sample is zero, so playback ends in silence instead of a click.
  const fadeOut = Math.min(Math.round(fmt.sampleRate * 0.008), framesToKeep);
  for (let i = 0; i < fadeOut; i++) {
    const gain = 1 - (i + 1) / fadeOut;
    const base = (framesToKeep - fadeOut + i) * fmt.channels;
    samples[base] = Math.round(samples[base] * gain);
    if (fmt.channels === 2) samples[base + 1] = Math.round(samples[base + 1] * gain);
  }
  const fadeIn = Math.min(Math.round(fmt.sampleRate * 0.002), framesToKeep);
  for (let i = 0; i < fadeIn; i++) {
    const gain = (i + 1) / fadeIn;
    const base = i * fmt.channels;
    samples[base] = Math.round(samples[base] * gain);
    if (fmt.channels === 2) samples[base + 1] = Math.round(samples[base + 1] * gain);
  }

  const keepBytes = framesToKeep * frameBytes;
  const out = new Uint8Array(dataStart + keepBytes);
  out.set(bytes.subarray(0, dataStart), 0);
  out.set(pcm.subarray(0, keepBytes), dataStart);
  const outView = new DataView(out.buffer);
  outView.setUint32(4, out.length - 8, true);
  outView.setUint32(dataHeader + 4, keepBytes, true);
  return out;
}

// Convert assistant Markdown into readable plain text. Fenced code is never
// read out; the listener hears "Code block." instead.
function markdownToSpeech(input) {
  let text = String(input || "");
  text = text.replace(/```[\s\S]*?```/g, " Code block. ");
  text = text.replace(/~~~[\s\S]*?~~~/g, " Code block. ");
  text = text.replace(/```[\s\S]*$/g, " Code block. ");
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => (alt ? alt : " image "));
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s{0,3}>\s?/gm, "");
  text = text.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, "");
  text = text.replace(/^\s{0,3}(?:[-*_]\s*){3,}$/gm, " ");
  text = text.replace(/^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/gm, " ");
  text = text.replace(/\|/g, " ");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/`+/g, " ");
  text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
  text = text.replace(/(\*|_)(.*?)\1/g, "$2");
  text = text.replace(/~~(.*?)~~/g, "$1");
  text = text.replace(/~+/g, " ");
  text = stripEmoji(text);
  text = text.replace(/\b([a-z][a-z0-9]*)([A-Z][A-Za-z0-9]*)\b/g, "$1 $2");
  text = text.replace(/\b([A-Za-z0-9]+)_([A-Za-z0-9_]+)\b/g, (_m, a, b) => a + " " + b.replace(/_/g, " "));
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/\s+([.,!?;:])/g, "$1");
  return text;
}

// Split long text into sentence-sized chunks so Kokoro requests stay small and
// playback starts quickly.
function chunkText(text, maxChars) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks = [];
  let rest = clean;
  while (rest.length > maxChars) {
    let cut = -1;
    const window = rest.slice(0, maxChars + 1);
    for (let i = maxChars; i >= Math.floor(maxChars * 0.4); i--) {
      if (/[.!?]/.test(window[i - 1] || "") && (i >= window.length || /\s/.test(window[i] || ""))) {
        cut = i;
        break;
      }
    }
    if (cut === -1) {
      const space = rest.lastIndexOf(" ", maxChars);
      cut = space > Math.floor(maxChars * 0.4) ? space : maxChars;
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

// Prevent incremental cuts from splitting surrogate pairs or trailing emoji
// joiners/modifiers across chunks.
function codePointBefore(text, index) {
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return { cp: ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000, length: 2 };
    }
  }
  return { cp: low, length: 1 };
}

function safeTextCut(text, index) {
  let cut = Math.max(0, Math.min(index, text.length));
  while (cut > 0) {
    if (cut < text.length) {
      const a = text.charCodeAt(cut - 1);
      const b = text.charCodeAt(cut);
      if (a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) {
        cut--;
        continue;
      }
    }
    const before = codePointBefore(text, cut);
    if (
      before.cp === 0x200d ||
      before.cp === 0xfe0f ||
      before.cp === 0xfe0e ||
      (before.cp >= 0x1f3fb && before.cp <= 0x1f3ff)
    ) {
      cut -= before.length;
      continue;
    }
    break;
  }
  return cut;
}

const SPEECH_STREAM_MAX = 180;
const SPEECH_STREAM_MIN = 80;

// Find the next speakable chunk boundary for a live text stream. Sentence
// endings and line breaks flush quickly; long unpunctuated clauses fall back
// to strong pauses or a word boundary so playback starts while text is still
// being generated.
function findSpeechCut(text, force) {
  const n = text.length;
  if (!n) return 0;
  let best = -1;

  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (ch === "\n") {
      best = i + 1;
      break;
    }
    if (ch === "." || ch === "!" || ch === "?" || ch === "…") {
      let j = i + 1;
      while (j < n && /[.!?…"'”’)\]}*_`]/.test(text[j])) j++;
      if (j < n && /\s/.test(text[j])) {
        best = j;
        break;
      }
      if (j >= n) break;
      i = j - 1;
    }
  }

  const scanLimit = best > 0 ? best : n;
  for (let i = 0; i < scanLimit; i++) {
    const ch = text[i];
    if (ch === ";" || ch === ":" || ch === "—" || ch === "–") {
      if (i + 1 >= 32) {
        const next = text[i + 1];
        if (ch === "—" || ch === "–" || next === undefined || /\s/.test(next)) {
          const cut = i + 1;
          if (best < 0 || cut < best) best = cut;
          break;
        }
      }
    } else if (ch === "," && i + 1 >= 90) {
      const next = text[i + 1];
      if (next === undefined || /\s/.test(next)) {
        const cut = i + 1;
        if (best < 0 || cut < best) best = cut;
        break;
      }
    }
  }

  if (force) return best > 0 ? best : n;
  if (best > 0 && best <= SPEECH_STREAM_MAX) return best;
  if (n < SPEECH_STREAM_MIN) return -1;

  const limit = Math.min(n, SPEECH_STREAM_MAX);
  for (let i = limit; i >= SPEECH_STREAM_MIN; i--) {
    if (/\s/.test(text[i] || "")) return safeTextCut(text, i);
  }
  if (n >= SPEECH_STREAM_MAX) {
    for (let i = limit - 1; i >= 1; i--) {
      if (/\s/.test(text[i])) return safeTextCut(text, i);
    }
    return safeTextCut(text, limit);
  }
  return -1;
}

// Incrementally turn streamed assistant Markdown into speakable plain text.
// Fenced code blocks are skipped as they arrive (only a short "Code block."
// marker is spoken), and normal text is emitted at natural boundaries.
function createMarkdownSpeechStream(emit) {
  let markdown = "";
  let line = "";
  let atLineStart = true;
  let fence = "";
  let skipOpeningLine = false;
  let fedAny = false;
  let ended = false;

  function emitSpoken(raw) {
    const spoken = markdownToSpeech(raw);
    if (spoken) emit(spoken);
  }

  function flush(force) {
    while (markdown.length) {
      const cut = findSpeechCut(markdown, force);
      if (!cut || cut <= 0) break;
      const raw = markdown.slice(0, cut);
      markdown = markdown.slice(cut);
      emitSpoken(raw);
    }
  }

  function classifyLineStart() {
    const s = line;
    let idx = 0;
    while (idx < s.length && idx < 3 && s[idx] === " ") idx++;
    if (idx === s.length) return "wait";
    const ch = s[idx];
    if (ch !== "`" && ch !== "~") return "normal";
    let run = idx;
    while (run < s.length && s[run] === ch) run++;
    if (run - idx >= 3) return "fence-open";
    if (run >= s.length) return "wait";
    return "normal";
  }

  function openFence() {
    const match = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    fence = match ? match[1][0] : "`";
    skipOpeningLine = true;
    line = "";
    atLineStart = false;
    emitSpoken("Code block.");
  }

  function feedChar(ch) {
    if (fence) {
      if (skipOpeningLine) {
        if (ch === "\n") {
          skipOpeningLine = false;
          line = "";
        }
        return;
      }
      if (ch === "\n") {
        const candidate = line;
        line = "";
        const match = candidate.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (match && match[1][0] === fence) {
          fence = "";
          atLineStart = true;
        }
        return;
      }
      line += ch;
      return;
    }

    if (atLineStart) {
      line += ch;
      const kind = classifyLineStart();
      if (kind === "wait") return;
      if (kind === "fence-open") {
        openFence();
        return;
      }
      markdown += line;
      line = "";
      atLineStart = false;
      flush(false);
      return;
    }

    markdown += ch;
    if (ch === "\n") {
      atLineStart = true;
      line = "";
    }
    flush(false);
  }

  return {
    feed(delta) {
      if (ended) return;
      const text = String(delta || "");
      if (!text) return;
      fedAny = true;
      for (let i = 0; i < text.length; i++) feedChar(text[i]);
    },
    end() {
      if (ended) return;
      ended = true;
      if (!fence) {
        if (atLineStart && line) {
          markdown += line;
          line = "";
          atLineStart = false;
        }
        flush(true);
      }
      markdown = "";
      line = "";
      fence = "";
    },
    hasFed() {
      return fedAny;
    },
  };
}

// Extract only assistant *response* text parts. Reasoning/thinking and tool
// parts are deliberately ignored.
function assistantText(message) {
  if (!message || message.type !== "assistant" || !Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
}

module.exports = plugin.defineWindow((ctx) => {
  const options = ctx.options || {};
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Http = ctx.GetService("Http");
  const Audio = ctx.GetService("Audio");
  const Process = ctx.GetService("Process");
  const Store = ctx.GetService("Store");
  const Toast = ctx.GetService("Toast");
  const Composer = ctx.GetService("Composer");
  const App = ctx.GetService("App");

  const state = {
    autoSpeak: option(options, "autoSpeak") !== false,
    recording: false,
    transcribing: false,
    speaking: false,
    status: "Starting",
  };

  let disposed = false;
  let pillContribution = null;
  const changed = ctx.CreateSignal();

  function refresh() {
    if (disposed) return;
    try {
      changed.Fire();
    } catch {}
    if (pillContribution) {
      try {
        pillContribution.Refresh();
      } catch {}
    }
  }

  function update(patch) {
    let dirty = false;
    for (const key of Object.keys(patch)) {
      if (state[key] !== patch[key]) {
        state[key] = patch[key];
        dirty = true;
      }
    }
    if (dirty) refresh();
  }

  function reportError(message) {
    const text = String(message || "Unknown error");
    try {
      console.warn("voice-desktop:", text);
    } catch {}
    try {
      Toast.Error("Voice", text);
    } catch {}
    if (!state.recording && !state.transcribing && !state.speaking) {
      update({ status: baseStatus() });
    }
  }

  // ---- Persistent auto-read preference -----------------------------------

  let autoStore = null;
  try {
    autoStore = Store.Value("auto-speak", state.autoSpeak);
    state.autoSpeak = Boolean(autoStore.Get());
  } catch (error) {
    try {
      console.warn("voice-desktop: could not open auto-speak store", errorMessage(error));
    } catch {}
  }

  function applyAutoSpeak(next) {
    const prev = state.autoSpeak;
    state.autoSpeak = next;
    if (!next && prev && autoSpeechGen !== null && autoSpeechGen === speakGen) {
      if (autoSpeechSessionID) autoSuppressed.add(autoSpeechSessionID);
      stopSpeech(true);
    }
    refresh();
  }

  if (autoStore && autoStore.Changed) {
    autoStore.Changed.Connect(() => {
      let next = false;
      try {
        next = Boolean(autoStore.Get());
      } catch {}
      applyAutoSpeak(next);
    });
  }

  function setAutoSpeak(next) {
    const value = Boolean(next);
    if (autoStore) {
      try {
        autoStore.Set(value);
      } catch {}
    }
    applyAutoSpeak(value);
  }

  // ---- Transcript insertion ----------------------------------------------

  function insertTranscript(text) {
    if (!text) return;
    if (!Composer.Active()) {
      reportError("Open a session to insert the transcript");
      return;
    }
    Composer.InsertText(text);
    Composer.Focus();
  }

  // ---- Speech-to-text ----------------------------------------------------

  const whisperModelOption = String(option(options, "whisperModel"));
  const whisperCliOption = String(option(options, "whisperCli") || "").trim();
  let homePromise = null;
  let whisperModelPath = null;

  function getHome() {
    if (!homePromise) {
      homePromise = Process.RunAsync({
        program: "/bin/sh",
        args: ["-c", 'printf "%s" "$HOME"'],
        timeout: 5,
      })
        .then((result) => (result && result.ok ? String(result.stdout || "").trim() : ""))
        .catch(() => "");
    }
    return homePromise;
  }

  async function resolveWhisperModelPath() {
    if (whisperModelPath) return whisperModelPath;
    const value = whisperModelOption;
    if (value.startsWith("/") || value.includes("/") || value.includes("\\")) {
      whisperModelPath = value;
      return whisperModelPath;
    }
    const home = await getHome();
    whisperModelPath = home
      ? joinPath(joinPath(home, ".local/share/whisper-cpp"), value)
      : value;
    return whisperModelPath;
  }

  async function runWhisper(args) {
    if (whisperCliOption) {
      return Process.RunAsync({ program: whisperCliOption, args, timeout: 180 });
    }
    const first = await Process.RunAsync({ program: "whisper-cli", args, timeout: 180 });
    if (first && first.ok) return first;
    if (first && first.error) {
      const home = await getHome();
      if (home) {
        const fallback = joinPath(joinPath(home, ".local/bin"), "whisper-cli");
        const second = await Process.RunAsync({ program: fallback, args, timeout: 180 });
        if (second && !second.error) return second;
      }
    }
    return first;
  }

  let tempSeq = 0;
  const activeTempFiles = new Set();

  async function transcribeWav(bytes) {
    if (!bytes || bytes.length <= 44) {
      reportError("No audio was captured (is another app using the microphone?)");
      return;
    }
    let name = "";
    let written = false;
    try {
      const modelPath = await resolveWhisperModelPath();
      const language = String(
        option(options, "whisperLanguage") || (/\.en\.bin$/i.test(modelPath) ? "en" : "auto"),
      );
      name = "rec-" + Date.now() + "-" + ++tempSeq + ".wav";
      activeTempFiles.add(name);
      const writeResult = await App.WriteDataFileAsync(name, bytes, { temp: true });
      if (!writeResult || !writeResult.ok) {
        throw new Error("Could not write recording file" + (writeResult && writeResult.error ? ": " + writeResult.error : ""));
      }
      written = true;
      const wavPath = joinPath(App.TempDir(), name);
      const result = await runWhisper([
        "-m",
        modelPath,
        "-f",
        wavPath,
        "-l",
        language,
        "-np",
        "-nt",
      ]);
      if (!result) {
        throw new Error("whisper-cli did not return a result");
      }
      if (!result.ok) {
        const stderr = String(result.stderr || "");
        const langError = stderr.match(/error: unknown language '([^']+)'/);
        if (langError) throw new Error("Unknown whisper language: " + langError[1]);
        const detail =
          lastLine(stderr) || result.error || "whisper-cli exited (" + String(result.code) + ")";
        throw new Error(detail);
      }
      const text = String(result.stdout || "")
        .replace(/\[[^\]]*\]/g, " ")
        .replace(/\([^)]*\)/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) {
        reportError("No speech detected");
        return;
      }
      insertTranscript(text);
    } catch (error) {
      reportError(errorMessage(error));
    } finally {
      if (name) activeTempFiles.delete(name);
      if (written) {
        try {
          await App.DeleteDataFileAsync(name, { temp: true });
        } catch {}
      }
    }
  }

  let capture = null;
  let captureStarting = null;
  let captureStartCancelled = false;

  async function startRecording() {
    if (state.recording || state.transcribing || capture || captureStarting) return;
    const sessionID = currentSessionID();
    if (sessionID) autoSuppressed.add(sessionID);
    stopSpeech(true);
    captureStartCancelled = false;
    update({ recording: true, transcribing: false, status: "Listening..." });

    let pending;
    try {
      pending = Promise.resolve(
        Audio.StartCaptureAsync({
          sampleRate: 16000,
          channels: 1,
          format: "wav",
          maxSeconds: 600,
        }),
      );
    } catch (error) {
      pending = Promise.reject(error);
    }
    captureStarting = pending;
    let handle = null;
    try {
      handle = await pending;
    } catch (error) {
      if (!captureStartCancelled) {
        reportError("Could not start recording: " + errorMessage(error));
      }
    } finally {
      if (captureStarting === pending) captureStarting = null;
    }
    if (!handle) {
      if (state.recording) update({ recording: false, status: baseStatus() });
      return;
    }
    if (captureStartCancelled || !state.recording) {
      try {
        handle.Cancel();
      } catch {}
      return;
    }
    capture = handle;
  }

  async function stopRecording() {
    if (captureStarting) {
      captureStartCancelled = true;
      if (state.recording) update({ recording: false, status: baseStatus() });
      return;
    }
    const handle = capture;
    if (!handle) {
      if (state.recording) update({ recording: false, status: baseStatus() });
      return;
    }
    capture = null;
    update({ recording: false, transcribing: true, status: "Transcribing..." });
    let bytes;
    try {
      bytes = await handle.StopAsync();
    } catch (error) {
      reportError("Recording failed: " + errorMessage(error));
      update({ transcribing: false, status: baseStatus() });
      return;
    }
    try {
      await transcribeWav(bytes);
    } finally {
      update({ transcribing: false, status: baseStatus() });
    }
  }

  async function toggleRecording() {
    if (state.recording) {
      await stopRecording();
      return;
    }
    if (state.transcribing) return;
    await startRecording();
  }

  // ---- Streaming text-to-speech -----------------------------------------

  const kokoroEndpoint = String(option(options, "kokoroEndpoint")).replace(/\/+$/, "");
  const kokoroSpeechUrl = kokoroEndpoint.endsWith("/audio/speech")
    ? kokoroEndpoint
    : kokoroEndpoint + "/audio/speech";
  const kokoroModel = String(option(options, "kokoroModel"));
  const kokoroVoice = String(option(options, "kokoroVoice"));
  const kokoroApiKey = String(option(options, "kokoroApiKey"));
  const maxSpeechChars = Math.max(200, Number(option(options, "maxSpeechChars")) || 900);

  let speakGen = 0;
  let speechQueue = [];
  let speechOpen = false;
  let speechWake = null;
  let autoSpeechGen = null;
  let autoSpeechSessionID = null;

  function wakeSpeech() {
    const wake = speechWake;
    speechWake = null;
    if (wake) wake();
  }

  function waitForSpeechWake() {
    return new Promise((resolve) => {
      speechWake = resolve;
    });
  }

  function stopSpeech(updateStatus) {
    speakGen++;
    speechQueue = [];
    speechOpen = false;
    autoSpeechGen = null;
    autoSpeechSessionID = null;
    try {
      Audio.Stop();
    } catch {}
    wakeSpeech();
    if (state.speaking) {
      if (updateStatus === false || disposed) {
        state.speaking = false;
      } else {
        update({ speaking: false, status: baseStatus() });
      }
    }
  }

  function beginSpeech(open) {
    stopSpeech(false);
    const gen = ++speakGen;
    speechQueue = [];
    speechOpen = Boolean(open);
    update({ speaking: true, status: "Speaking" });
    void speechWorker(gen);
    return gen;
  }

  function openSpeech(gen) {
    if (gen !== speakGen) return;
    speechOpen = true;
    wakeSpeech();
  }

  function closeSpeech(gen) {
    if (gen !== speakGen) return;
    speechOpen = false;
    wakeSpeech();
  }

  function enqueueSpeech(text, gen) {
    if (gen !== speakGen || !text) return;
    speechQueue.push(text);
    wakeSpeech();
  }

  async function synthesize(chunk) {
    const headers = { "content-type": "application/json" };
    if (kokoroApiKey) headers.authorization = "Bearer " + kokoroApiKey;
    const res = await Http.FetchAsync({
      url: kokoroSpeechUrl,
      method: "POST",
      headers,
      json: {
        model: kokoroModel,
        input: chunk,
        voice: kokoroVoice,
        response_format: "wav",
      },
      responseType: "bytes",
      timeout: 120,
    });
    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      let detail = res && res.text ? String(res.text).slice(0, 200) : "";
      if (!detail && res && res.error) detail = String(res.error);
      throw new Error("Kokoro returned HTTP " + status + (detail ? ": " + detail : ""));
    }
    const bytes = res.bytes;
    if (!bytes || !bytes.length) throw new Error("Kokoro returned empty audio");
    return cleanWavBytes(bytes);
  }

  async function playBytes(bytes, gen) {
    if (gen !== speakGen) return false;
    try {
      const ok = await Audio.PlayBytesAsync(bytes, "audio/wav");
      return gen === speakGen ? Boolean(ok) : false;
    } catch (error) {
      if (gen === speakGen) reportError("Playback failed: " + errorMessage(error));
      return false;
    }
  }

  async function speechWorker(gen) {
    try {
      while (gen === speakGen) {
        if (!speechQueue.length) {
          if (!speechOpen) break;
          await waitForSpeechWake();
          continue;
        }
        const text = speechQueue.shift();
        let bytes;
        try {
          bytes = await synthesize(text);
        } catch (error) {
          if (gen !== speakGen) break;
          reportError("TTS failed: " + errorMessage(error));
          if (autoSpeechGen === gen && autoSpeechSessionID) autoSuppressed.add(autoSpeechSessionID);
          speechQueue = [];
          speechOpen = false;
          break;
        }
        if (gen !== speakGen) break;
        const ok = await playBytes(bytes, gen);
        if (gen !== speakGen) break;
        if (!ok) {
          speechQueue = [];
          speechOpen = false;
          break;
        }
      }
    } finally {
      if (gen === speakGen) {
        speechQueue = [];
        speechOpen = false;
        if (autoSpeechGen === gen) {
          autoSpeechGen = null;
          autoSpeechSessionID = null;
        }
        if (state.speaking) update({ speaking: false, status: baseStatus() });
      }
    }
  }

  function speakRawText(rawText) {
    const spoken = markdownToSpeech(rawText);
    if (!spoken) return;
    const chunks = chunkText(spoken, maxSpeechChars);
    if (!chunks.length) return;
    const gen = beginSpeech(true);
    for (const chunk of chunks) enqueueSpeech(chunk, gen);
    closeSpeech(gen);
  }

  // ---- Session routing and event streaming ------------------------------

  const autoSuppressed = new Set();
  const textStreams = new Map();
  let routedSessionID = "";

  function readRoutedSessionID() {
    try {
      const session = Sessions.Routed();
      return session && typeof session.id === "string" ? session.id : "";
    } catch {
      return "";
    }
  }

  routedSessionID = readRoutedSessionID();
  Sessions.RoutedChanged.Connect((session) => {
    routedSessionID = session && typeof session.id === "string" ? session.id : readRoutedSessionID();
  });

  function currentSessionID() {
    if (!routedSessionID) routedSessionID = readRoutedSessionID();
    return routedSessionID;
  }

  async function latestAssistantResponse(sessionID) {
    const path =
      "/api/session/" +
      Server.EncodeUri(sessionID) +
      "/message?limit=30&order=desc";
    const response = await Server.RequestAsync("GET", path);
    if (!response || !response.ok) {
      const detail =
        response && (response.error || (response.text ? String(response.text).slice(0, 200) : ""));
      throw new Error(detail || "HTTP " + (response ? response.status : 0));
    }
    const messages =
      response.json && Array.isArray(response.json.data) ? response.json.data : [];
    for (const message of messages) {
      if (!message || message.type !== "assistant") continue;
      const text = assistantText(message);
      if (text) return { id: message.id, text };
    }
    return null;
  }

  async function speakLatest(sessionID) {
    // A manual read takes over from any live auto-reading for this turn.
    autoSuppressed.add(sessionID);
    const last = await latestAssistantResponse(sessionID);
    if (!last) {
      reportError("No assistant response text to read");
      return;
    }
    speakRawText(last.text);
  }

  async function speakLastForCurrent() {
    const sessionID = currentSessionID();
    if (!sessionID) {
      reportError("Open a session before using voice output");
      return;
    }
    try {
      await speakLatest(sessionID);
    } catch (error) {
      reportError("Could not load response: " + errorMessage(error));
    }
  }

  function stopSpeakingAndSuppress() {
    if (autoSpeechGen !== null && autoSpeechGen === speakGen && autoSpeechSessionID) {
      autoSuppressed.add(autoSpeechSessionID);
    }
    stopSpeech(true);
  }

  function autoEligible(sessionID) {
    if (!sessionID || !state.autoSpeak) return false;
    if (sessionID !== currentSessionID()) return false;
    if (autoSuppressed.has(sessionID)) return false;
    if (state.recording || state.transcribing) return false;
    return true;
  }

  function streamKey(data) {
    return (
      String(data.sessionID) +
      ":" +
      String(data.assistantMessageID) +
      ":" +
      String(data.ordinal)
    );
  }

  function ensureAutoSpeech(sessionID) {
    if (
      state.speaking &&
      autoSpeechGen !== null &&
      autoSpeechGen === speakGen &&
      autoSpeechSessionID === sessionID
    ) {
      openSpeech(autoSpeechGen);
      return autoSpeechGen;
    }
    const gen = beginSpeech(true);
    autoSpeechGen = gen;
    autoSpeechSessionID = sessionID;
    return gen;
  }

  function autoSpeakChunk(sessionID, text) {
    if (!text || !autoEligible(sessionID)) return;
    const chunks = chunkText(text, maxSpeechChars);
    if (!chunks.length) return;
    const gen = ensureAutoSpeech(sessionID);
    for (const chunk of chunks) enqueueSpeech(chunk, gen);
  }

  function createTextStream(sessionID) {
    return createMarkdownSpeechStream((text) => autoSpeakChunk(sessionID, text));
  }

  function getTextStream(data) {
    const key = streamKey(data);
    let stream = textStreams.get(key);
    if (!stream) {
      stream = createTextStream(data.sessionID);
      textStreams.set(key, stream);
    }
    return stream;
  }

  function closeAutoSpeechFor(sessionID) {
    if (autoSpeechGen !== null && autoSpeechGen === speakGen && autoSpeechSessionID === sessionID) {
      closeSpeech(autoSpeechGen);
    }
  }

  function handleTextStarted(data) {
    if (!autoEligible(data.sessionID)) return;
    getTextStream(data);
  }

  function handleTextDelta(data) {
    if (!autoEligible(data.sessionID)) return;
    getTextStream(data).feed(data.delta);
  }

  function handleTextEnded(data) {
    const key = streamKey(data);
    let stream = textStreams.get(key);
    const eligible = autoEligible(data.sessionID);
    if (!stream) {
      if (!eligible) return;
      stream = createTextStream(data.sessionID);
      textStreams.set(key, stream);
    }
    if (!stream.hasFed() && typeof data.text === "string" && data.text) stream.feed(data.text);
    stream.end();
    textStreams.delete(key);
    if (eligible) closeAutoSpeechFor(data.sessionID);
  }

  function finalizeSessionStreams(sessionID, flush) {
    const prefix = String(sessionID) + ":";
    for (const [key, stream] of Array.from(textStreams.entries())) {
      if (!key.startsWith(prefix)) continue;
      if (flush) stream.end();
      textStreams.delete(key);
    }
  }

  function handleServerEvent(event) {
    if (disposed || !event) return;
    const type = String(event.type || "");
    const data = event.data;
    if (!data || typeof data !== "object") return;
    const sessionID = data.sessionID;
    if (!sessionID) return;

    if (type === "session.text.started") {
      handleTextStarted(data);
      return;
    }
    if (type === "session.text.delta") {
      handleTextDelta(data);
      return;
    }
    if (type === "session.text.ended") {
      handleTextEnded(data);
      return;
    }
    if (type === "session.execution.started") {
      if (sessionID !== currentSessionID()) return;
      autoSuppressed.delete(sessionID);
      finalizeSessionStreams(sessionID, false);
      if (
        autoSpeechGen !== null &&
        autoSpeechGen === speakGen &&
        autoSpeechSessionID === sessionID
      ) {
        stopSpeech(true);
      }
      return;
    }
    if (sessionID !== currentSessionID()) return;
    if (type === "session.execution.succeeded") {
      finalizeSessionStreams(sessionID, true);
      closeAutoSpeechFor(sessionID);
      return;
    }
    if (
      type === "session.execution.failed" ||
      type === "session.execution.interrupted" ||
      type === "session.execution.aborted"
    ) {
      finalizeSessionStreams(sessionID, false);
      closeAutoSpeechFor(sessionID);
    }
  }

  // Never subscribe to reasoning or tool events: only assistant response text
  // and execution boundaries can reach the speech pipeline.
  Server.OnEvent("session.text.").Connect(handleServerEvent);
  Server.OnEvent("session.execution.").Connect(handleServerEvent);

  // ---- UI: composer pill and commands -----------------------------------

  function pillShow(props) {
    if (props && typeof props.sessionId === "string" && props.sessionId) {
      routedSessionID = props.sessionId;
    }
    try {
      changed.Version();
    } catch {}

    const rows = [];

    if (state.recording) {
      rows.push({
        id: "stop-recording",
        label: "Stop recording and transcribe",
        icon: "outline-square",
        tone: "warning",
        run: () => {
          void toggleRecording();
        },
      });
    } else if (state.transcribing) {
      rows.push({
        id: "transcribing",
        label: "Transcribing...",
        icon: "outline-wave-audio",
      });
    } else {
      rows.push({
        id: "start-recording",
        label: "Start voice input",
        icon: "outline-mic",
        run: () => {
          void startRecording();
        },
      });
    }

    rows.push({
      id: "speak-last",
      label: "Read last response",
      icon: "outline-wave-audio",
      run: () => {
        void speakLastForCurrent();
      },
    });

    if (state.speaking) {
      rows.push({
        id: "stop-speaking",
        label: "Stop speaking",
        icon: "outline-square",
        tone: "danger",
        run: () => {
          stopSpeakingAndSuppress();
        },
      });
    }

    rows.push({
      id: "toggle-auto",
      label: state.autoSpeak ? "Turn auto-read off" : "Turn auto-read on",
      icon: "outline-audio",
      detail: state.autoSpeak ? "on" : "off",
      run: () => {
        setAutoSpeak(!state.autoSpeak);
      },
    });

    if (state.recording) {
      return {
        label: "Listening...",
        title: "Voice input: recording. Click to stop and transcribe.",
        icon: "outline-wave-audio",
        tone: "warning",
        rows,
      };
    }
    if (state.transcribing) {
      return {
        label: "Transcribing...",
        title: "Voice input: transcribing with local Whisper",
        icon: "outline-wave-audio",
        tone: "warning",
        rows,
      };
    }
    if (state.speaking) {
      return {
        label: "Speaking",
        title: "Reading the assistant response aloud. Click to manage voice.",
        icon: "outline-audio",
        tone: "success",
        rows,
      };
    }
    return {
      label: state.autoSpeak ? "Voice: auto-read on" : "Voice: auto-read off",
      title: "Voice input and response-only text-to-speech. Click to manage voice.",
      icon: "outline-audio",
      rows,
    };
  }

  pillContribution = ctx.AddComposerPill({
    id: "voice",
    order: 20,
    show: pillShow,
  });

  ctx.AddCommand({
    id: "toggle-recording",
    title: "Voice: Start/stop recording",
    description:
      "Record with the microphone and insert the local Whisper transcript into the composer",
    keywords: "voice speech dictate microphone stt record whisper",
    group: "Voice",
    section: "prompt",
    bind: "mod+shift+space",
    slash: { name: "voice-record" },
    run: () => {
      void toggleRecording();
    },
  });

  ctx.AddCommand({
    id: "speak-last",
    title: "Voice: Read last response",
    description: "Read the last assistant response aloud with Kokoro (response text only)",
    keywords: "voice speech speak read aloud tts kokoro",
    group: "Voice",
    section: "prompt",
    slash: { name: "voice-speak" },
    run: () => {
      void speakLastForCurrent();
    },
  });

  ctx.AddCommand({
    id: "stop-speaking",
    title: "Voice: Stop speaking",
    description: "Stop the current spoken response",
    keywords: "voice stop speaking silence tts",
    group: "Voice",
    section: "prompt",
    run: () => {
      stopSpeakingAndSuppress();
    },
  });

  ctx.AddCommand({
    id: "toggle-auto-read",
    title: "Voice: Toggle auto-read",
    description:
      "Automatically read new assistant responses aloud (thinking and tool output are never read)",
    keywords: "voice auto tts toggle speak responses",
    group: "Voice",
    section: "prompt",
    slash: { name: "voice-auto" },
    run: () => {
      setAutoSpeak(!state.autoSpeak);
    },
  });

  // ---- Lifecycle ---------------------------------------------------------

  update({ status: baseStatus() });

  ctx.Disposing.Connect(() => {
    disposed = true;
    stopSpeech(false);
    const handle = capture;
    capture = null;
    if (handle) {
      try {
        handle.Cancel();
      } catch {}
    }
    for (const name of Array.from(activeTempFiles)) {
      activeTempFiles.delete(name);
      try {
        Promise.resolve(App.DeleteDataFileAsync(name, { temp: true })).catch(() => {});
      } catch {}
    }
    textStreams.clear();
    autoSuppressed.clear();
  });

  try {
    console.info("voice-desktop loaded", {
      whisperModel: whisperModelOption,
      kokoroEndpoint: kokoroSpeechUrl,
      autoSpeak: state.autoSpeak,
      contract: ctx.contract,
    });
  } catch {}
});
