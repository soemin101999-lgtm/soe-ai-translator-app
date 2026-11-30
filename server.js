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
app.set("trust proxy", 1);

app.use(cors());
app.use(express.json({ limit: "10mb" }));

const geminiKeys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);
const groqKey = process.env.GROQ_API_KEY;
const APP_SECRET = process.env.APP_SECRET || "";
const ADMIN_KEY = process.env.ADMIN_KEY || "";

let keyIndex = 0;
function getAiClient() {
  if (!geminiKeys.length) return null;
  const key = geminiKeys[keyIndex % geminiKeys.length];
  return new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: "v1beta" } });
}
function rotateGeminiKey() {
  if (geminiKeys.length > 1) {
    keyIndex = (keyIndex + 1) % geminiKeys.length;
    console.log(`[gemini] rotated to key #${(keyIndex % geminiKeys.length) + 1}`);
  }
}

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

const TARGETS = {
  my: { label: "Myanmar (Burmese)", mm: "my", edge: { male: "my-MM-ThihaNeural", female: "my-MM-NilarNeural" } },
  th: { label: "Thai", mm: "th", edge: { male: "th-TH-NiwatNeural", female: "th-TH-PremwadeeNeural" } },
  en: { label: "English", mm: "en", edge: { male: "en-US-GuyNeural", female: "en-US-JennyNeural" } },
  zh: { label: "Simplified Chinese (Mandarin)", mm: "zh-CN", edge: { male: "zh-CN-YunxiNeural", female: "zh-CN-XiaoxiaoNeural" } }
};
const getTarget = (code) => TARGETS[code] || TARGETS.my;

const CHARS_PER_SEC = { my: 11, th: 11, en: 15, zh: 4.5 };

// အသံ ၂ မျိုးပဲ: B ယောက်ျား၊ G မိန်းကလေး (သဘာဝအသံ၊ မြှင့်/နှေး မညှိ)
const PROFILES = {
  B: { edge: "male",   pitch: "+0Hz", rate: "+0%", gem: "Charon", style: "a calm man" },
  G: { edge: "female", pitch: "+0Hz", rate: "+0%", gem: "Kore",   style: "a calm woman" }
};
const TAG_MAP = { B: "B", C: "B", M: "B", OM: "B", G: "G", F: "G", OF: "G" };
const normTag = (t) => TAG_MAP[String(t || "").toUpperCase()] || null;
const isFemaleTag = (t) => normTag(t) === "G";
const SOFT_VOICE = process.env.SOFT_VOICE !== "false";
// အင်္ဂလိပ်ညွှန်ကြားချက်ကို Gemini က အသံထွက်ဖတ်မိနိုင်လို့ ပုံသေ ပိတ်ထားသည်
const GEMINI_STYLE_PROMPT = process.env.GEMINI_STYLE_PROMPT === "true";
// ဗီဒီယိုတစ်ခုလုံး အသံတစ်မျိုးတည်း (ရွေးထားတဲ့ အမျိုးသား/အမျိုးသမီး)။ SINGLE_VOICE=false ဆိုရင် အသံခွဲမယ်
const SINGLE_VOICE = process.env.SINGLE_VOICE !== "false";
// TTS_FALLBACK=false ဆိုရင် Edge မရတဲ့အခါ Gemini အသံနဲ့ မရောဘဲ error ပြမယ် (အသံတူစေရန်)
const TTS_FALLBACK = process.env.TTS_FALLBACK !== "false";
const MAX_VIDEO_SECONDS = 7 * 60;
const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
const TTS_SAMPLE_RATE = 24000;
const MAX_TEMPO = Math.min(2, Number(process.env.MAX_TEMPO) || 1.7);
const GEMINI_TIMEOUT_MS = 90 * 1000;
const TTS_CONCURRENCY = 2;
const JOB_CONCURRENCY = Number(process.env.JOB_CONCURRENCY) || 1;
const RATE_LIMIT_PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR) || 30;
const TTS_PRIORITY = (process.env.TTS_PRIORITY || "edge").toLowerCase();
const MERGE_SHORT = process.env.MERGE_SHORT === "true";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function shortError(err, max = 160) {
  let msg = String(err?.message || err || "");
  try {
    const j = JSON.parse(msg);
    if (j?.error?.message) msg = `${j.error.code || ""} ${j.error.message}`.trim();
  } catch (e) { /* JSON မဟုတ် */ }
  return msg.replace(/\s+/g, " ").slice(0, max);
}

/* ---------------- auth + rate limit ---------------- */
app.use("/api", (req, res, next) => {
  if (!APP_SECRET) return next();
  const given = req.get("x-app-secret") || req.query.key;
  if (given !== APP_SECRET) return res.status(401).json({ error: "ခွင့်ပြုချက် မရှိပါ။" });
  next();
});

const hits = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const list = (hits.get(req.ip) || []).filter((t) => now - t < 3600 * 1000);
  if (list.length >= RATE_LIMIT_PER_HOUR) {
    return res.status(429).json({ error: "တစ်နာရီအတွင်း အကြိမ်များလွန်းပါသည်။ ခဏစောင့်ပါ။" });
  }
  list.push(now);
  hits.set(req.ip, list);
  next();
}

/* ---------------- daily quota ---------------- */
const QUOTA_ENABLED = process.env.QUOTA_ENABLED === "true";
const DAILY_FREE = Number(process.env.DAILY_FREE) || 3;
const MAX_ADS_PER_DAY = Number(process.env.MAX_ADS_PER_DAY) || 10;
const AD_COOLDOWN_MS = Number(process.env.AD_COOLDOWN_MS) || 15 * 1000;
const usage = new Map();

const dayKey = () => new Date(Date.now() + 6.5 * 3600 * 1000).toISOString().slice(0, 10);

function getUsage(id) {
  const day = dayKey();
  let u = usage.get(id);
  if (!u || u.day !== day) {
    u = { day, used: 0, ads: 0, lastAd: 0 };
    usage.set(id, u);
  }
  return u;
}
const remainingOf = (u) => Math.max(0, DAILY_FREE + u.ads - u.used);

function deviceId(req) {
  const id = String(req.get("x-device-id") || req.query.deviceId || "").trim();
  return /^[\w-]{8,64}$/.test(id) ? id : null;
}

