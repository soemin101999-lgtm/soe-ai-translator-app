import express from "express";
import cors from "cors";
import multer from "multer";
import { GoogleGenAI } from "@google/genai";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import ffmpegPath from "ffmpeg-static";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const app = express();
const PORT = process.env.PORT || 3000;

// ALLOWED_ORIGIN ထည့်ထားရင် အဲဒီ website ကပဲ လက်ခံ (မထည့်ရင် အရင်အတိုင်း)
app.use(cors(process.env.ALLOWED_ORIGIN ? { origin: process.env.ALLOWED_ORIGIN.split(",") } : undefined));
app.set("trust proxy", true); // Render proxy နောက်က IP မှန်ရန်
app.use(express.json({ limit: "10mb" }));

// APP_SECRET ထည့်ထားရင် x-app-secret header တူမှ /api/* သုံးခွင့်ပေး (မထည့်ရင် စစ်မည်မဟုတ်)
app.use("/api", (req, res, next) => {
  const secret = process.env.APP_SECRET;
  if (!secret || req.method === "OPTIONS") return next();
  if (req.get("x-app-secret") === secret) return next();
  // download link ကို <video src> နဲ့ တိုက်ရိုက်ဖွင့်တတ်လို့ query ကိုလည်း လက်ခံ
  if (req.query.secret === secret) return next();
  return res.status(401).json({ error: "ခွင့်ပြုချက် မရှိပါ။" });
});

const apiKey = process.env.GEMINI_API_KEY;
const groqKey = process.env.GROQ_API_KEY; // အခမဲ့ Whisper (စကားနားထောင်ရန်)
// TTS model များသည် v1beta လိုအပ်သည်
const ai = apiKey ? new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } }) : null;

/* ---------------- settings ---------------- */
const TEXT_MODELS = [
  process.env.GEMINI_MODEL,
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-2.5-flash"
].filter(Boolean);

const TTS_MODELS = [
  process.env.GEMINI_TTS_MODEL,
  "gemini-3.8-flash-tts",
  "gemini-3.1-flash-tts-preview",
  "gemini-2.5-flash-preview-tts"
].filter(Boolean);

// ပြန်ဆိုမည့်ဘာသာ (target): မြန်မာ / ထိုင်း / အင်္ဂလိပ် / တရုတ်
// အသံကို နူးညံ့တဲ့ voice တွေနဲ့ ရွေးထားသည်
const TARGETS = {
  my: { label: "Myanmar (Burmese)", mm: "my", edge: { male: "my-MM-ThihaNeural", female: "my-MM-NilarNeural" } },
  th: { label: "Thai", mm: "th", edge: { male: "th-TH-NiwatNeural", female: "th-TH-PremwadeeNeural" } },
  en: { label: "English", mm: "en", edge: { male: "en-US-GuyNeural", female: "en-US-AriaNeural" } },
  zh: { label: "Simplified Chinese (Mandarin)", mm: "zh-CN", edge: { male: "zh-CN-YunxiNeural", female: "zh-CN-XiaoxiaoNeural" } }
};
const getTarget = (code) => TARGETS[code] || TARGETS.my;

// Gemini အသံ — နူးညံ့သော voice များ (Achernar = soft, Algieba = smooth)
const VOICES = { male: "Algieba", female: "Achernar" };
const normalizeVoice = (v) => (v === "female" ? "female" : "male");

// နူးညံ့စေရန် Edge အသံ ညှိချက် (Render env ထဲက EDGE_RATE / EDGE_PITCH နဲ့ ပြောင်းလို့ရ)
// rate နည်းနည်းနှေး၊ pitch နည်းနည်းနိမ့် = ပိုနူးညံ့
const EDGE_RATE = process.env.EDGE_RATE || "-6%";
const EDGE_PITCH = process.env.EDGE_PITCH || "-2Hz";
// Gemini TTS အတွက် ပုံစံညွှန်ကြားချက်
const GEMINI_STYLE = "Say this in a soft, gentle, warm and calm voice, like a kind storyteller: ";

const MAX_VIDEO_SECONDS = 7 * 60;
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
const TTS_SAMPLE_RATE = 24000;
const MAX_TEMPO = 1.6;                 // အသံမပျက်စေဘဲ အများဆုံး မြန်နိုင်သည့်နှုန်း
const GEMINI_TIMEOUT_MS = 90 * 1000;   // Gemini တစ်ခါခေါ်တာ ၉၀ စက္ကန့်ထက် မကြာစေရ
const TTS_CONCURRENCY = Number(process.env.TTS_CONCURRENCY) || 4; // အရင် ၂ → ၄ (မြန်စေရန်)
const MAX_ACTIVE_JOBS = Number(process.env.MAX_ACTIVE_JOBS) || 2;  // တပြိုင်နက် လုပ်နိုင်သည့် job
const EDGE_CHUNK = 800;                // Edge အတွက် chunk ကြီးလိုက်ရင် request နည်း
const GEMINI_CHUNK = 450;
// TTS_ENGINE=gemini ထားရင် Gemini အသံတစ်မျိုးတည်းသုံး၊ မဟုတ်ရင် Edge တစ်မျိုးတည်းသုံး (ရောမသုံးပါ)
const TTS_PRIORITY = (process.env.TTS_ENGINE || "edge").toLowerCase();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Google error က JSON ပါလာတတ်လို့ အဓိကစာကိုပဲ ဆွဲထုတ်
function shortError(err, max = 160) {
  let msg = String(err?.message || err || "");
  try {
    const j = JSON.parse(msg);
    if (j?.error?.message) msg = `${j.error.code || ""} ${j.error.message}`.trim();
  } catch (e) { /* JSON မဟုတ် */ }
  return msg.replace(/\s+/g, " ").slice(0, max);
}