function refundQuota(job) {
  if (!job.deviceId || job.refunded) return;
  const u = getUsage(job.deviceId);
  if (u.day === job.quotaDay) u.used = Math.max(0, u.used - 1);
  job.refunded = true;
}

app.get("/api/quota", (req, res) => {
  const id = deviceId(req);
  if (!id) return res.status(400).json({ error: "x-device-id မပါပါ။" });
  const u = getUsage(id);
  res.json({
    remaining: remainingOf(u),
    freePerDay: DAILY_FREE,
    adsWatched: u.ads,
    canWatchAd: u.ads < MAX_ADS_PER_DAY
  });
});

app.post("/api/reward-ad", (req, res) => {
  const id = deviceId(req);
  if (!id) return res.status(400).json({ error: "x-device-id မပါပါ။" });
  const u = getUsage(id);
  if (u.ads >= MAX_ADS_PER_DAY) {
    return res.status(429).json({ error: "ယနေ့ ကြော်ငြာကြည့်ခွင့် ကုန်သွားပါပြီ။", remaining: remainingOf(u) });
  }
  if (Date.now() - u.lastAd < AD_COOLDOWN_MS) {
    return res.status(429).json({ error: "ခဏစောင့်ပြီး ပြန်စမ်းပါ။", remaining: remainingOf(u) });
  }
  u.ads++;
  u.lastAd = Date.now();
  res.json({ remaining: remainingOf(u) });
});

/* ---------------- basic routes ---------------- */
app.get("/", (req, res) => {
  res.json({ status: "ok", service: "SOE AI TRANSLATOR Backend" });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    hasApiKey: geminiKeys.length > 0,
    geminiKeyCount: geminiKeys.length,
    hasGroqKey: Boolean(groqKey),
    hasFfmpeg: Boolean(ffmpegPath),
    singleVoice: SINGLE_VOICE,
    ttsFallback: TTS_FALLBACK
  });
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
  if (/PerDay|per day/i.test(m)) {
    ms = 60 * 60 * 1000;
    rotateGeminiKey();
  } else if (/429|RESOURCE_EXHAUSTED/i.test(m)) {
    ms = 2 * 60 * 1000;
    rotateGeminiKey();
  } else if (/503|UNAVAILABLE|abort|timeout|timed out/i.test(m)) {
    ms = 2 * 60 * 1000;
  } else if (/404|NOT_FOUND|no longer available/i.test(m)) {
    ms = 6 * 60 * 60 * 1000;
  }
  if (ms) modelCooldown.set(model, Date.now() + ms);
}

async function generateText(contents) {
  if (!geminiKeys.length) throw new Error("GEMINI_API_KEY မရှိပါ။");
  let order = [...new Set([workingTextModel, ...TEXT_MODELS].filter(Boolean))];
  const active = order.filter((m) => (modelCooldown.get(m) || 0) <= Date.now());
  if (active.length) order = active;
  const errors = [];
  for (const model of order) {
    for (let kTry = 0; kTry < Math.max(1, geminiKeys.length); kTry++) {
      const client = getAiClient();
      try {
        const response = await client.models.generateContent({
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
        break;
      } catch (err) {
        console.error(`Model ${model} failed:`, err.message);
        coolDown(model, err);
        if (/429|RESOURCE_EXHAUSTED|PerDay|per day/i.test(String(err?.message || err)) && geminiKeys.length > 1) {
          continue;
        }
        errors.push(`${model}: ${shortError(err)}`);
        break;
      }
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
async function ttsChunk(text, voiceName, style = "") {
  if (!geminiKeys.length) throw new Error("GEMINI_API_KEY မရှိပါ။");
  const spokenText = style ? `${style}: ${text}` : text;
  const order = [...new Set([workingTtsModel, ...TTS_MODELS].filter(Boolean))];
  const errors = [];
  for (const model of order) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const client = getAiClient();
      try {
        const response = await client.models.generateContent({
          model,
          contents: [{ role: "user", parts: [{ text: spokenText }] }],
          config: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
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
        if (/429|RESOURCE_EXHAUSTED|PerDay|per day/i.test(String(err?.message || err))) {
          rotateGeminiKey();
        }
        if (attempt === 1) errors.push(`${model}: ${shortError(err)}`);
        else await sleep(2000);
      }
    }
  }
  throw new Error("TTS မအောင်မြင်ပါ။ " + (errors.join(" | ") || "model မရပါ။"));
}

/* ---------------- Edge TTS (အခမဲ့) ---------------- */
async function edgeTtsChunk(text, profile, dir, idx, target) {
  const tts = new MsEdgeTTS();
  try {
    const voices = getTarget(target).edge;
    await tts.setMetadata(
      voices[profile.edge] || voices.male,
      OUTPUT_FORMAT.WEBM_24KHZ_16BIT_MONO_OPUS
    );
    const neutral = profile.rate === "+0%" && profile.pitch === "+0Hz";
    const { audioStream } = neutral
      ? await tts.toStream(text)
      : await tts.toStream(text, { rate: profile.rate, pitch: profile.pitch });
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
    const inFile = path.join(dir, `edge-${idx}.webm`);
    const outFile = path.join(dir, `edge-${idx}.pcm`);
    fs.writeFileSync(inFile, audio);
    await runFfmpeg(["-i", inFile, "-f", "s16le", "-ar", String(TTS_SAMPLE_RATE), "-ac", "1", outFile]);
    return { pcm: fs.readFileSync(outFile), rate: TTS_SAMPLE_RATE };
  } finally {
    try { if (typeof tts.close === "function") tts.close(); } catch (e) { /* ignore */ }
  }
}

async function edgeWithRetry(text, profile, dir, idx, target) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await edgeTtsChunk(text, profile, dir, idx, target);
    } catch (err) {
      lastErr = err;
      console.error(`Edge TTS attempt ${attempt + 1} failed:`, err.message);
      if (attempt === 0) await sleep(600);
    }
  }
  throw lastErr;
}

function profileFor(voiceKey, tag) {
  const t = normTag(tag) || (voiceKey === "female" ? "G" : "B");
  return PROFILES[t];
}

function geminiStyle(profile) {
  if (!GEMINI_STYLE_PROMPT) return "";
  return `Say ${SOFT_VOICE ? "softly and gently, " : ""}in the voice of ${profile.style}`;
}

// state = job တစ်ခုအတွက် engine ကို lock လုပ်ထားမယ် (Edge/Gemini အသံ မရောစေရန်)
async function synthChunk(text, voiceKey, dir, idx, target, tag = "B", state = {}) {
  const profile = profileFor(voiceKey, tag);
  const gem = () => ttsChunk(text, profile.gem, geminiStyle(profile));
  const edge = () => edgeWithRetry(text, profile, dir, idx, target);

  if (state.useGemini) return gem();
  if (state.useEdge) return edge();

  if (TTS_PRIORITY === "gemini" && geminiKeys.length) {
    try {
      return await gem();
    } catch (err) {
      console.error("Gemini TTS failed, switching to Edge:", err.message);
      if (!TTS_FALLBACK) throw err;
      state.useEdge = true;
      return await edge();
    }
  }
  try {
    return await edge();
  } catch (err) {
    console.error("Edge TTS failed twice:", err.message);
    if (!geminiKeys.length || !TTS_FALLBACK) throw err;
    state.useGemini = true;
    return await gem();
  }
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

/* ---------------- timing helpers ---------------- */
const TS_PREFIX = /^\s*\[?\s*\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?\s*\]?\s*[|:]?\s*/;

function parseTimedSegments(scriptText, duration, fallbackVoice = "male") {
  const lines = String(scriptText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\[(OM|OF|M|F|B|G|C)\]\s*\[?\s*(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*\]?\s*[|:]?\s*(.+)$/i);
    if (!m) continue;
    const tag = normTag(m[1]) || (fallbackVoice === "female" ? "G" : "B");
    const start = Number(m[2]);
    const end = Number(m[3]);
    const text = m[4].trim();
    if (!text || !(end > start) || start > duration + 1) continue;
    out.push({
      tag,
      voiceKey: isFemaleTag(tag) ? "female" : "male",
      text,
      start: Math.min(start, Math.max(0, duration - 0.3)),
      end: Math.min(end, duration)
    });
  }
  if (!lines.length || out.length < Math.ceil(lines.length * 0.6)) return [];
  out.sort((a, b) => a.start - b.start);
  return out;
}

function detectSpeech(audioPath, duration) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, [
      "-hide_banner", "-nostats", "-i", audioPath,
      "-af", "silencedetect=noise=-28dB:d=0.4",
      "-f", "null", "-"
    ]);
    let err = "";
    p.stderr.on("data", (d) => { err += d; if (err.length > 200000) err = err.slice(-200000); });
    p.on("error", reject);
    p.on("close", () => {
      const starts = [...err.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
      const ends = [...err.matchAll(/silence_end:\s*([\d.]+)/g)].map((m) => Number(m[1]));
      let speechStart = 0;
      if (starts.length && starts[0] <= 0.15 && ends.length) speechStart = ends[0];
      let speechEnd = duration;
      if (starts.length > ends.length) speechEnd = Math.max(speechStart, starts[starts.length - 1]);
      resolve({ speechStart, speechEnd, onsets: ends });
    });
  });
}

function calibrateTimed(timed, sp, duration) {
  const gs = Math.min(...timed.map((t) => t.start));
  const ge = Math.max(...timed.map((t) => t.end));
  const span = ge - gs;
  const real = sp.speechEnd - sp.speechStart;
  console.log(`[calibrate] gemini ${gs.toFixed(1)}-${ge.toFixed(1)}s, real speech ${sp.speechStart.toFixed(1)}-${sp.speechEnd.toFixed(1)}s`);
  let out = timed.map((t) => ({ ...t }));
  if (span > 1 && real > 1 && (Math.abs(ge - sp.speechEnd) > 1 || Math.abs(gs - sp.speechStart) > 0.8)) {
    const k = real / span;
    out = out.map((t) => ({
      ...t,
      start: sp.speechStart + (t.start - gs) * k,
      end: sp.speechStart + (t.end - gs) * k
    }));
  }
  const onsets = [sp.speechStart, ...sp.onsets];
  const used = new Set();
  out = out.map((t) => {
    let best = null, bd = 1.2;
    for (const o of onsets) {
      const d = Math.abs(o - t.start);
      if (d < bd && !used.has(o)) { bd = d; best = o; }
    }
    if (best !== null) {
      used.add(best);
      const shift = best - t.start;
      return { ...t, start: best, end: t.end + shift };
    }
    return t;
  });
  out.sort((a, b) => a.start - b.start);
  for (const t of out) {
    t.start = Math.min(Math.max(0, t.start), Math.max(0, duration - 0.3));
    t.end = Math.min(duration, Math.max(t.end, t.start + 0.3));
  }
  return out;
}

function autoTime(segments, sp) {
  const total = segments.reduce((a, s) => a + s.text.length, 0) || 1;
  const span = Math.max(1, sp.speechEnd - sp.speechStart);
  let t = sp.speechStart;
  return segments.map((s) => {
    const d = (span * s.text.length) / total;
    const o = { ...s, start: t, end: t + d };
    t += d;
    return o;
  });
}

async function synthSegment(seg, dir, idx, target, state = {}) {
  const pieces = splitForTts(seg.text, 450);
  const outs = [];
  for (let k = 0; k < pieces.length; k++) {
    outs.push(await synthChunk(pieces[k], seg.voiceKey, dir, `${idx}_${k}`, target, seg.tag, state));
  }
  return { pcm: Buffer.concat(outs.map((o) => o.pcm)), rate: outs[0].rate };
}

async function tempoPcm(pcm, rate, t, dir, idx) {
  const inF = path.join(dir, `seg-${idx}.pcm`);
  const outF = path.join(dir, `seg-${idx}-t.pcm`);
  fs.writeFileSync(inF, pcm);
  await runFfmpeg([
    "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", inF,
    "-filter:a", `atempo=${t.toFixed(3)}`,
    "-f", "s16le", "-ar", String(rate), "-ac", "1", outF
  ]);
  return fs.readFileSync(outF);
}