/* ---------------- basic routes ---------------- */
app.get("/", (req, res) => {
  res.json({ status: "ok", service: "SOE AI TRANSLATOR Backend" });
});

app.get("/health", (req, res) => {
  res.json({ ok: true, hasApiKey: Boolean(apiKey), hasGroqKey: Boolean(groqKey), hasFfmpeg: Boolean(ffmpegPath) });
});

/* ---------------- Gemini helpers ---------------- */
function languageLabel(code = "auto") {
  if (code === "my") return "Burmese (Myanmar)";
  if (code === "th") return "Thai";
  if (code === "en") return "English";
  if (String(code).startsWith("zh")) return "Chinese";
  return "auto-detected language";
}

let workingTextModel = null;
const modelCooldown = new Map();
function coolDown(model, err) {
  const m = String(err?.message || err);
  let ms = 0;
  if (/PerDay|per day/i.test(m)) ms = 60 * 60 * 1000;
  else if (/429|RESOURCE_EXHAUSTED/i.test(m)) ms = 2 * 60 * 1000;
  else if (/503|UNAVAILABLE|abort|timeout|timed out/i.test(m)) ms = 2 * 60 * 1000;
  else if (/404|NOT_FOUND|no longer available/i.test(m)) ms = 6 * 60 * 60 * 1000;
  if (ms) modelCooldown.set(model, Date.now() + ms);
}

async function generateText(contents) {
  if (!ai) throw new Error("GEMINI_API_KEY မရှိပါ။");
  let order = [...new Set([workingTextModel, ...TEXT_MODELS].filter(Boolean))];
  const active = order.filter((m) => (modelCooldown.get(m) || 0) <= Date.now());
  if (active.length) order = active;
  const errors = [];
  for (const model of order) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: { abortSignal: AbortSignal.timeout(GEMINI_TIMEOUT_MS) }
      });
      const text = (response.text || "").trim();
      if (text) {
        workingTextModel = model;
        return text;
      }
      errors.push(`${model}: ရလဒ်အလွတ်`);
    } catch (err) {
      console.error(`Model ${model} failed:`, err.message);
      coolDown(model, err);
      errors.push(`${model}: ${shortError(err)}`);
    }
  }
  throw new Error("Gemini မအောင်မြင်ပါ။ " + (errors.join(" | ") || "model မရပါ။"));
}

function decodeAudio(buf, mime = "") {
  let rate = Number((/rate=(\d+)/.exec(mime) || [])[1]) || TTS_SAMPLE_RATE;
  if (buf.length > 44 && buf.toString("ascii", 0, 4) === "RIFF") {
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const id = buf.toString("ascii", offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      if (id === "fmt ") rate = buf.readUInt32LE(offset + 12);
      if (id === "data") {
        const end = size === 0xffffffff || offset + 8 + size > buf.length ? buf.length : offset + 8 + size;
        return { pcm: buf.subarray(offset + 8, end), rate };
      }
      offset += 8 + size + (size % 2);
    }
  }
  return { pcm: buf, rate };
}

let workingTtsModel = null;
async function geminiTtsChunk(text, voiceKey) {
  const voiceName = VOICES[voiceKey] || VOICES.male;
  const order = [...new Set([workingTtsModel, ...TTS_MODELS].filter(Boolean))];
  const errors = [];
  for (const model of order) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: [{ role: "user", parts: [{ text: GEMINI_STYLE + text }] }],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName } }
            },
            abortSignal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
          }
        });
        const parts = response.candidates?.[0]?.content?.parts || [];
        const part = parts.find((p) => p.inlineData?.data);
        if (!part) throw new Error("TTS မှ အသံ ပြန်မလာပါ။");
        workingTtsModel = model;
        return decodeAudio(Buffer.from(part.inlineData.data, "base64"), part.inlineData.mimeType || "");
      } catch (err) {
        console.error(`TTS ${model} attempt ${attempt + 1} failed:`, err.message);
        if (attempt === 1) errors.push(`${model}: ${shortError(err)}`);
        await sleep(1000);
      }
    }
  }
  throw new Error("TTS မအောင်မြင်ပါ။ " + (errors.join(" | ") || "model မရပါ။"));
}