async function buildTimeline(parts, timed, duration, rate, dir) {
  const bytesPerSec = rate * 2;
  const placed = [];
  for (let i = 0; i < timed.length; i++) {
    let pcm = parts[i].pcm;
    const start = timed[i].start;
    const nextStart = i + 1 < timed.length ? timed[i + 1].start : duration;
    // VAD နဲ့ ရှာထားတဲ့ အပိုင်းဆိုရင် အသံက အဲဒီအပိုင်းအဆုံးကျော်ပြီး မပြောစေရ (တိတ်နေတဲ့နေရာမှာ မပြောစေဖို့)
    const tol = timed[i].vad ? 0.4 : 1.5;
    const hardEnd = Math.min(nextStart - 0.05, timed[i].end + tol, duration);
    const slot = Math.max(0.5, hardEnd - start);
    const dur = pcm.length / bytesPerSec;
    if (dur > slot) {
      pcm = await tempoPcm(pcm, rate, Math.min(dur / slot, MAX_TEMPO), dir, i);
    }
    const maxBytes = Math.floor(slot * bytesPerSec) & ~1;
    if (pcm.length > maxBytes) {
      pcm = Buffer.from(pcm.subarray(0, maxBytes));
      const fade = Math.min(Math.floor(rate * 0.08), Math.floor(pcm.length / 2));
      for (let k = 0; k < fade; k++) {
        const off = pcm.length - 2 - k * 2;
        pcm.writeInt16LE(Math.round(pcm.readInt16LE(off) * (k / fade)), off);
      }
    }
    placed.push({ start, pcm });
  }
  const out = Buffer.alloc(Math.ceil(duration * rate) * 2);
  for (const p of placed) {
    const off = Math.floor(p.start * rate) * 2;
    if (off >= out.length) continue;
    const n = Math.min(p.pcm.length, out.length - off) & ~1;
    for (let b = 0; b < n; b += 2) {
      const v = out.readInt16LE(off + b) + p.pcm.readInt16LE(b);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), off + b);
    }
  }
  return out;
}

function parseSpeakerSegments(scriptText, fallbackVoice = "male") {
  const defaultVoice = fallbackVoice === "female" ? "female" : "male";
  const lines = String(scriptText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const raw = [];
  for (const line of lines) {
    const match = line.match(/^\[(OM|OF|M|F|B|G|C)\]\s*(.+)$/i);
    const tag = match ? normTag(match[1]) : null;
    const speech = (match ? match[2] : line).replace(TS_PREFIX, "").trim();
    if (!speech) continue;
    const voiceKey = tag ? (isFemaleTag(tag) ? "female" : "male") : defaultVoice;
    raw.push({ tag: tag || (voiceKey === "female" ? "G" : "B"), voiceKey, text: speech });
  }
  const segments = [];
  for (const s of raw) {
    for (const part of splitForTts(s.text, 450)) {
      segments.push({ tag: s.tag, voiceKey: s.voiceKey, text: part });
    }
  }
  return segments;
}

/* ---------------- diagnostic ---------------- */
app.get("/api/test-gemini", async (req, res) => {
  if (!geminiKeys.length) return res.status(500).json({ ok: false, error: "GEMINI_API_KEY မရှိပါ။" });
  try {
    const text = await generateText("Reply with the single word: OK");
    res.json({ ok: true, textModel: workingTextModel, reply: text.slice(0, 40) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---------------- text translate ---------------- */
app.post("/api/text-translate", rateLimit, async (req, res) => {
  try {
    const { text, sourceLanguage = "auto", targetLanguage = "my" } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ error: "ဘာသာပြန်မည့်စာသား လိုအပ်ပါသည်။" });
    }
    if (!geminiKeys.length) {
      return res.status(500).json({ error: "Render Environment ထဲတွင် GEMINI_API_KEY မရှိသေးပါ။" });
    }
    const prompt =
      `Translate the following ${languageLabel(sourceLanguage)} text into natural, soft, and clear ${getTarget(targetLanguage).label}. ` +
      `Return ONLY the translated ${getTarget(targetLanguage).label} text without explanations or quotes:\n\n${text}`;
    const translatedText = await generateText(prompt);
    return res.json({ translatedText });
  } catch (err) {
    console.error("Translate error:", err);
    return res.status(500).json({ error: err.message || "Server ဘက်တွင် ဘာသာပြန် Error တက်နေပါသည်။" });
  }
});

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

class NoSpeechError extends Error {
  constructor() {
    super("ဗီဒီယိုထဲတွင် စကားပြောသံ မတွေ့ပါ။");
    this.noSpeech = true;
  }
}

/* ---- Groq Whisper ---- */
async function groqTranscribeSegments(filePath, sourceLanguage) {
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(filePath)], { type: "audio/mpeg" }), "audio.mp3");
  form.append("model", process.env.GROQ_STT_MODEL || "whisper-large-v3-turbo");
  form.append("response_format", "verbose_json");
  form.append("timestamp_granularities[]", "segment");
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
  return (data.segments || [])
    .filter((s) => String(s.text || "").trim().length > 1 && !(s.no_speech_prob > 0.6))
    .map((s) => ({ start: Number(s.start), end: Number(s.end), text: String(s.text).trim() }));
}