/* ---------------- အခမဲ့ အသံ (Microsoft Edge TTS) ---------------- */
// SSML ကို ပျက်စေတတ်တဲ့ & < > ကို ဖယ် (library က ကိုယ်တိုင် escape လုပ်သည့် version တွေမှာ နှစ်ထပ်မဖြစ်စေရန်)
function sanitizeForEdge(t) {
  return t.replace(/[&<>]/g, " ");
}

// raw PCM format ရှိရင် ffmpeg မလိုတော့ဘဲ မြန်သည်။ မရှိတဲ့ version ဆိုရင် webm နဲ့ အရင်လိုလုပ်
const EDGE_RAW = OUTPUT_FORMAT.RAW_24KHZ_16BIT_MONO_PCM;

async function edgeTtsChunk(text, voiceKey, dir, idx, target) {
  const tts = new MsEdgeTTS();
  const edgeVoices = getTarget(target).edge;
  await tts.setMetadata(
    edgeVoices[voiceKey] || edgeVoices.male,
    EDGE_RAW || OUTPUT_FORMAT.WEBM_24KHZ_16BIT_MONO_OPUS
  );
  // rate / pitch ကို နူးညံ့အောင် ညှိ (library version အဟောင်းဆိုရင် ဒီ option ကို လျစ်လျူရှုမည်)
  const { audioStream } = await tts.toStream(sanitizeForEdge(text), { rate: EDGE_RATE, pitch: EDGE_PITCH });
  const bufs = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Edge TTS အချိန်ကြာလွန်းသည်")), 40000);
    const done = () => { clearTimeout(timer); resolve(); };
    audioStream.on("data", (d) => bufs.push(d));
    audioStream.on("end", done);
    audioStream.on("close", done);
    audioStream.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
  const audio = Buffer.concat(bufs);
  if (audio.length < 200) throw new Error("Edge TTS မှ အသံ ပြန်မလာပါ။");

  if (EDGE_RAW) {
    return { pcm: audio, rate: TTS_SAMPLE_RATE };
  }
  const inFile = path.join(dir, `edge-${idx}.webm`);
  const outFile = path.join(dir, `edge-${idx}.pcm`);
  fs.writeFileSync(inFile, audio);
  await runFfmpeg(["-i", inFile, "-f", "s16le", "-ar", String(TTS_SAMPLE_RATE), "-ac", "1", outFile]);
  return { pcm: fs.readFileSync(outFile), rate: TTS_SAMPLE_RATE };
}

// job တစ်ခုလုံးကို engine တစ်မျိုးတည်းနဲ့ ဖတ်သည် (chunk တစ်ခုချင်း engine မပြောင်းပါ)
async function synthChunk(engine, text, voiceKey, dir, idx, target) {
  if (engine === "gemini") {
    if (!ai) throw new Error("GEMINI_API_KEY မရှိပါ။");
    return await geminiTtsChunk(text, voiceKey);
  }
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await edgeTtsChunk(text, voiceKey, dir, idx, target);
    } catch (err) {
      lastErr = err;
      console.error(`Edge TTS attempt ${attempt + 1} failed:`, err.message);
      await sleep(500);
    }
  }
  throw lastErr;
}

function splitForTts(text, max = 450) {
  const pieces = text.match(/[^.!?။。！？\n]+[.!?။。！？\n]*/g) || [text];
  const chunks = [];
  let current = "";
  for (let piece of pieces) {
    piece = piece.trim();
    if (!piece) continue;
    while (piece.length > max) {
      if (current) { chunks.push(current); current = ""; }
      chunks.push(piece.slice(0, max));
      piece = piece.slice(max);
    }
    if ((current + " " + piece).length > max) {
      if (current) chunks.push(current);
      current = piece;
    } else {
      current = current ? current + " " + piece : piece;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

// Gemini က ထည့်လာတတ်တဲ့ tag / markdown / မှတ်ချက်တွေကို ဖယ်ပြီး စာသားသန့်သန့်ပဲ ယူသည်
function cleanNarration(text) {
  return String(text || "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^\s*[\[(]\s*(?:M|F|C|MALE|FEMALE|CHILD|SPEAKER\s*\d*)\s*[\])]\s*[:：-]?\s*/gim, "")
    .replace(/\[(?:M|F|C)\]/gi, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// အသံတစ်မျိုးတည်းနဲ့ ဖတ်မည့် အပိုင်းများ
function buildSegments(scriptText, voice, maxLen) {
  const voiceKey = normalizeVoice(voice);
  return splitForTts(cleanNarration(scriptText), maxLen).map((text) => ({ voiceKey, text }));
}

/* ---------------- diagnostic ---------------- */
app.get("/api/test-gemini", async (req, res) => {
  if (!ai) return res.status(500).json({ ok: false, error: "GEMINI_API_KEY မရှိပါ။" });
  try {
    const text = await generateText("Reply with the single word: OK");
    res.json({ ok: true, textModel: workingTextModel, reply: text.slice(0, 40) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---------------- text translate ---------------- */
app.post("/api/text-translate", async (req, res) => {
  try {
    const { text, sourceLanguage = "auto", targetLanguage = "my" } = req.body || {};

    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: "ဘာသာပြန်မည့်စာသား လိုအပ်ပါသည်။" });
    }
    if (!ai) {
      return res.status(500).json({
        error: "Render Environment ထဲတွင် GEMINI_API_KEY မရှိသေးပါ။"
      });
    }

    const T = getTarget(targetLanguage).label;
    const prompt =
      `Translate the following ${languageLabel(sourceLanguage)} text into natural, soft, and clear ${T}. ` +
      `Return ONLY the translated ${T} text without explanations or quotes:\n\n${text}`;

    const translatedText = await generateText(prompt);
    return res.json({ translatedText });
  } catch (err) {
    console.error("Translate error:", err);
    return res.status(500).json({
      error: err.message || "Server ဘက်တွင် ဘာသာပြန် Error တက်နေပါသည်။"
    });
  }
});

/* ---------------- ffmpeg helpers ---------------- */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ["-y", "-hide_banner", "-loglevel", "error", ...args]);
    let err = "";
    p.stderr.on("data", (d) => {
      err += d;
      if (err.length > 20000) err = err.slice(-20000);
    });
    p.on("error", reject);
    p.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error("ffmpeg error: " + err.slice(-300)))
    );
  });
}

function probeVideo(file) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ["-hide_banner", "-i", file]);
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", () => {
      const m = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const duration = m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
      resolve({ duration, hasAudio: /Audio:/.test(err), hasVideo: /Video:/.test(err) });
    });
  });
}