function mergeShortSegments(segs, maxLen = 9) {
  const out = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (last && (last.end - last.start < 1.5 || s.end - s.start < 0.8) &&
        s.start - last.end < 0.6 && s.end - s.start <= maxLen) {
      last.end = s.end;
      last.text += " " + s.text;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

async function myMemoryTranslate(text, sourceLanguage, targetLanguage = "my") {
  const from = sourceLanguage === "auto" ? "Autodetect" : sourceLanguage === "zh" ? "zh-CN" : sourceLanguage;
  const out = [];
  for (const chunk of splitForTts(text, 450)) {
    const url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(chunk) +
      "&langpair=" + encodeURIComponent(from + "|" + getTarget(targetLanguage).mm);
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    const d = await r.json().catch(() => ({}));
    const t = d?.responseData?.translatedText;
    if (!r.ok || !t || /MYMEMORY WARNING/i.test(t)) throw new Error("MyMemory ဘာသာပြန်မရပါ။");
    out.push(t);
  }
  return out.join(" ");
}

async function translateSegments(segs, sourceLanguage, targetLanguage, audioBase64 = null, defaultTag = "B") {
  const cps = CHARS_PER_SEC[targetLanguage] || 11;
  const items = segs.map((s, i) => ({
    id: i,
    start: Number(s.start.toFixed(1)),
    end: Number(s.end.toFixed(1)),
    seconds: Number((s.end - s.start).toFixed(1)),
    maxChars: Math.max(6, Math.round((s.end - s.start) * cps)),
    text: s.text
  }));
  const common =
    `Translate each item's "text" from ${languageLabel(sourceLanguage)} into natural, clear ${getTarget(targetLanguage).label} for voice dubbing. ` +
    `STRICT RULE: each translation must be speakable within that item's "seconds", so it must NOT exceed "maxChars" characters. ` +
    `Use short simple words, drop filler, keep the meaning. `;

  if (audioBase64) {
    try {
      const prompt =
        `Listen to the audio. The items below are already timed (start/end seconds in this audio). ` + common +
        `Also decide who is speaking in each item by listening to that time range, and set "voice" to one of: ` +
        `B (male voice, boy) or G (female voice, girl). Use B for any male speaker and G for any female speaker. ` +
        `Return ONLY a JSON array of objects like {"voice":"B","text":"..."}, exactly ${items.length} items, same order, no markdown, no explanations.\n\n` +
        JSON.stringify(items);
      const raw = await generateText([
        { role: "user", parts: [{ inlineData: { mimeType: "audio/mp3", data: audioBase64 } }, { text: prompt }] }
      ]);
      const arr = JSON.parse(raw.replace(/```json|```/g, "").trim());
      if (Array.isArray(arr) && arr.length === segs.length && arr.every((x) => String(x?.text || "").trim())) {
        return arr.map((x) => ({ tag: normTag(x.voice) || defaultTag, text: String(x.text).trim() }));
      }
      throw new Error("JSON အရေအတွက် မကိုက်ပါ။");
    } catch (err) {
      console.error("Gemini audio+translate failed, using text-only:", err.message);
    }
  }

  try {
    const prompt =
      common +
      `Return ONLY a JSON array of strings, exactly ${items.length} items, in the same order as the input, with no markdown and no explanations.\n\n` +
      JSON.stringify(items.map(({ id, seconds, maxChars, text }) => ({ id, seconds, maxChars, text })));
    const raw = await generateText(prompt);
    const arr = JSON.parse(raw.replace(/```json|```/g, "").trim());
    if (Array.isArray(arr) && arr.length === segs.length && arr.every((x) => String(x).trim())) {
      return arr.map((x) => ({ tag: defaultTag, text: String(x).trim() }));
    }
    throw new Error("JSON အရေအတွက် မကိုက်ပါ။");
  } catch (err) {
    console.error("Gemini segment translate failed, using MyMemory:", err.message);
    const out = [];
    for (const s of segs) out.push({ tag: defaultTag, text: await myMemoryTranslate(s.text, sourceLanguage, targetLanguage) });
    return out;
  }
}

async function whisperPath(audioPath, opts, job) {
  setJob(job, { progress: 20, message: "စကားပြောသံနဲ့ အချိန်တွေကို နားထောင်နေပါသည်..." });
  let segs = await groqTranscribeSegments(audioPath, opts.sourceLanguage);
  if (!segs.length) throw new NoSpeechError();
  if (MERGE_SHORT) segs = mergeShortSegments(segs);
  setJob(job, { progress: 28, message: "ဘာသာပြန်နေပါသည်..." });
  const defaultTag = opts.voice === "female" ? "G" : "B";
  // အသံတစ်မျိုးတည်းဆိုရင် အသံနားထောင်ပြီး ခွဲခြားစရာမလို → စာသားသက်သက်ပဲ ဘာသာပြန် (ပိုမြန်၊ quota သက်သာ)
  const audioBase64 = geminiKeys.length && !SINGLE_VOICE ? fs.readFileSync(audioPath).toString("base64") : null;
  const translated = await translateSegments(segs, opts.sourceLanguage, opts.targetLanguage, audioBase64, defaultTag);
  return segs.map((s, i) => ({
    tag: translated[i].tag,
    voiceKey: isFemaleTag(translated[i].tag) ? "female" : "male",
    text: translated[i].text,
    start: s.start,
    end: s.end
  }));
}

async function geminiPath(audioBase64, opts, job, duration) {
  setJob(job, {
    progress: 20,
    message: SINGLE_VOICE ? "စကားကို နားထောင်ပြီး ဘာသာပြန်နေပါသည်..." : "ယောက်ျား၊ မိန်းမ အသံများကို နားထောင်ပြီး ခွဲခြားဘာသာပြန်နေပါသည်..."
  });
  const cps = CHARS_PER_SEC[opts.targetLanguage] || 11;
  const prompt =
    `Listen carefully to the actual voices in this audio (spoken language: ${languageLabel(opts.sourceLanguage)}). ` +
    `Identify who is speaking each line by voice pitch and tone: use [B] for any male voice and [G] for any female voice. ` +
    `Translate everything spoken into natural, clear ${getTarget(opts.targetLanguage).label} suitable for voice dubbing. ` +
    `Write one sentence per line in EXACTLY this format: [B] 3.2-6.8 | translated sentence  (the two numbers are the start and end time in seconds, relative to the start of the audio, when that sentence is spoken in the ORIGINAL audio). Return ONLY these lines with no explanations. ` +
    `TIMING RULE: the video is ${Math.round(duration)} seconds long. Each translated line must be speakable within its (end - start) seconds: at most about ${cps} characters per second. Use short simple words, no filler. Never make a line longer than the original speech. ` +
    `If there is no speech, return exactly: NO_SPEECH`;

  const text = await generateText([
    { role: "user", parts: [{ inlineData: { mimeType: "audio/mp3", data: audioBase64 } }, { text: prompt }] }
  ]);
  if (/^NO_SPEECH$/i.test(text.trim())) throw new NoSpeechError();
  return text;
}

const queue = [];
let running = 0;
function enqueue(job, file, opts) {
  queue.push({ job, file, opts });
  setJob(job, { message: `တန်းစီစောင့်နေပါသည်... (${queue.length})` });
  pump();
}
function pump() {
  while (running < JOB_CONCURRENCY && queue.length) {
    const { job, file, opts } = queue.shift();
    running++;
    processJob(job, file, opts).finally(() => {
      running--;
      pump();
    });
  }
}

/* ---------------- VAD: စကားပြောသံ အပိုင်းတွေရဲ့ အချိန်ကို အတိအကျ ရှာ ---------------- */
function detectSpans(audioPath, duration) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, [
      "-hide_banner", "-nostats", "-i", audioPath,
      "-af", "silencedetect=noise=-32dB:d=0.35",
      "-f", "null", "-"
    ]);
    let err = "";
    p.stderr.on("data", (d) => { err += d; if (err.length > 400000) err = err.slice(-400000); });
    p.on("error", reject);
    p.on("close", () => {
      const sil = [];
      let cur = null;
      for (const m of err.matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
        const t = Number(m[2]);
        if (m[1] === "start") cur = Math.max(0, t);
        else { sil.push([cur === null ? 0 : cur, t]); cur = null; }
      }
      if (cur !== null) sil.push([cur, duration]);
      const spans = [];
      let pos = 0;
      for (const [s, e] of sil) {
        if (s - pos >= 0.3) spans.push({ start: pos, end: s });
        pos = Math.max(pos, e);
      }
      if (duration - pos >= 0.3) spans.push({ start: pos, end: duration });
      resolve(spans);
    });
  });
}