/* ---------------- jobs ---------------- */
const jobs = new Map();
const upload = multer({
  dest: path.join(os.tmpdir(), "soe-uploads"),
  limits: { fileSize: MAX_UPLOAD_BYTES }
});

function setJob(job, patch) {
  Object.assign(job, patch, { updatedAt: Date.now() });
}

function safeRm(p) {
  if (p) fs.rm(p, { recursive: true, force: true }, () => {});
}

/* ---------------- အခမဲ့ စကားနားထောင်ခြင်း (Groq Whisper) ---------------- */
async function groqTranscribe(filePath, sourceLanguage) {
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(filePath)], { type: "audio/mpeg" }), "audio.mp3");
  form.append("model", process.env.GROQ_STT_MODEL || "whisper-large-v3-turbo");
  form.append("response_format", "json");
  form.append("temperature", "0");
  const lang = sourceLanguage === "en" ? "en" : sourceLanguage === "th" ? "th" : sourceLanguage === "my" ? "my" :
    String(sourceLanguage).startsWith("zh") ? "zh" : null;
  if (lang) form.append("language", lang);

  const r = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${groqKey}` },
    body: form,
    signal: AbortSignal.timeout(180000)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Groq ${r.status}: ${data?.error?.message || "error"}`);
  return String(data.text || "").trim();
}

// MyMemory က query တစ်ခုကို ၅၀၀ byte ပဲ လက်ခံလို့ chunk ကို သေးသေးထား (မြန်မာ/ထိုင်း/တရုတ်စာ ၃ byte/လုံး)
async function myMemoryTranslate(text, sourceLanguage, targetLanguage = "my") {
  const from = sourceLanguage === "auto" ? "Autodetect" : sourceLanguage === "zh" ? "zh-CN" : sourceLanguage;
  const out = [];
  for (const chunk of splitForTts(text, 150)) {
    const url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(chunk) +
      "&langpair=" + encodeURIComponent(from + "|" + getTarget(targetLanguage).mm);
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const d = await r.json().catch(() => ({}));
    const t = d?.responseData?.translatedText;
    if (!r.ok || !t || /MYMEMORY WARNING/i.test(t)) throw new Error("MyMemory ဘာသာပြန်မရပါ။");
    out.push(t);
  }
  return out.join("\n");
}

async function translateTranscript(transcript, sourceLanguage, targetLanguage = "my") {
  const T = getTarget(targetLanguage).label;
  const prompt =
    `Translate the following ${languageLabel(sourceLanguage)} transcript into natural, soft, gentle, and clear ${T}, ` +
    `suitable for smooth, warm voice narration. ` +
    `Output ONLY ${T}. Do not include the original language, romanization, speaker labels, tags, notes or quotes. ` +
    `Write one sentence per line:\n\n${transcript}`;
  try {
    return await generateText(prompt);
  } catch (err) {
    console.error("Gemini text translate failed, using MyMemory:", err.message);
    return await myMemoryTranslate(transcript, sourceLanguage, targetLanguage);
  }
}

// Whisper က တိတ်ဆိတ်တဲ့နေရာမှာ ထုတ်တတ်တဲ့ အတုစာသား
const WHISPER_GHOSTS = /^(thank you\.?|thanks for watching\.?|thanks\.?|bye\.?|you)$/i;