// ဆက်စပ်နေတဲ့ အပိုင်းတိုတွေကို ပေါင်း (စာကြောင်းတစ်ကြောင်းစီ ဖြစ်စေရန်)
function mergeSpans(spans, gap = 0.6, maxLen = 14) {
  const out = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.start - last.end < gap && s.end - last.start <= maxLen) last.end = s.end;
    else out.push({ ...s });
  }
  return out.filter((s) => s.end - s.start >= 0.4);
}

// VAD နဲ့ ရှာထားတဲ့ အပိုင်းတစ်ခုချင်းစီကို Gemini က နားထောင်ပြီး ဘာသာပြန် (အချိန်ကို Gemini ဆီက မယူ)
async function vadTranslate(audioBase64, spans, opts) {
  const cps = CHARS_PER_SEC[opts.targetLanguage] || 11;
  const items = spans.map((s, i) => ({
    id: i,
    start: Number(s.start.toFixed(1)),
    end: Number(s.end.toFixed(1)),
    seconds: Number((s.end - s.start).toFixed(1)),
    maxChars: Math.max(6, Math.round((s.end - s.start) * cps))
  }));
  const prompt =
    `Listen to this audio (spoken language: ${languageLabel(opts.sourceLanguage)}). ` +
    `The JSON list below gives time ranges (seconds from the start of the audio) where sound was detected. ` +
    `For EACH range, listen to exactly that part and translate what is SPOKEN into natural ${getTarget(opts.targetLanguage).label} for voice dubbing. ` +
    `If a range contains no spoken words (only music, noise, singing or silence), return an empty string "" for it. ` +
    `Each translation must be speakable within that range's "seconds" and must NOT exceed its "maxChars" characters, so use short simple words and drop filler. ` +
    `Return ONLY a JSON array of strings with exactly ${items.length} items, in the same order, with no markdown and no explanations.\n\n` +
    JSON.stringify(items);
  const raw = await generateText([
    { role: "user", parts: [{ inlineData: { mimeType: "audio/mp3", data: audioBase64 } }, { text: prompt }] }
  ]);
  const arr = JSON.parse(raw.replace(/```json|```/g, "").trim());
  if (!Array.isArray(arr) || arr.length !== spans.length) throw new Error("JSON အရေအတွက် မကိုက်ပါ။");
  return arr.map((x) => String(x || "").trim());
}