async function speechToTranslation(audioPath, audioBase64, opts, job) {
  if (groqKey) {
    try {
      setJob(job, { progress: 20, message: "AI က စကားကို နားထောင်နေပါသည်..." });
      const transcript = await groqTranscribe(audioPath, opts.sourceLanguage);
      if (transcript.length < 2 || WHISPER_GHOSTS.test(transcript)) {
        throw Object.assign(new Error("ဗီဒီယိုထဲတွင် စကားပြောသံ မတွေ့ပါ။"), { noSpeech: true });
      }
      setJob(job, { progress: 28, message: "ဘာသာပြန်နေပါသည်..." });
      return await translateTranscript(transcript, opts.sourceLanguage, opts.targetLanguage);
    } catch (err) {
      if (err.noSpeech) throw err;
      console.error("Groq path failed, falling back to Gemini audio:", err.message);
    }
  }
  setJob(job, { progress: 20, message: "စကားကို နားထောင်ပြီး ဘာသာပြန်နေပါသည်..." });
  const T = getTarget(opts.targetLanguage).label;
  const prompt =
    `Listen carefully to this audio (spoken language: ${languageLabel(opts.sourceLanguage)}). ` +
    `Translate everything that is spoken into natural, soft, gentle, and clear ${T}, suitable for smooth, warm voice narration. ` +
    `Output ONLY ${T}. Do not include the original language, romanization, speaker labels, tags, timestamps, notes or quotes. ` +
    `Write one sentence per line. ` +
    `If there is no speech, return exactly: NO_SPEECH`;
  const text = await generateText([
    { role: "user", parts: [{ inlineData: { mimeType: "audio/mp3", data: audioBase64 } }, { text: prompt }] }
  ]);
  if (/^NO_SPEECH$/i.test(text.trim())) {
    throw new Error("ဗီဒီယိုထဲတွင် စကားပြောသံ မတွေ့ပါ။");
  }
  return text;
}

async function processJob(job, file, opts) {
  let dir = null;
  const t0 = Date.now();
  const lap = (name) => console.log(`[job ${job.id.slice(0, 6)}] ${name}: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "soe-job-"));
    setJob(job, { status: "processing", progress: 3, message: "ဗီဒီယိုကို စစ်ဆေးနေပါသည်..." });
    const info = await probeVideo(file.path);
    job.videoSeconds = info.duration;
    if (!info.hasVideo || !info.duration) throw new Error("ဗီဒီယိုဖိုင်ကို ဖတ်၍မရပါ။");
    if (!info.hasAudio) throw new Error("ဤဗီဒီယိုတွင် အသံ မပါပါ။");
    if (info.duration > MAX_VIDEO_SECONDS) {
      throw new Error("ဗီဒီယိုက အရှည်လွန်းပါသည်။ ၇ မိနစ်အောက် သုံးပါ။");
    }

    // 1) အသံထုတ်
    setJob(job, { progress: 8, message: "ဗီဒီယိုထဲက အသံကို ခွဲထုတ်နေပါသည်..." });
    const audioPath = path.join(dir, "audio.mp3");
    await runFfmpeg(["-i", file.path, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", audioPath]);
    const audioBase64 = fs.readFileSync(audioPath).toString("base64");
    lap("extract audio");

    // 2) စကားနားထောင်ပြီး ဘာသာပြန် (ဘာသာတစ်မျိုးတည်း)
    const rawTranslation = await speechToTranslation(audioPath, audioBase64, opts, job);
    const translated = cleanNarration(rawTranslation);
    lap("speech→translated");

    // 3) အသံတစ်မျိုးတည်းနဲ့ အသံဖန်တီး
    const primary = TTS_PRIORITY === "gemini" ? "gemini" : "edge";
    const secondary = primary === "gemini" ? "edge" : "gemini";
    const segments = buildSegments(translated, opts.voice, primary === "edge" ? EDGE_CHUNK : GEMINI_CHUNK);
    if (!segments.length) {
      throw new Error("ဘာသာပြန်စာသားမှ အသံဖန်တီးရန် စာကြောင်း မတွေ့ပါ။");
    }
    console.log(`[job ${job.id.slice(0, 6)}] TTS segments: ${segments.length}`);

    // engine တစ်ခုနဲ့ segment အားလုံးကို ဖတ်ပြီး အောင်မြင်မှ ပြန်ပေး
    const runTts = async (engine) => {
      const parts = new Array(segments.length);
      let nextIdx = 0, doneCount = 0, failed = null;
      const worker = async () => {
        while (!failed) {
          const i = nextIdx++;
          if (i >= segments.length) return;
          const seg = segments[i];
          try {
            parts[i] = await synthChunk(engine, seg.text, seg.voiceKey, dir, `${engine}-${i}`, opts.targetLanguage);
          } catch (e) {
            failed = e;
            return;
          }
          doneCount++;
          setJob(job, {
            progress: 35 + Math.round((doneCount / segments.length) * 45),
            message: `အသံ ဖန်တီးနေပါသည်... (${doneCount}/${segments.length})`
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(TTS_CONCURRENCY, segments.length) }, worker));
      if (failed) throw failed;
      return parts;
    };

    // ပုံသေ Edge (အခမဲ့)။ TTS_ENGINE=gemini ဆိုရင် Gemini အရင်။
    // တစ်ခုမရရင် job တစ်ခုလုံးကို တခြား engine နဲ့ အစကပြန်လုပ် (အသံပုံစံ မရောစေရန်)
    let pcmParts;
    try {
      pcmParts = await runTts(primary);
    } catch (err) {
      console.error(`${primary} TTS failed, redoing whole job with ${secondary}:`, err.message);
      if (secondary === "gemini" && !ai) throw err;
      setJob(job, { progress: 35, message: "အသံ engine ပြောင်းပြီး ပြန်ဖန်တီးနေပါသည်..." });
      pcmParts = await runTts(secondary);
    }
    lap("TTS");

    const ttsRate = pcmParts[0].rate;
    const pcm = Buffer.concat(pcmParts.map((x) => x.pcm));
    const pcmPath = path.join(dir, "tts.pcm");
    const ttsWav = path.join(dir, "tts.wav");
    fs.writeFileSync(pcmPath, pcm);
    await runFfmpeg(["-f", "s16le", "-ar", String(ttsRate), "-ac", "1", "-i", pcmPath, ttsWav]);

    // 4) မူရင်းအသံကို မထည့်ဘဲ ဘာသာပြန်အသံသက်သက်ကို ဗီဒီယိုနဲ့ ပေါင်း
    setJob(job, { progress: 85, message: "အသံအသစ်ကို ဗီဒီယိုနဲ့ ညှိပြီး ပေါင်းနေပါသည်..." });
    const ttsDuration = pcm.length / (ttsRate * 2);
    let tempo = ttsDuration / info.duration;
    let note = "";
    let tempoFilter = "anull";
    if (tempo > 1.02) {
      if (tempo > MAX_TEMPO) {
        note = " (အသံက ဗီဒီယိုထက် ရှည်လွန်းလို့ နောက်ဆုံးပိုင်း အနည်းငယ် ဖြတ်ခံရပါသည်)";
        tempo = MAX_TEMPO;
      } else {
        note = " (အသံကို ဗီဒီယိုအရှည်နဲ့ ကိုက်အောင် ညင်သာစွာ ညှိပေးထားသည်)";
      }
      tempoFilter = `atempo=${tempo.toFixed(3)}`;
    }

    const fadeOutStart = Math.max(0, info.duration - 0.15);
    const filter = `[1:a]${tempoFilter},afade=t=in:st=0:d=0.05,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=0.15,apad[a]`;

    const outPath = path.join(dir, "output.mp4");
    const baseArgs = [
      "-i", file.path,
      "-i", ttsWav,
      "-filter_complex", filter,
      "-map", "0:v:0",   // ဗီဒီယိုပုံသာ ယူ (မူရင်းအသံ မပါ)
      "-map", "[a]"      // ဘာသာပြန်အသံသာ ထည့်
    ];
    const tailArgs = [
      "-c:a", "aac", "-b:a", "128k",
      "-t", String(info.duration),
      "-movflags", "+faststart",
      outPath
    ];

    try {
      await runFfmpeg([...baseArgs, "-c:v", "copy", ...tailArgs]);
    } catch (copyErr) {
      console.error("Video copy failed, re-encoding:", copyErr.message);
      setJob(job, { progress: 90, message: "ဗီဒီယိုကို ပြန်လည်ပြင်ဆင်နေပါသည်... (အချိန်ကြာနိုင်သည်)" });
      await runFfmpeg([
        ...baseArgs,
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p",
        ...tailArgs
      ]);
    }

    lap("mux done");
    setJob(job, {
      status: "done",
      progress: 100,
      message: "ပြီးစီးပါပြီ။" + note,
      outPath,
      outDir: dir,
      translatedText: translated
    });
  } catch (err) {
    console.error("Job failed:", err);
    setJob(job, { status: "error", progress: 0, error: err.message || "Video ဘာသာပြန်မအောင်မြင်ပါ။" });
    safeRm(dir);
  } finally {
    try { recordUsage(job); } catch (e) { console.error("recordUsage failed:", e.message); }
    safeRm(file.path);
  }
}


/* ---------------- အသုံးပြုမှု စာရင်း (Admin) ---------------- */
// USAGE_FILE ကို Render Disk (ဥပမာ /var/data/usage.json) ပေါ်ထားမှ restart/deploy လုပ်လည်း မပျောက်ပါ။
// Free tier မှာ disk မရှိလို့ မသတ်မှတ်ရင် restart/deploy တိုင်း ပျောက်ပါမယ်။
const USAGE_FILE = process.env.USAGE_FILE || path.join(os.tmpdir(), "soe-usage.json");
let usage = [];
try { usage = JSON.parse(fs.readFileSync(USAGE_FILE, "utf8")); } catch (e) { usage = []; }
let usageTimer = null;
function saveUsage() {
  clearTimeout(usageTimer);
  usageTimer = setTimeout(() => fs.writeFile(USAGE_FILE, JSON.stringify(usage), () => {}), 500);
}
// မြန်မာစံတော်ချိန် (UTC+6:30) နဲ့ ရက်ခွဲ
const mmDay = (t) => new Date(t + 6.5 * 3600 * 1000).toISOString().slice(0, 10);

function getClientId(req) {
  const id = String(req.body?.clientId || req.get("x-client-id") || "").replace(/[^\w-]/g, "").slice(0, 64);
  if (id) return id;
  return "ip-" + crypto.createHash("sha1").update(String(req.ip || "")).digest("hex").slice(0, 10);
}

function recordUsage(job) {
  usage.push({
    t: Date.now(),
    client: job.clientId,
    status: job.status === "done" ? "done" : "error",
    seconds: Math.round(job.videoSeconds || 0),
    source: job.source,
    target: job.target,
    voice: job.voice,
    error: job.status === "done" ? undefined : String(job.error || "").slice(0, 120)
  });
  if (usage.length > 20000) usage = usage.slice(-20000);
  saveUsage();
}

function buildStats() {
  const days = {};
  const users = {};
  for (const u of usage) {
    const d = mmDay(u.t);
    const day = (days[d] ||= { date: d, jobs: 0, ok: 0, failed: 0, seconds: 0, clients: new Set() });
    day.jobs++;
    day.clients.add(u.client);
    if (u.status === "done") { day.ok++; day.seconds += u.seconds; } else day.failed++;

    const us = (users[u.client] ||= { client: u.client, jobs: 0, ok: 0, seconds: 0, last: 0, today: 0, targets: {} });
    us.jobs++;
    if (u.status === "done") { us.ok++; us.seconds += u.seconds; }
    us.last = Math.max(us.last, u.t);
    if (d === mmDay(Date.now())) us.today++;
    us.targets[u.target] = (us.targets[u.target] || 0) + 1;
  }
  const dayList = Object.values(days)
    .map((d) => ({ date: d.date, users: d.clients.size, jobs: d.jobs, ok: d.ok, failed: d.failed, minutes: +(d.seconds / 60).toFixed(1) }))
    .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);
  const userList = Object.values(users)
    .map((u) => ({ ...u, minutes: +(u.seconds / 60).toFixed(1), seconds: undefined }))
    .sort((a, b) => b.last - a.last).slice(0, 200);
  const today = dayList.find((d) => d.date === mmDay(Date.now())) || { users: 0, jobs: 0, minutes: 0 };
  return {
    totalUsers: Object.keys(users).length,
    totalJobs: usage.length,
    totalMinutes: +(usage.reduce((a, u) => a + (u.status === "done" ? u.seconds : 0), 0) / 60).toFixed(1),
    today,
    days: dayList,
    users: userList,
    recent: usage.slice(-50).reverse().map((u) => ({
      time: new Date(u.t + 6.5 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19),
      client: u.client, status: u.status, minutes: +(u.seconds / 60).toFixed(1),
      source: u.source, target: u.target, error: u.error
    }))
  };
}

// စမ်းမှားတာ ၅ ခါရင် အဲဒီ IP ကို ၁၅ မိနစ် ပိတ်
const ADMIN_MAX_FAILS = 5;
const ADMIN_BLOCK_MS = 15 * 60 * 1000;
const adminFails = new Map(); // ip -> { count, until }

function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function adminOnly(req, res, next) {
  const key = process.env.ADMIN_KEY;
  if (!key) return res.status(403).send("ADMIN_KEY ကို Render env ထဲ မသတ်မှတ်ရသေးပါ။");

  const ip = String(req.ip || "unknown");
  const rec = adminFails.get(ip) || { count: 0, until: 0 };
  if (rec.until > Date.now()) {
    return res.status(429).send("စမ်းမှားများလွန်းလို့ ခဏပိတ်ထားပါသည်။ ၁၅ မိနစ်နေမှ ပြန်စမ်းပါ။");
  }
  if (!safeEqual(req.query.key || "", key)) {
    rec.count++;
    if (rec.count >= ADMIN_MAX_FAILS) { rec.until = Date.now() + ADMIN_BLOCK_MS; rec.count = 0; }
    adminFails.set(ip, rec);
    return res.status(401).send("Unauthorized");
  }
  adminFails.delete(ip);
  next();
}

// မှတ်ဉာဏ်မပြည့်စေရန် ဟောင်းတာ ဖယ်
setInterval(() => {
  const now = Date.now();
  for (const [ip, r] of adminFails) if (r.until < now && r.count === 0) adminFails.delete(ip);
}, 30 * 60 * 1000);

app.get("/admin/stats", adminOnly, (req, res) => res.json(buildStats()));

app.get("/admin", adminOnly, (req, res) => {
  res.type("html").send(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>SOE Admin</title>
<style>
body{font-family:system-ui,sans-serif;background:#0b1220;color:#e5e7eb;margin:0;padding:14px}
h2{margin:18px 0 8px;font-size:16px;color:#38bdf8}
.cards{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.card{background:#1e293b;border-radius:12px;padding:12px}.card b{display:block;font-size:22px;color:#4ade80}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:12px}
th,td{padding:6px 8px;border-bottom:1px solid #334155;text-align:left;white-space:nowrap}th{color:#94a3b8}
.err{color:#f87171}
</style></head><body>
<h1 style="font-size:18px">SOE AI TRANSLATOR — Admin</h1><div id="app">Loading...</div>
<script>
const key=new URLSearchParams(location.search).get("key");
fetch("/admin/stats?key="+encodeURIComponent(key)).then(r=>r.json()).then(s=>{
const t=(h,rows)=>'<div class="wrap"><table><tr>'+h.map(x=>'<th>'+x+'</th>').join('')+'</tr>'+rows.map(r=>'<tr>'+r.map(x=>'<td>'+x+'</td>').join('')+'</tr>').join('')+'</table></div>';
const ago=ms=>new Date(ms+6.5*3600*1000).toISOString().replace('T',' ').slice(0,16);
document.getElementById('app').innerHTML=
'<div class="cards"><div class="card">လူစုစုပေါင်း<b>'+s.totalUsers+'</b></div>'+
'<div class="card">ယနေ့ လူ<b>'+s.today.users+'</b></div>'+
'<div class="card">စုစုပေါင်း ဗီဒီယိုမိနစ်<b>'+s.totalMinutes+'</b></div>'+
'<div class="card">ယနေ့ ဗီဒီယိုမိနစ်<b>'+s.today.minutes+'</b></div></div>'+
'<h2>ရက်အလိုက်</h2>'+t(['ရက်စွဲ','လူ','job','အောင်','ကျ','မိနစ်'],s.days.map(d=>[d.date,d.users,d.jobs,d.ok,d.failed,d.minutes]))+
'<h2>လူတစ်ယောက်ချင်း</h2>'+t(['ID','စုစုပေါင်း','ယနေ့','မိနစ်','နောက်ဆုံး'],s.users.map(u=>[u.client,u.jobs,u.today,u.minutes,ago(u.last)]))+
'<h2>နောက်ဆုံး ၅၀</h2>'+t(['အချိန်','ID','အခြေအနေ','မိနစ်','ဘာသာ','Error'],s.recent.map(r=>[r.time,r.client,r.status,r.minutes,(r.source||'')+'→'+(r.target||''),'<span class="err">'+(r.error||'')+'</span>']));
}).catch(e=>document.getElementById('app').textContent='Error: '+e);
</script></body></html>`);
});