async function processJob(job, file, opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "soe-job-"));
  const t0 = Date.now();
  const tag = job.id.slice(0, 6);
  const lap = (name) => console.log(`[job ${tag}] ${name}: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  try {
    setJob(job, { status: "processing", progress: 3, message: "ဗီဒီယိုကို စစ်ဆေးနေပါသည်..." });
    const info = await probeVideo(file.path);
    if (!info.hasVideo || !info.duration) throw new Error("ဗီဒီယိုဖိုင်ကို ဖတ်၍မရပါ။");
    if (!info.hasAudio) throw new Error("ဤဗီဒီယိုတွင် အသံ မပါပါ။");
    if (info.duration > MAX_VIDEO_SECONDS) {
      throw new Error("ဗီဒီယိုက အရှည်လွန်းပါသည်။ ၇ မိနစ်အောက် သုံးပါ။");
    }

    setJob(job, { progress: 8, message: "ဗီဒီယိုထဲက အသံကို ခွဲထုတ်နေပါသည်..." });
    const audioPath = path.join(dir, "audio.mp3");
    await runFfmpeg(["-i", file.path, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", audioPath]);

    let timed = null;
    let displayText = "";

    /* 1) Groq Whisper (key ရှိရင်) — အချိန်အတိအကျ */
    if (groqKey) {
      try {
        timed = await whisperPath(audioPath, opts, job);
        displayText = timed.map((t) => t.text).join("\n");
        console.log(`[job ${tag}] WHISPER timed mode, segments: ${timed.length}`);
      } catch (err) {
        if (err.noSpeech) throw err;
        console.error("Whisper path failed:", err.message);
        timed = null;
      }
    }

    /* 2) VAD + Gemini — စကားပြောတဲ့ နေရာတွေကိုပဲ အချိန်အတိအကျ ရှာပြီး ဘာသာပြန် */
    let audioBase64 = null;
    if (!timed && geminiKeys.length) {
      audioBase64 = fs.readFileSync(audioPath).toString("base64");
      try {
        setJob(job, { progress: 14, message: "စကားပြောတဲ့ နေရာတွေကို ရှာနေပါသည်..." });
        const spans = mergeSpans(await detectSpans(audioPath, info.duration));
        const covered = spans.reduce((a, s) => a + (s.end - s.start), 0) / info.duration;
        console.log(`[job ${tag}] VAD spans: ${spans.length}, coverage ${(covered * 100).toFixed(0)}%`);
        if (spans.length >= 2 && spans.length <= 160 && covered < 0.92) {
          setJob(job, { progress: 20, message: "စကားကို နားထောင်ပြီး ဘာသာပြန်နေပါသည်..." });
          const texts = await vadTranslate(audioBase64, spans, opts);
          const defTag = opts.voice === "female" ? "G" : "B";
          timed = spans
            .map((s, i) => ({ tag: defTag, voiceKey: defTag === "G" ? "female" : "male", text: texts[i], start: s.start, end: s.end, vad: true }))
            .filter((t) => t.text);
          if (!timed.length) throw new NoSpeechError();
          displayText = timed.map((t) => t.text).join("\n");
          console.log(`[job ${tag}] VAD timed mode, segments: ${timed.length}`);
        }
      } catch (err) {
        if (err.noSpeech) throw err;
        console.error("VAD path failed, falling back:", err.message);
        timed = null;
      }
    }

    /* 3) နောက်ဆုံးအရန် — Gemini ရဲ့ အချိန်ခန့်မှန်းချက် + ညှိခြင်း */
    if (!timed) {
      if (!geminiKeys.length) throw new Error("GEMINI_API_KEY မရှိပါ။");
      if (!audioBase64) audioBase64 = fs.readFileSync(audioPath).toString("base64");
      const script = await geminiPath(audioBase64, opts, job, info.duration);
      displayText = String(script)
        .split(/\r?\n/)
        .map((l) => l.replace(/^\[(?:OM|OF|M|F|B|G|C)\]\s*\[?\s*\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?\s*\]?\s*[|:]?\s*/i, "").replace(/^\[(?:OM|OF|M|F|B|G|C)\]\s*/i, ""))
        .join("\n");
      let sp = { speechStart: 0, speechEnd: info.duration, onsets: [] };
      try { sp = await detectSpeech(audioPath, info.duration); } catch (e) { console.error("Speech detect failed:", e.message); }
      timed = parseTimedSegments(script, info.duration, opts.voice);
      if (timed.length) {
        console.log(`[job ${tag}] GEMINI timed mode, segments: ${timed.length}`);
        timed = calibrateTimed(timed, sp, info.duration);
      } else {
        const segments = parseSpeakerSegments(script, opts.voice);
        if (!segments.length) throw new Error("ဘာသာပြန်စာသားမှ အသံဖန်တီးရန် စာကြောင်း မတွေ့ပါ။");
        console.log(`[job ${tag}] AUTO-timed mode, segments: ${segments.length}`);
        timed = autoTime(segments, sp);
      }
    }

    // အသံတစ်မျိုးတည်း (ရွေးထားတဲ့ အသံ) — တစ်ဗီဒီယိုလုံး မမှောက်စေရန်
    if (SINGLE_VOICE) {
      const g = opts.voice === "female";
      timed = timed.map((t) => ({ ...t, tag: g ? "G" : "B", voiceKey: g ? "female" : "male" }));
    }
    lap("speech→translated");

    /* ---- TTS ---- */
    const parts = new Array(timed.length);
    const ttsState = {}; // job တစ်ခုလုံး engine တစ်ခုတည်း lock လုပ်ရန်
    let nextT = 0, doneT = 0;
    const worker = async () => {
      while (true) {
        const i = nextT++;
        if (i >= timed.length) return;
        parts[i] = await synthSegment(timed[i], dir, i, opts.targetLanguage, ttsState);
        doneT++;
        setJob(job, {
          progress: 35 + Math.round((doneT / timed.length) * 45),
          message: `အသံ ဖန်တီးနေပါသည်... (${doneT}/${timed.length})`
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(TTS_CONCURRENCY, timed.length) }, worker));
    lap("TTS");

    const ttsRate = parts[0].rate;
    const pcm = await buildTimeline(parts, timed, info.duration, ttsRate, dir);
    const pcmPath = path.join(dir, "tts.pcm");
    const ttsWav = path.join(dir, "tts.wav");
    fs.writeFileSync(pcmPath, pcm);
    await runFfmpeg(["-f", "s16le", "-ar", String(ttsRate), "-ac", "1", "-i", pcmPath, ttsWav]);

    /* ---- mux: မူရင်းဗီဒီယိုပုံ + အသံအသစ် (မူရင်းအသံ လုံးဝမပါ) ---- */
    setJob(job, { progress: 85, message: "အသံအသစ်ကို ဗီဒီယိုနဲ့ ပေါင်းနေပါသည်..." });
    const fadeOutStart = Math.max(0, info.duration - 0.15);
    const audioFilter = `[1:a]afade=t=in:st=0:d=0.05,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=0.15,apad[a]`;
    const outPath = path.join(dir, "output.mp4");
    const baseArgs = ["-i", file.path, "-i", ttsWav, "-filter_complex", audioFilter, "-map", "0:v:0", "-map", "[a]", "-map_metadata", "-1"];
    const tailArgs = ["-c:a", "aac", "-b:a", "128k", "-t", String(info.duration), "-movflags", "+faststart", outPath];
    try {
      await runFfmpeg([...baseArgs, "-c:v", "copy", ...tailArgs]);
    } catch (copyErr) {
      console.error("Video copy failed, re-encoding:", copyErr.message);
      setJob(job, { progress: 90, message: "ဗီဒီယိုကို ပြန်လည်ပြင်ဆင်နေပါသည်... (အချိန်ကြာနိုင်သည်)" });
      await runFfmpeg([...baseArgs, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p", ...tailArgs]);
    }

    lap("mux done");
    noteClient(job.clientId, "ok");
    setJob(job, { status: "done", progress: 100, message: "ပြီးစီးပါပြီ။", outPath, outDir: dir, translatedText: displayText });
  } catch (err) {
    console.error("Job failed:", err);
    refundQuota(job);
    noteClient(job.clientId, "fail");
    setJob(job, { status: "error", progress: 0, error: err.message || "Video ဘာသာပြန်မအောင်မြင်ပါ။" });
    safeRm(dir);
  } finally {
    safeRm(file.path);
  }
}

/* ---------------- admin: အသုံးပြုသူ စာရင်း (memory ထဲမှာပဲ သိမ်းသည်၊ server ပြန်စရင် ပျက်မည်) ---------------- */
const clients = new Map();
const clientIdOf = (req) => {
  const id = String(req.body?.clientId || "").trim();
  return /^[\w-]{8,64}$/.test(id) ? id : null;
};
function noteClient(id, event) {
  if (!id) return;
  let c = clients.get(id);
  if (!c) {
    if (clients.size >= 5000) return;
    c = { first: Date.now(), last: 0, jobs: 0, ok: 0, fail: 0 };
    clients.set(id, c);
  }
  c.last = Date.now();
  if (event === "start") c.jobs++;
  else if (event === "ok") c.ok++;
  else if (event === "fail") c.fail++;
}
const esc = (v) => String(v).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
function adminKeyOk(given) {
  if (!ADMIN_KEY) return false;
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const fmtTime = (t) => (t ? new Date(t).toLocaleString("en-GB", { timeZone: "Asia/Yangon", hour12: false }) : "-");

app.get("/admin", (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
  if (!ADMIN_KEY) return res.status(503).type("text").send("Render Environment ထဲမှာ ADMIN_KEY မထည့်ရသေးပါ။");
  if (!adminKeyOk(req.query.key)) return res.status(401).type("text").send("Key မှားနေပါသည်။");
  const now = Date.now();
  const list = [...clients.entries()].sort((a, b) => b[1].last - a[1].last);
  const active24 = list.filter(([, c]) => now - c.last < 24 * 3600 * 1000).length;
  const totalJobs = list.reduce((a, [, c]) => a + c.jobs, 0);
  const totalOk = list.reduce((a, [, c]) => a + c.ok, 0);
  const totalFail = list.reduce((a, [, c]) => a + c.fail, 0);
  const rows = list.slice(0, 200).map(([id, c]) =>
    `<tr><td>${esc(id.slice(0, 8))}…</td><td>${c.jobs}</td><td>${c.ok}</td><td>${c.fail}</td><td>${esc(fmtTime(c.last))}</td><td>${esc(fmtTime(c.first))}</td></tr>`
  ).join("");
  res.type("html").send(`<!DOCTYPE html><html lang="my"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SOE Admin</title>
<style>body{margin:0;padding:16px;background:#0b1020;color:#f1f5ff;font-family:system-ui,sans-serif}h1{font-size:1.1rem;margin:0 0 12px}
.g{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:14px}.g div{background:#141b31;border:1px solid #2a3558;border-radius:12px;padding:10px;text-align:center}
.g b{display:block;font-size:1.3rem;color:#22d3ee}.g span{font-size:.7rem;color:#8d9bc2}.w{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:.78rem;white-space:nowrap}
th,td{padding:8px 6px;border-bottom:1px solid #2a3558;text-align:left}th{color:#8d9bc2}</style></head><body>
<h1>SOE AI TRANSLATOR · Admin</h1>
<div class="g"><div><b>${list.length}</b><span>စက်စုစုပေါင်း</span></div><div><b>${active24}</b><span>၂၄ နာရီအတွင်း</span></div><div><b>${totalJobs}</b><span>အလုပ်စုစုပေါင်း</span></div>
<div><b>${totalOk}</b><span>အောင်မြင်</span></div><div><b>${totalFail}</b><span>မအောင်မြင်</span></div><div><b>${queue.length}/${running}</b><span>တန်းစီ/လုပ်နေ</span></div></div>
<div class="w"><table><tr><th>ID</th><th>အလုပ်</th><th>OK</th><th>Fail</th><th>နောက်ဆုံး</th><th>ပထမဆုံး</th></tr>${rows || '<tr><td colspan="6">မရှိသေးပါ</td></tr>'}</table></div>
<p style="color:#8d9bc2;font-size:.72rem">Server ပြန်စရင် စာရင်း ပျက်သွားပါမည်။</p></body></html>`);
});

app.post("/api/translate", rateLimit, upload.single("video"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Video ဖိုင် မပါပါ။" });
  if (!geminiKeys.length && !groqKey) {
    safeRm(req.file.path);
    return res.status(500).json({ error: "Render Environment ထဲတွင် GROQ_API_KEY သို့မဟုတ် GEMINI_API_KEY မရှိသေးပါ။" });
  }

  let devId = null;
  let quota = null;
  if (QUOTA_ENABLED) {
    devId = deviceId(req);
    if (!devId) {
      safeRm(req.file.path);
      return res.status(400).json({ error: "x-device-id မပါပါ။" });
    }
    quota = getUsage(devId);
    if (remainingOf(quota) <= 0) {
      safeRm(req.file.path);
      return res.status(402).json({ error: "ယနေ့ အကြိမ်ရေ ကုန်သွားပါပြီ။ ကြော်ငြာကြည့်ပြီး ထပ်ရယူပါ။", needAd: true, remaining: 0 });
    }
    quota.used++;
  }

  const jobId = crypto.randomUUID();
  const cid = clientIdOf(req);
  noteClient(cid, "start");
  const job = {
    id: jobId, clientId: cid, deviceId: devId, quotaDay: quota ? quota.day : null,
    status: "queued", progress: 1, message: "အလုပ်စတင်ရန် စီစဉ်နေပါသည်...",
    createdAt: Date.now(), updatedAt: Date.now()
  };
  jobs.set(jobId, job);

  const voiceInput = String(req.body?.voice || "male").toLowerCase();
  const opts = {
    sourceLanguage: req.body?.sourceLanguage || "auto",
    targetLanguage: TARGETS[req.body?.targetLanguage] ? req.body.targetLanguage : "my",
    voice: ["female", "f", "g", "girl", "woman"].includes(voiceInput) ? "female" : "male"
  };
  enqueue(job, req.file, opts);
  return res.json({ jobId });
});

app.get("/api/job/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "အလုပ်ကို မတွေ့ပါ။ (Server ပြန်စသွားနိုင်သည်၊ ပြန်စမ်းပါ)" });
  res.json({
    status: job.status, progress: job.progress, message: job.message, error: job.error,
    translatedText: job.status === "done" ? job.translatedText : undefined
  });
});

app.get("/api/download/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "done" || !job.outPath || !fs.existsSync(job.outPath)) {
    return res.status(404).json({ error: "ဖိုင်ကို မတွေ့ပါ။" });
  }
  if (req.query.inline) return res.type("video/mp4").sendFile(job.outPath);
  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Content-Disposition", 'attachment; filename="soe-translated.mp4"');
  return res.download(job.outPath, "soe-translated.mp4");
});

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.updatedAt > 30 * 60 * 1000 && job.status !== "processing") {
      safeRm(job.outDir);
      jobs.delete(id);
    }
  }
  for (const [ip, list] of hits) {
    if (!list.some((t) => now - t < 3600 * 1000)) hits.delete(ip);
  }
}, 5 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