// multer error (ဖိုင်ကြီးလွန်း စသည်) ကို JSON နဲ့ ပြန်ပေး
function handleUpload(req, res, next) {
  upload.single("video")(req, res, (err) => {
    if (err) {
      const msg = err.code === "LIMIT_FILE_SIZE"
        ? "ဖိုင်က ၃၀၀MB ထက် ကြီးနေပါသည်။"
        : "Upload မအောင်မြင်ပါ။";
      return res.status(400).json({ error: msg });
    }
    next();
  });
}

app.post("/api/translate", handleUpload, (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Video ဖိုင် မပါပါ။" });
  }
  if (!ai && !groqKey) {
    safeRm(req.file.path);
    return res.status(500).json({ error: "Render Environment ထဲတွင် GROQ_API_KEY သို့မဟုတ် GEMINI_API_KEY မရှိသေးပါ။" });
  }

  // တပြိုင်နက် job များလွန်းရင် server မပျက်စေရန် ငြင်းပယ်
  const activeJobs = [...jobs.values()].filter((j) => j.status === "queued" || j.status === "processing").length;
  if (activeJobs >= MAX_ACTIVE_JOBS) {
    safeRm(req.file.path);
    return res.status(429).json({ error: "အလုပ်များနေပါသည်။ ခဏနေပြီး ပြန်စမ်းပါ။" });
  }

  const jobId = crypto.randomUUID();
  const job = {
    id: jobId,
    status: "queued",
    progress: 1,
    message: "အလုပ်စတင်ရန် စီစဉ်နေပါသည်...",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    clientId: getClientId(req)
  };
  jobs.set(jobId, job);

  const opts = {
    sourceLanguage: req.body?.sourceLanguage || "auto",
    targetLanguage: TARGETS[req.body?.targetLanguage] ? req.body.targetLanguage : "my",
    voice: normalizeVoice(req.body?.voice)
  };

  job.source = opts.sourceLanguage;
  job.target = opts.targetLanguage;
  job.voice = opts.voice;

  processJob(job, req.file, opts);

  return res.json({ jobId });
});

app.get("/api/job/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: "အလုပ်ကို မတွေ့ပါ။ (Server ပြန်စသွားနိုင်သည်၊ ပြန်စမ်းပါ)" });
  }
  res.json({
    status: job.status,
    progress: job.progress,
    message: job.message,
    error: job.error,
    translatedText: job.status === "done" ? job.translatedText : undefined
  });
});

app.get("/api/download/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "done" || !job.outPath || !fs.existsSync(job.outPath)) {
    return res.status(404).json({ error: "ဖိုင်ကို မတွေ့ပါ။" });
  }
  if (req.query.inline) {
    return res.type("video/mp4").sendFile(job.outPath);
  }
  return res.download(job.outPath, "soe-translated.mp4");
});

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.updatedAt > 30 * 60 * 1000) {
      safeRm(job.outDir);
      jobs.delete(id);
    }
  }
}, 5 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
