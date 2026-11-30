require("dotenv").config();
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const { APP, examGradeLabel } = require("./js/data.js");
const { pickQuestions } = require("./question-bank.js");
const {
  parseQuestionsFromText,
  parseAnswerKeyFromText,
  parseExplainKeyFromText,
  applyAnswersToQuestions,
  applyExplainsToQuestions,
  htmlToParseText,
  pickRicherParse,
} = require("./parse-pdf.js");
const { isShortQuestion, gradeQuestion, normalizeMcqAnswer, isMultiMcq } = require("./js/question.js");
const { sanitizeNoticeHtml, noticePlainText } = require("./js/notice-format.js");
const dbx = require("./db.js");

const PORT = process.env.PORT || 8765;
const DATA_DIR = process.env.VERCEL ? path.join("/tmp", "oncodelab") : path.join(__dirname, "data");
const STORE_PATH = path.join(DATA_DIR, "store.json");
const MEDIA_ROOT = process.env.VERCEL ? path.join(DATA_DIR, "media") : path.join(__dirname, "data", "media");
const sessions = new Map();
const examSessions = new Map();

async function writeLiveExam(token, live) {
  examSessions.set(token, live);
  await dbx.saveLiveExam(token, live);
}

async function readLiveExam(token) {
  if (examSessions.has(token)) return examSessions.get(token);
  const live = await dbx.findLiveExam(token);
  if (live) examSessions.set(token, live);
  return live;
}

async function clearLiveExam(token) {
  examSessions.delete(token);
  await dbx.deleteLiveExam(token);
}

function backupAttemptJson(attempt) {
  try {
    const db = loadDb();
    db.attempts = db.attempts || [];
    db.attempts = [attempt, ...db.attempts.filter((item) => item.id !== attempt.id)].slice(0, 300);
    saveDb(db);
  } catch (err) {
    console.error("응시 기록 로컬 백업 실패:", err.message);
  }
}

function mergeAttempts(mongoList, jsonList) {
  const byId = new Map();
  [...(jsonList || []), ...(mongoList || [])].forEach((item) => {
    if (item && item.id) byId.set(item.id, item);
  });
  return [...byId.values()].sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
}

function hash(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function defaultDb() {
  return {
    settings: {
      entryCode: "ONCODE2026",
      adminId: "oncodlab",
      adminPassword: hash("oncodelab"),
    },
    users: [],
    exams: [],
    attempts: [],
    notices: [],
  };
}

function loadDb() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
  } catch (err) {
    const db = defaultDb();
    saveDb(db);
    return db;
  }
}

function saveDb(db) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(db, null, 2));
}

function sessionSecret() {
  return process.env.SESSION_SECRET || process.env.MONGO_URI || "oncodelab-exam-session";
}

function signSession(session) {
  const payload = Buffer.from(JSON.stringify(session), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function readSession(token) {
  const cached = sessions.get(token);
  if (cached) return cached;
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac("sha256", sessionSecret()).update(payload).digest("base64url");
  const left = Buffer.from(String(sig));
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch (err) {
    return null;
  }
}

function issueSession(session) {
  const token = signSession(session);
  sessions.set(token, session);
  return token;
}

function defaultSettings() {
  return {
    entryCode: "ONCODE2026",
    adminId: "oncodlab",
    adminPassword: hash("oncodelab"),
  };
}

async function getSettings() {
  if (dbx.mongoReady()) {
    const settings = await dbx.ensureSettings(loadDb().settings || defaultSettings());
    if (settings) return settings;
  }
  return loadDb().settings || defaultSettings();
}

async function writeSettings(patch) {
  const current = await getSettings();
  const next = {
    entryCode: current.entryCode,
    adminId: current.adminId,
    adminPassword: current.adminPassword,
    ...patch,
  };
  if (dbx.mongoReady()) {
    const saved = await dbx.saveSettings(next);
    const db = loadDb();
    db.settings = {
      entryCode: saved.entryCode,
      adminId: saved.adminId,
      adminPassword: saved.adminPassword,
    };
    saveDb(db);
    return saved;
  }
  const db = loadDb();
  db.settings = next;
  saveDb(db);
  return next;
}

async function listAllExams() {
  await dbx.ensureMongo();
  if (dbx.mongoReady()) return dbx.listExams();
  return dbx.sortExamList(loadDb().exams || []);
}

async function nextExamSort() {
  const exams = await listAllExams();
  const nums = exams.map((item) => Number(item.sort)).filter((n) => Number.isFinite(n));
  return nums.length ? Math.max(...nums) + 1 : exams.length;
}

async function writeExamOrder(ids) {
  const list = (Array.isArray(ids) ? ids : []).map((id) => String(id || "").trim()).filter(Boolean);
  if (!list.length) throw new Error("바꿀 시험이 없습니다.");
  await dbx.ensureMongo();
  if (dbx.mongoReady()) await dbx.reorderExams(list);
  else if (process.env.VERCEL) throw new Error("회원 DB에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.");
  const db = loadDb();
  const byId = new Map((db.exams || []).map((exam) => [exam.id, exam]));
  list.forEach((id, index) => {
    if (byId.has(id)) byId.get(id).sort = index;
  });
  db.exams = dbx.sortExamList(db.exams || []);
  saveDb(db);
  return listAllExams();
}

function examShell(id, fallback = {}) {
  return {
    id,
    title: String(fallback.title || "시험").trim() || "시험",
    desc: String(fallback.desc || "").trim(),
    category: examGradeLabel(fallback.category),
    minutes: Number(fallback.minutes) || 40,
    tag: String(fallback.tag || "시험").trim() || "시험",
    questionCount: 0,
    seed: Date.now() % 100000,
    password: "",
    questions: [],
    sort: Number.isFinite(Number(fallback.sort)) ? Number(fallback.sort) : 0,
  };
}

async function loadExamForWrite(id, fallback = {}) {
  const exam = await findExam(id);
  if (exam) return exam;
  if (!safeExamId(id) || !/^exam-[a-z0-9-]+$/i.test(id)) return null;
  if (!String(fallback.title || "").trim()) return null;
  return examShell(id, fallback);
}

function noticeDateNow() {
  const d = new Date();
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}

function publicNotice(item) {
  return {
    id: item.id,
    pinned: Boolean(item.pinned),
    title: item.title || "",
    date: item.date || "",
    body: sanitizeNoticeHtml(item.body || ""),
  };
}

async function listAllNotices() {
  await dbx.ensureMongo();
  if (dbx.mongoReady()) {
    return (await dbx.listNotices()).map(publicNotice);
  }
  const db = loadDb();
  return dbx.sortNotices(db.notices || []).map(publicNotice);
}

async function writeNotice(notice) {
  notice.body = sanitizeNoticeHtml(notice.body || "");
  if (dbx.mongoReady()) {
    const saved = await dbx.upsertNotice(notice);
    const db = loadDb();
    db.notices = db.notices || [];
    const index = db.notices.findIndex((item) => item.id === notice.id);
    if (index >= 0) db.notices[index] = notice;
    else db.notices.unshift(notice);
    saveDb(db);
    return publicNotice(saved);
  }
  const db = loadDb();
  db.notices = db.notices || [];
  const index = db.notices.findIndex((item) => item.id === notice.id);
  if (index >= 0) db.notices[index] = notice;
  else db.notices.unshift(notice);
  saveDb(db);
  return publicNotice(notice);
}

async function removeNotice(id) {
  if (dbx.mongoReady()) await dbx.deleteNotice(id);
  const db = loadDb();
  db.notices = (db.notices || []).filter((item) => item.id !== id);
  saveDb(db);
}

async function findExam(id) {
  const want = decodeURIComponent(String(id || "")).trim().split("/")[0];
  if (!want) return null;
  await dbx.ensureMongo();
  if (dbx.mongoReady()) return dbx.findExam(want);
  return (loadDb().exams || []).find((item) => item.id === want) || null;
}

async function writeExam(exam) {
  if (exam && exam.id && Array.isArray(exam.questions)) {
    await persistParsedQuestions(exam.id, exam.questions);
    exam.questionCount = exam.questions.length;
  }
  await dbx.ensureMongo();
  if (dbx.mongoReady()) {
    const saved = await dbx.upsertExam(exam);
    const db = loadDb();
    const index = db.exams.findIndex((item) => item.id === exam.id);
    if (index >= 0) db.exams[index] = exam;
    else db.exams.push(exam);
    saveDb(db);
    return saved;
  }
  if (process.env.VERCEL) {
    throw new Error("회원 DB에 연결하지 못했습니다. 잠시 후 다시 등록해 주세요.");
  }
  const db = loadDb();
  const index = db.exams.findIndex((item) => item.id === exam.id);
  if (index >= 0) db.exams[index] = exam;
  else db.exams.push(exam);
  saveDb(db);
  return exam;
}

async function removeExam(id) {
  await dbx.ensureMongo();
  let exam = null;
  if (dbx.mongoReady()) exam = await dbx.deleteExam(id);
  const db = loadDb();
  db.exams = (db.exams || []).filter((item) => {
    if (item.id !== id) return true;
    if (!exam) exam = item;
    return false;
  });
  saveDb(db);
  return exam;
}

function decodeUploadBuffer(dataUrl) {
  const raw = String(dataUrl || "");
  const base64 = raw.includes("base64,") ? raw.replace(/^data:[^;]+;base64,/, "") : "";
  if (base64) return Buffer.from(base64, "base64");
  if (raw.startsWith("data:text")) {
    const encoded = raw.replace(/^data:[^;]+;charset=[^;]+,/, "").replace(/^data:[^;]+,/, "");
    return Buffer.from(decodeURIComponent(encoded), "utf8");
  }
  return Buffer.from(raw, "utf8");
}

function asUploadBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (input && input.type === "Buffer" && Array.isArray(input.data)) return Buffer.from(input.data);
  if (typeof input === "string") return decodeUploadBuffer(input);
  return Buffer.alloc(0);
}

function readZipFile(buffer, name) {
  try {
    const zlib = require("zlib");
    const src = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    let eocd = -1;
    const min = Math.max(0, src.length - 22 - 65535);
    for (let i = src.length - 22; i >= min; i -= 1) {
      if (src.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return "";
    const count = src.readUInt16LE(eocd + 10);
    let cd = src.readUInt32LE(eocd + 16);
    const want = String(name || "").replace(/\\/g, "/");
    for (let n = 0; n < count && cd + 46 <= src.length; n += 1) {
      if (src.readUInt32LE(cd) !== 0x02014b50) break;
      const method = src.readUInt16LE(cd + 10);
      const compSize = src.readUInt32LE(cd + 20);
      const nameLen = src.readUInt16LE(cd + 28);
      const extraLen = src.readUInt16LE(cd + 30);
      const commentLen = src.readUInt16LE(cd + 32);
      const localOff = src.readUInt32LE(cd + 42);
      const fname = src.slice(cd + 46, cd + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
      if (fname === want) {
        const localNameLen = src.readUInt16LE(localOff + 26);
        const localExtra = src.readUInt16LE(localOff + 28);
        const dataStart = localOff + 30 + localNameLen + localExtra;
        const data = src.slice(dataStart, dataStart + compSize);
        const raw = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : null;
        return raw ? raw.toString("utf8") : "";
      }
      cd += 46 + nameLen + extraLen + commentLen;
    }
  } catch (err) {
    return "";
  }
  return "";
}

function docxXmlToText(xml) {
  return String(xml || "")
    .replace(/<w:tab\b[^>]*\/?>/g, "\t")
    .replace(/<w:br\b[^>]*\/?>/g, "\n")
    .replace(/<w:cr\b[^>]*\/?>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:drawing[\s\S]*?<\/w:drawing>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const code = parseInt(h, 16);
      return code ? String.fromCodePoint(code) : " ";
    });
}

function safeExamId(id) {
  const value = String(id || "");
  return /^[a-zA-Z0-9._-]+$/.test(value) ? value : "";
}

function isSafeImageSrc(src) {
  const value = String(src || "").trim();
  return value.startsWith("data:image/") || value.startsWith("/media/") || value.startsWith("/api/media/") || /^https?:\/\//i.test(value);
}

function sanitizeImages(list) {
  if (!Array.isArray(list)) return [];
  return list.map((src) => String(src || "").trim()).filter(isSafeImageSrc);
}

function extFromMime(mime) {
  const map = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "image/bmp": ".bmp",
  };
  return map[String(mime || "").toLowerCase()] || ".png";
}

function mimeFromName(name) {
  const ext = path.extname(String(name || "")).toLowerCase();
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".bmp") return "image/bmp";
  return "image/png";
}

function parseDataUri(dataUri) {
  const raw = String(dataUri || "").trim();
  const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+)([^,]*),(.*)$/s);
  if (!match) return null;
  const mime = match[1];
  const meta = match[2] || "";
  const payload = match[3] || "";
  let buf;
  try {
    buf = /base64/i.test(meta)
      ? Buffer.from(payload.replace(/\s/g, ""), "base64")
      : Buffer.from(decodeURIComponent(payload.replace(/\s/g, "")), "utf8");
  } catch (err) {
    return null;
  }
  if (!buf.length) return null;
  return { mime, buf };
}

function mediaToBuffer(data) {
  if (!data) return null;
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === "string") {
    try {
      return Buffer.from(data.replace(/\s/g, ""), "base64");
    } catch (err) {
      return null;
    }
  }
  if (typeof data.value === "function") {
    try {
      const value = data.value();
      if (Buffer.isBuffer(value)) return value;
      if (value) return Buffer.from(value);
    } catch (err) {
      /* Binary.value 미지원 */
    }
  }
  if (data.buffer) {
    try {
      return Buffer.from(data.buffer);
    } catch (err) {
      /* ignore */
    }
  }
  if (data.type === "Buffer" && Array.isArray(data.data)) return Buffer.from(data.data);
  try {
    return Buffer.from(data);
  } catch (err) {
    return null;
  }
}

async function saveDataUriImage(examId, dataUri) {
  const id = safeExamId(examId);
  const parsed = parseDataUri(dataUri);
  if (!id || !parsed) return "";
  const name = `${crypto.createHash("sha1").update(parsed.buf).digest("hex").slice(0, 20)}${extFromMime(parsed.mime)}`;
  try {
    const dir = path.join(MEDIA_ROOT, id);
    fs.mkdirSync(dir, { recursive: true });
    const filepath = path.join(dir, name);
    if (!fs.existsSync(filepath)) fs.writeFileSync(filepath, parsed.buf);
  } catch (err) {
    console.error("이미지 파일 저장 실패:", err.message);
  }
  try {
    await dbx.saveMedia({ examId: id, name, mime: parsed.mime, data: parsed.buf });
  } catch (err) {
    console.error("이미지 DB 저장 실패:", err.message);
  }
  return `/media/${id}/${name}`;
}

async function persistImageSrc(examId, src) {
  const value = String(src || "").trim();
  if (value.startsWith("data:image/")) {
    const url = await saveDataUriImage(examId, value);
    return url || value;
  }
  return isSafeImageSrc(value) ? value : "";
}

async function persistInlineImagesInText(examId, text) {
  const src = String(text || "");
  const re = /<<IMG\s+([\s\S]*?)>>/g;
  let last = 0;
  let match;
  const parts = [];
  while ((match = re.exec(src))) {
    parts.push(src.slice(last, match.index));
    const url = await persistImageSrc(examId, match[1]);
    parts.push(url ? `<<IMG ${url}>>` : "");
    last = match.index + match[0].length;
  }
  parts.push(src.slice(last));
  return parts.join("");
}

async function persistQuestionMedia(examId, question) {
  const images = [];
  for (const src of sanitizeImages(question && question.images)) {
    const url = await persistImageSrc(examId, src);
    if (url) images.push(url);
  }
  const choiceImages = [];
  if (Array.isArray(question && question.choiceImages)) {
    for (const list of question.choiceImages) {
      const row = [];
      for (const src of sanitizeImages(list)) {
        const url = await persistImageSrc(examId, src);
        if (url) row.push(url);
      }
      choiceImages.push(row);
    }
  }
  return { images, choiceImages };
}

async function persistParsedQuestions(examId, questions) {
  if (!examId || !Array.isArray(questions) || !questions.length) return questions;
  let cursor = 0;
  const worker = async () => {
    while (cursor < questions.length) {
      const idx = cursor;
      cursor += 1;
      const media = await persistQuestionMedia(examId, questions[idx]);
      questions[idx].images = media.images;
      questions[idx].choiceImages = media.choiceImages;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, questions.length) }, () => worker()));
  return questions;
}

async function removeExamMedia(examId) {
  const id = safeExamId(examId);
  if (!id) return;
  fs.rmSync(path.join(MEDIA_ROOT, id), { recursive: true, force: true });
  await dbx.deleteMediaByExam(id);
}

async function syncDiskMediaToMongo() {
  if (!dbx.mongoReady() || !fs.existsSync(MEDIA_ROOT)) return 0;
  let count = 0;
  for (const examId of fs.readdirSync(MEDIA_ROOT)) {
    const id = safeExamId(examId);
    const dir = path.join(MEDIA_ROOT, examId);
    if (!id || !fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (!fs.statSync(file).isFile()) continue;
      const safeName = String(name || "").replace(/[^a-zA-Z0-9._-]/g, "");
      if (!safeName) continue;
      try {
        await dbx.saveMedia({
          examId: id,
          name: safeName,
          mime: mimeFromName(safeName),
          data: fs.readFileSync(file),
        });
        count += 1;
      } catch (err) {
        console.error(`이미지 올리기 실패 ${id}/${safeName}:`, err.message);
      }
    }
  }
  if (count) console.log(`문항 이미지 ${count}개를 MongoDB에 올렸습니다.`);
  return count;
}

function previewImportedText(text) {
  return String(text || "")
    .replace(/<<IMG\s+[\s\S]*?>>/g, "[이미지]")
    .slice(0, 500);
}

function clientQuestion(item, index, exam) {
  return {
    no: item.no || index + 1,
    q: item.q,
    type: isShortQuestion(item) ? "short" : "mcq",
    choices: isShortQuestion(item) ? [] : item.choices,
    section: item.section || (exam && exam.category) || APP.category,
    images: sanitizeImages(item.images),
    choiceImages: Array.isArray(item.choiceImages) ? item.choiceImages.map(sanitizeImages) : [],
    choiceLabels: Array.isArray(item.choiceLabels) ? item.choiceLabels.map((label) => String(label || "")).filter(Boolean) : [],
    multi: Boolean(item.multi) || isMultiMcq(item),
  };
}

async function extractTextFromUpload(dataUrl, filename, options = {}) {
  const name = String(filename || "").toLowerCase();
  const buffer = asUploadBuffer(dataUrl);
  if (!buffer.length) throw new Error("파일이 비어 있습니다.");
  if (name.endsWith(".txt") || name.endsWith(".csv") || name.endsWith(".tsv")) {
    return buffer.toString("utf8").replace(/^\uFEFF/, "");
  }
  if (name.endsWith(".docx") || String(dataUrl).includes("wordprocessingml")) {
    const parts = await mammothDocxParts(buffer, options.persistImagesForExam || "");
    const htmlText = htmlToParseText(parts.html, { tablesAsText: options.tablesAsText !== false });
    const xmlText = docxXmlToText(readZipFile(buffer, "word/document.xml"));
    const text = [htmlText, parts.raw, xmlText].filter(Boolean).sort((a, b) => b.length - a.length)[0] || "";
    if (options.persistImagesForExam) {
      return persistInlineImagesInText(options.persistImagesForExam, text);
    }
    return text;
  }
  if (name.endsWith(".pdf") || String(dataUrl).includes("application/pdf")) {
    let pdfParse;
    try {
      pdfParse = require("pdf-parse");
    } catch (err) {
      throw new Error("PDF 분석 모듈이 설치되어 있지 않습니다.");
    }
    const parsed = await pdfParse(buffer);
    return parsed.text || "";
  }
  if (name.endsWith(".doc")) {
    throw new Error("옛 .doc 파일은 지원하지 않습니다. Word에서 .docx로 저장해 주세요.");
  }
  throw new Error("PDF, Word(.docx), 텍스트(.txt) 파일만 사용할 수 있습니다.");
}

async function mammothDocxParts(buffer, persistExamId) {
  let mammoth;
  try {
    mammoth = require("mammoth");
  } catch (err) {
    throw new Error("Word 분석 모듈이 설치되어 있지 않습니다.");
  }
  const convertImage = mammoth.images.imgElement(async (image) => {
    let bytes = Buffer.alloc(0);
    try {
      bytes = Buffer.from(await image.read("base64"), "base64");
    } catch (err) {
      try {
        const raw = await image.read();
        bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
      } catch (readErr) {
        return { src: "" };
      }
    }
    if (!bytes.length || bytes.length < 32) return { src: "" };
    const mime = image.contentType || "image/png";
    const dataUri = `data:${mime};base64,${bytes.toString("base64")}`;
    if (persistExamId) {
      const url = await saveDataUriImage(persistExamId, dataUri);
      return { src: url || dataUri };
    }
    return { src: dataUri };
  });
  const html = await mammoth.convertToHtml({ buffer }, { convertImage, ignoreEmptyParagraphs: false });
  const raw = await mammoth.extractRawText({ buffer });
  return { html: html.value || "", raw: raw.value || "" };
}

async function parseDocxUpload(input, filename, options = {}) {
  const persistId = options.persistImagesForExam || "";
  if (options.html || options.rawText) {
    let htmlText = options.html ? htmlToParseText(options.html) : "";
    if (persistId && htmlText) htmlText = await persistInlineImagesInText(persistId, htmlText);
    return pickRicherParse([
      htmlText ? parseQuestionsFromText(htmlText) : null,
      options.rawText ? parseQuestionsFromText(options.rawText) : null,
    ]);
  }
  const buffer = asUploadBuffer(input);
  if (!buffer.length) throw new Error("파일이 비어 있습니다.");
  const parts = await mammothDocxParts(buffer, persistId);
  let htmlText = htmlToParseText(parts.html);
  if (persistId) htmlText = await persistInlineImagesInText(persistId, htmlText);
  const xmlText = docxXmlToText(readZipFile(buffer, "word/document.xml"));
  return pickRicherParse([
    parseQuestionsFromText(htmlText),
    parseQuestionsFromText(parts.raw),
    xmlText ? parseQuestionsFromText(xmlText) : null,
  ]);
}

function normalizeExamUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const url = new URL(text);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid exam URL");
  return url.href;
}

function publicExam(exam) {
  const customCount = Array.isArray(exam.questions) ? exam.questions.length : 0;
  return {
    id: exam.id,
    title: exam.title,
    desc: exam.desc,
    externalUrl: exam.externalUrl || "",
    category: examGradeLabel(exam.category),
    minutes: exam.minutes,
    tag: exam.tag || "시험",
    questionCount: customCount || exam.questionCount || 0,
    hasPassword: Boolean(exam.password),
    demoBest: exam.demoBest,
    sort: Number.isFinite(Number(exam.sort)) ? Number(exam.sort) : 0,
  };
}

function auth(req, res, next) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const session = readSession(token);
  if (!session) {
    return res.status(401).json({ error: "로그인이 필요합니다." });
  }
  req.token = token;
  req.session = session;
  next();
}

function adminOnly(req, res, next) {
  if (req.session.role !== "admin") {
    return res.status(403).json({ error: "관리자만 사용할 수 있습니다." });
  }
  next();
}

const app = express();
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
});
app.param("id", (req, res, next, value) => {
  try {
    req.params.id = decodeURIComponent(String(value || "")).trim().split("/")[0];
  } catch (err) {
    req.params.id = String(value || "").trim();
  }
  next();
});
const boot = dbx
  .connectMongo()
  .then(async (ok) => {
    if (ok && !process.env.VERCEL) await syncDiskMediaToMongo();
    return ok;
  })
  .catch((err) => {
    console.error("MongoDB 연결 실패:", err.message);
  });
app.use((req, res, next) => {
  if (req.path === "/" || req.path.endsWith(".html")) {
    res.setHeader("Cache-Control", "no-cache");
  }
  next();
});
app.use("/data", (req, res) => res.sendStatus(404));
async function sendExamMedia(req, res) {
  await Promise.resolve(boot).catch(() => {});
  await dbx.ensureMongo();
  let examId = safeExamId(req.params.examId);
  let name = String(req.params.name || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!examId || !name) {
    const parts = String(req.path || req.url || "").split("/").filter(Boolean);
    const idx = parts.lastIndexOf("media");
    if (idx >= 0 && parts[idx + 1] && parts[idx + 2]) {
      examId = examId || safeExamId(decodeURIComponent(parts[idx + 1]));
      name = name || String(decodeURIComponent(parts[idx + 2])).replace(/[^a-zA-Z0-9._-]/g, "");
    }
  }
  if (!examId || !name) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).type("text/plain").send("Not Found");
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const file = await dbx.findMedia(examId, name);
      const buf = mediaToBuffer(file && file.data);
      if (buf && buf.length) {
        res.setHeader("Content-Type", file.mime || mimeFromName(name));
        res.setHeader("Cache-Control", "public, max-age=86400");
        res.setHeader("X-Content-Type-Options", "nosniff");
        return res.end(buf);
      }
    } catch (err) {
      console.error("이미지 DB 조회 실패:", err.message);
    }
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      await dbx.ensureMongo();
    }
  }
  const disk = path.join(MEDIA_ROOT, examId, name);
  if (fs.existsSync(disk)) {
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(path.resolve(disk));
  }
  res.setHeader("Cache-Control", "no-store");
  return res.status(404).type("text/plain").send("Not Found");
}
app.get("/media/:examId/:name", sendExamMedia);
app.get("/api/media/:examId/:name", sendExamMedia);
app.use("/media", express.static(MEDIA_ROOT, { maxAge: "1h", dotfiles: "deny", index: false }));
const publicStatic = { maxAge: "7d", index: false, dotfiles: "deny" };
app.use("/css", express.static(path.join(__dirname, "css"), publicStatic));
app.use("/js", express.static(path.join(__dirname, "js"), publicStatic));
app.use("/img", express.static(path.join(__dirname, "img"), publicStatic));
app.get("/", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(__dirname, "index.html"));
});
app.use("/api", (req, res, next) => {
  if (dbx.mongoReady()) return next();
  Promise.resolve(boot)
    .catch(() => {})
    .finally(() => next());
});
app.use("/api", (req, res, next) => {
  const type = String(req.headers["content-type"] || "");
  const isJson = type.includes("application/json");
  if (req.method === "POST" && /\/import-(docx|pdf)$/.test(req.path) && !isJson) {
    return express.raw({ type: () => true, limit: "50mb" })(req, res, next);
  }
  if (req.method === "POST" && /\/exams\/[^/]+\/media$/.test(req.path) && !isJson) {
    return express.raw({ type: () => true, limit: "12mb" })(req, res, next);
  }
  next();
});
app.use("/api", express.json({ limit: "50mb" }));

function clientUser(user, role = "user") {
  return {
    id: user.id,
    name: user.name,
    examNo: dbx.formatExamNo(user.examNo),
    role,
  };
}

app.post("/api/login", async (req, res) => {
  const name = String(req.body.name || "").trim().normalize("NFC");
  const password = String(req.body.password || "");
  const entryCode = String(req.body.entryCode || "").trim();
  if (!name || !password || !entryCode) {
    return res.status(400).json({ error: "이름, 비밀번호, 입장코드를 모두 입력해 주세요." });
  }
  await dbx.ensureMongo();
  const settings = await getSettings();
  if (isAdminId(name, settings)) {
    return res.status(400).json({ error: "관리자는 로그인 화면의 [관리자] 탭으로 입장해 주세요." });
  }
  if (entryCode !== settings.entryCode) {
    return res.status(403).json({ error: "입장코드가 올바르지 않습니다." });
  }
  try {
    let user;
    if (dbx.mongoReady()) {
      user = await dbx.findUserByName(name);
      if (!user) {
        user = {
          id: uid("u"),
          name,
          password: hash(password),
          examNo: await dbx.nextExamNo(),
          createdAt: new Date().toISOString(),
          lastLoginAt: new Date().toISOString(),
          disabled: false,
        };
        try {
          await dbx.createUser(user);
        } catch (err) {
          if (err && err.code === 11000) {
            user = await dbx.findUserByName(name);
            if (!user) throw err;
          } else {
            throw err;
          }
        }
      }
      if (user.disabled) {
        return res.status(403).json({ error: "정지된 회원입니다. 관리자에게 문의해 주세요." });
      }
      if (user.password !== hash(password)) {
        return res.status(401).json({ error: "비밀번호가 올바르지 않습니다." });
      }
      await dbx.ensureExamNo(user);
      await dbx.touchLogin(user.id);
    } else {
      const db = loadDb();
      user = db.users.find((item) => String(item.name || "").trim().toLowerCase() === name.toLowerCase());
      if (user) {
        if (user.disabled) {
          return res.status(403).json({ error: "정지된 회원입니다. 관리자에게 문의해 주세요." });
        }
        if (user.password !== hash(password)) {
          return res.status(401).json({ error: "비밀번호가 올바르지 않습니다." });
        }
        if (!dbx.formatExamNo(user.examNo)) {
          user.examNo = dbx.nextExamNoFromList(db.users);
        }
        user.lastLoginAt = new Date().toISOString();
        saveDb(db);
      } else {
        user = {
          id: uid("u"),
          name,
          password: hash(password),
          examNo: dbx.nextExamNoFromList(db.users),
          createdAt: new Date().toISOString(),
          lastLoginAt: new Date().toISOString(),
          disabled: false,
        };
        db.users.push(user);
        saveDb(db);
      }
    }
    const token = issueSession({ role: "user", userId: user.id, name: user.name, examNo: user.examNo });
    res.json({ token, user: clientUser(user) });
  } catch (err) {
    res.status(500).json({ error: err.message || "회원 정보를 저장하지 못했습니다." });
  }
});

function isAdminId(id, settings) {
  const value = String(id || "").trim().toLowerCase();
  const saved = String(settings.adminId || "").trim().toLowerCase();
  return Boolean(value) && (value === saved || value === "oncodlab" || value === "oncodelab");
}

function isAdminPassword(password, settings) {
  const value = String(password || "").trim();
  if (!value) return false;
  if (hash(value) === settings.adminPassword) return true;
  const defaultHash = hash("oncodelab");
  if (settings.adminPassword === defaultHash && hash(value) === hash("oncodlab")) return true;
  return false;
}

function publicSettings(settings) {
  return {
    entryCode: settings.entryCode,
    adminId: settings.adminId,
  };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, mongo: dbx.mongoReady() });
});

app.post("/api/admin/login", async (req, res) => {
  const id = String(req.body.id || "").trim();
  const password = String(req.body.password || "").trim();
  const settings = await getSettings();
  if (!isAdminId(id, settings) || !isAdminPassword(password, settings)) {
    return res.status(401).json({ error: "관리자 아이디 또는 비밀번호가 올바르지 않습니다." });
  }
  const token = issueSession({ role: "admin", userId: "admin", name: "관리자" });
  res.json({ token, user: { id: "admin", name: "관리자", role: "admin" } });
});

app.get("/api/exams", auth, async (req, res) => {
  const exams = await listAllExams();
  try {
    const progress = await dbx.listExternalProgress(req.session.userId);
    const byExam = new Map(progress.map(item => [item.examId, item]));
    res.json(exams.map(exam => ({ ...publicExam(exam),
      externalProgress: exam.externalUrl ? byExam.get(exam.id) || null : null,
    })));
  } catch (err) {
    res.status(503).json({ error: err.message || "학습 상태를 불러오지 못했습니다." });
  }
});

app.post("/api/exams/:id/progress", auth, async (req, res) => {
  try {
    const exam = await findExam(req.params.id);
    if (!exam || !exam.externalUrl) return res.status(404).json({ error: "외부 시험을 찾을 수 없습니다." });
    if (req.body.completed !== undefined && typeof req.body.completed !== "boolean") {
      return res.status(400).json({ error: "올바르지 않은 학습 상태입니다." });
    }
    const item = await dbx.saveExternalProgress(req.session.userId, exam.id, req.body.completed);
    res.json({ viewedAt: item.viewedAt, completed: item.completed, completedAt: item.completedAt });
  } catch (err) {
    res.status(503).json({ error: err.message || "학습 상태를 저장하지 못했습니다." });
  }
});

app.get("/api/notices", auth, async (req, res) => {
  try {
    res.json(await listAllNotices());
  } catch (err) {
    res.status(500).json({ error: err.message || "공지를 불러오지 못했습니다." });
  }
});

app.get("/api/admin/notices", auth, adminOnly, async (req, res) => {
  try {
    res.json(await listAllNotices());
  } catch (err) {
    res.status(500).json({ error: err.message || "공지를 불러오지 못했습니다." });
  }
});

app.post("/api/admin/notices", auth, adminOnly, async (req, res) => {
  const title = String(req.body.title || "").trim();
  const body = sanitizeNoticeHtml(req.body.body);
  if (!title || !noticePlainText(body)) return res.status(400).json({ error: "제목과 내용을 입력해 주세요." });
  const notice = {
    id: uid("n"),
    title,
    body,
    pinned: Boolean(req.body.pinned),
    date: String(req.body.date || "").trim() || noticeDateNow(),
    createdAt: new Date().toISOString(),
  };
  try {
    res.json(await writeNotice(notice));
  } catch (err) {
    res.status(500).json({ error: err.message || "공지를 저장하지 못했습니다." });
  }
});

app.put("/api/admin/notices/:id", auth, adminOnly, async (req, res) => {
  const list = await listAllNotices();
  const current = list.find((item) => item.id === req.params.id);
  if (!current) return res.status(404).json({ error: "공지를 찾을 수 없습니다." });
  const title = String(req.body.title || "").trim();
  const body = sanitizeNoticeHtml(req.body.body);
  if (!title || !noticePlainText(body)) return res.status(400).json({ error: "제목과 내용을 입력해 주세요." });
  try {
    res.json(
      await writeNotice({
        ...current,
        title,
        body,
        pinned: Boolean(req.body.pinned),
        date: String(req.body.date || current.date || "").trim() || noticeDateNow(),
      })
    );
  } catch (err) {
    res.status(500).json({ error: err.message || "공지를 저장하지 못했습니다." });
  }
});

app.delete("/api/admin/notices/:id", auth, adminOnly, async (req, res) => {
  try {
    await removeNotice(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || "공지를 삭제하지 못했습니다." });
  }
});

app.post("/api/exams/:id/start", auth, async (req, res) => {
  const exam = await findExam(req.params.id);
  if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
  const password = String(req.body.password || "");
  if (exam.password && hash(password) !== exam.password) {
    return res.status(403).json({ error: "시험 비밀번호가 올바르지 않습니다." });
  }
  if (exam.externalUrl) return res.json({ externalUrl: normalizeExamUrl(exam.externalUrl) });
  const source = await persistParsedQuestions(
    exam.id,
    exam.questions && exam.questions.length
      ? exam.questions.map((item, i) => ({ ...item, no: i + 1 }))
      : pickQuestions(exam.seed || 1, exam.questionCount || 10)
  );
  const live = {
    examId: exam.id,
    title: exam.title,
    minutes: exam.minutes,
    questions: source,
    startedAt: Date.now(),
    endsAt: Date.now() + exam.minutes * 60 * 1000,
  };
  await writeLiveExam(req.token, live);
  res.json({
    examId: live.examId,
    title: live.title,
    minutes: live.minutes,
    startedAt: live.startedAt,
    endsAt: live.endsAt,
    category: examGradeLabel(exam.category),
    questions: live.questions.map((item, index) => clientQuestion(item, index, exam)),
  });
});

app.get("/api/exams/live", auth, async (req, res) => {
  const live = await readLiveExam(req.token);
  if (!live) return res.status(404).json({ error: "진행 중인 시험이 없습니다." });
  res.json({
    examId: live.examId,
    title: live.title,
    minutes: live.minutes,
    startedAt: live.startedAt,
    endsAt: live.endsAt,
    questions: live.questions.map((item, index) => clientQuestion(item, index)),
  });
});

app.post("/api/exams/submit", auth, async (req, res) => {
  let live = await readLiveExam(req.token);
  if (!live && req.body.examId) {
    const exam = await findExam(req.body.examId);
    if (exam && Array.isArray(exam.questions) && exam.questions.length) {
      live = {
        examId: exam.id,
        title: exam.title,
        minutes: exam.minutes,
        questions: exam.questions.map((item, i) => ({ ...item, no: i + 1 })),
      };
    }
  }
  if (!live) return res.status(400).json({ error: "진행 중인 시험이 없습니다." });
  const answers = req.body.answers || {};
  let correct = 0;
  const review = live.questions.map((q) => {
    const selected = answers[q.no];
    const ok = gradeQuestion(q, selected);
    if (ok) correct += 1;
    return {
      no: q.no,
      q: q.q,
      type: isShortQuestion(q) ? "short" : "mcq",
      choices: q.choices || [],
      answer: q.answer,
      selected,
      ok,
      explain: q.explain,
      images: sanitizeImages(q.images),
      choiceImages: Array.isArray(q.choiceImages) ? q.choiceImages.map(sanitizeImages) : [],
    };
  });
  const total = live.questions.length;
  const percent = total ? Math.round((correct / total) * 100) : 0;
  const attempt = {
    id: uid("a"),
    userId: req.session.userId,
    userName: req.session.name,
    examId: live.examId,
    title: live.title,
    correct,
    total,
    percent,
    at: new Date().toISOString(),
    review,
  };
  try {
    await dbx.ensureMongo();
    if (dbx.mongoReady()) {
      await dbx.saveAttempt(attempt);
    }
    backupAttemptJson(attempt);
    await clearLiveExam(req.token);
    res.json(attempt);
  } catch (err) {
    res.status(500).json({ error: err.message || "응시 결과를 저장하지 못했습니다." });
  }
});

app.get("/api/me/attempts", auth, async (req, res) => {
  try {
    await dbx.ensureMongo();
    const mongoList = dbx.mongoReady() ? await dbx.listAttempts(req.session.userId) : [];
    const jsonList = (loadDb().attempts || []).filter((item) => item.userId === req.session.userId);
    res.json(mergeAttempts(mongoList, jsonList));
  } catch (err) {
    res.status(500).json({ error: err.message || "응시 기록을 불러오지 못했습니다." });
  }
});

app.get("/api/admin/settings", auth, adminOnly, async (req, res) => {
  const settings = await getSettings();
  res.json(publicSettings(settings));
});

app.put("/api/admin/settings", auth, adminOnly, async (req, res) => {
  const patch = {};
  let passwordChanged = false;

  if (Object.prototype.hasOwnProperty.call(req.body, "entryCode")) {
    const entryCode = String(req.body.entryCode || "").trim();
    if (!entryCode) return res.status(400).json({ error: "입장코드를 입력해 주세요." });
    patch.entryCode = entryCode;
  }

  if (Object.prototype.hasOwnProperty.call(req.body, "adminPassword")) {
    const nextPassword = String(req.body.adminPassword || "").trim();
    const confirmPassword = String(req.body.adminPasswordConfirm || "").trim();
    if (nextPassword.length < 4) {
      return res.status(400).json({ error: "비밀번호는 4자 이상이어야 합니다." });
    }
    if (confirmPassword && nextPassword !== confirmPassword) {
      return res.status(400).json({ error: "비밀번호 확인이 일치하지 않습니다." });
    }
    patch.adminPassword = hash(nextPassword);
    passwordChanged = true;
  }

  const settings = await writeSettings(patch);
  res.json({
    ok: true,
    entryCode: settings.entryCode,
    passwordChanged,
  });
});

app.post("/api/admin/exam-corrections/20261130", auth, adminOnly, async (req, res) => {
  try {
    const { EXAM_IDS } = require("./exam-corrections.js");
    const results = [];
    for (const id of EXAM_IDS) results.push(await dbx.applyOfficialExamCorrection(id));
    res.json({ ok: true, results });
  } catch (err) { res.status(409).json({ error: err.message || "공식 검수 수정에 실패했습니다." }); }
});

app.get("/api/admin/exams", auth, adminOnly, async (req, res) => {
  const exams = await listAllExams();
  res.json(
    exams.map((exam) => ({
      ...publicExam(exam),
      questionCount: (exam.questions && exam.questions.length) || exam.questionCount || 0,
      customQuestions: (exam.questions || []).length,
    }))
  );
});

app.put("/api/admin/exams/reorder", auth, adminOnly, async (req, res) => {
  try {
    const exams = await writeExamOrder(req.body.ids || req.body.order);
    res.json(
      exams.map((exam) => ({
        ...publicExam(exam),
        questionCount: (exam.questions && exam.questions.length) || exam.questionCount || 0,
        customQuestions: (exam.questions || []).length,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message || "시험 순서를 저장하지 못했습니다." });
  }
});

app.post("/api/admin/exams", auth, adminOnly, async (req, res) => {
  const title = String(req.body.title || "").trim();
  if (!title) return res.status(400).json({ error: "시험 제목을 입력해 주세요." });
  let externalUrl;
  try { externalUrl = normalizeExamUrl(req.body.externalUrl); }
  catch { return res.status(400).json({ error: "http:// 또는 https://로 시작하는 올바른 시험 링크를 입력해 주세요." }); }
  const exam = {
    externalUrl,
    id: uid("exam"),
    title,
    desc: String(req.body.desc || "").trim(),
    category: examGradeLabel(req.body.category),
    minutes: Number(req.body.minutes) || 40,
    tag: String(req.body.tag || "시험").trim(),
    questionCount: 0,
    seed: Date.now() % 100000,
    password: req.body.password ? hash(req.body.password) : "",
    questions: [],
    sort: await nextExamSort(),
  };
  try {
    await writeExam(exam);
    res.json(publicExam(exam));
  } catch (err) {
    res.status(500).json({ error: err.message || "시험을 저장하지 못했습니다." });
  }
});

app.put("/api/admin/exams/:id", auth, adminOnly, async (req, res) => {
  const exam = await findExam(req.params.id);
  if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
  if (req.body.externalUrl != null) {
    try { exam.externalUrl = normalizeExamUrl(req.body.externalUrl); }
    catch { return res.status(400).json({ error: "http:// 또는 https://로 시작하는 올바른 시험 링크를 입력해 주세요." }); }
  }
  if (req.body.title) exam.title = String(req.body.title).trim();
  if (req.body.desc != null) exam.desc = String(req.body.desc).trim();
  if (req.body.category) exam.category = examGradeLabel(req.body.category);
  if (req.body.minutes) exam.minutes = Number(req.body.minutes) || exam.minutes;
  if (req.body.tag) exam.tag = String(req.body.tag).trim();
  if (req.body.password === "") exam.password = "";
  else if (req.body.password) exam.password = hash(req.body.password);
  await writeExam(exam);
  res.json(publicExam(exam));
});

app.delete("/api/admin/exams/:id", auth, adminOnly, async (req, res) => {
  const exam = await removeExam(req.params.id);
  if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
  await removeExamMedia(req.params.id);
  res.json({ ok: true });
});

app.get("/api/admin/exams/:id/questions", auth, adminOnly, async (req, res) => {
  const exam = await findExam(req.params.id);
  if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
  res.json({
    exam: publicExam(exam),
    questions: exam.questions || [],
    usingBank: !(exam.questions && exam.questions.length),
  });
});

app.post("/api/admin/exams/:id/questions/bulk", auth, adminOnly, async (req, res) => {
  try {
    const items = Array.isArray(req.body.questions) ? req.body.questions : [];
    if (!items.length) return res.status(400).json({ error: "등록할 문항이 없습니다." });
    const exam = await loadExamForWrite(req.params.id, req.body);
    if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
    exam.questions = exam.questions || [];
    if (req.body.replace) exam.questions = [];
    for (const item of items) {
      const q = String(item.q || "").trim();
      if (!q) continue;
      const type = item.type === "short" || item.type === "주관식" || !(Array.isArray(item.choices) && item.choices.filter(Boolean).length >= 2)
        ? "short"
        : "mcq";
      if (type === "short") {
        const media = await persistQuestionMedia(exam.id, item);
        exam.questions.push({
          q,
          type: "short",
          choices: [],
          answer: String(item.answer || "").trim(),
          explain: String(item.explain || "").trim(),
          section: String(item.section || "").trim(),
          images: media.images,
          choiceImages: [],
        });
        continue;
      }
      const choices = Array.isArray(item.choices)
        ? item.choices.map((choice) => String(choice || "").trim()).filter(Boolean)
        : [];
      const answer = normalizeMcqAnswer(item.answer, choices.length);
      if (choices.length < 2 || answer == null) continue;
      const media = await persistQuestionMedia(exam.id, item);
      exam.questions.push({
        q,
        type: "mcq",
        choices,
        answer,
        multi: Array.isArray(answer) || Boolean(item.multi) || isMultiMcq({ ...item, answer }),
        explain: String(item.explain || "").trim(),
        section: String(item.section || "").trim(),
        images: media.images,
        choiceImages: media.choiceImages,
        choiceLabels: Array.isArray(item.choiceLabels) ? item.choiceLabels.map((label) => String(label || "")) : [],
      });
    }
    exam.questionCount = exam.questions.length;
    await writeExam(exam);
    res.json({ ok: true, count: exam.questions.length, questions: exam.questions });
  } catch (err) {
    const msg = String(err && err.message ? err.message : "");
    if (/too large|16MB|BSON/i.test(msg)) {
      return res.status(400).json({ error: "문항 데이터가 너무 큽니다. 이미지를 줄이거나 나눠서 등록해 주세요." });
    }
    res.status(500).json({ error: msg || "문항을 등록하지 못했습니다." });
  }
});

app.post("/api/admin/exams/:id/questions", auth, adminOnly, async (req, res) => {
  const q = String(req.body.q || "").trim();
  const type = req.body.type === "short" ? "short" : "mcq";
  const explain = String(req.body.explain || "").trim();
  const section = String(req.body.section || "").trim();
  if (!q) return res.status(400).json({ error: "문제를 입력해 주세요." });
  const exam = await loadExamForWrite(req.params.id, req.body);
  if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
  exam.questions = exam.questions || [];
  if (type === "short") {
    const answer = String(req.body.answerText != null ? req.body.answerText : req.body.answer || "").trim();
    if (!answer) return res.status(400).json({ error: "주관식 정답을 입력해 주세요." });
    exam.questions.push({ q, type: "short", choices: [], answer, explain, section, images: [] });
  } else {
    const choices = Array.isArray(req.body.choices) ? req.body.choices.map((item) => String(item || "").trim()) : [];
    const answer = normalizeMcqAnswer(req.body.answer, choices.length);
    if (choices.length < 2 || choices.some((item) => !item) || answer == null) {
      return res.status(400).json({ error: "문제, 보기, 정답을 모두 입력해 주세요." });
    }
    exam.questions.push({
      q,
      type: "mcq",
      choices,
      answer,
      multi: Array.isArray(answer) || isMultiMcq({ q, answer, choices }),
      explain,
      section,
      images: [],
    });
  }
  const last = exam.questions[exam.questions.length - 1];
  const media = await persistQuestionMedia(exam.id, { images: req.body.images, choiceImages: req.body.choiceImages });
  last.images = media.images;
  last.choiceImages = media.choiceImages;
  exam.questionCount = exam.questions.length;
  try {
    await writeExam(exam);
  } catch (err) {
    return res.status(500).json({ error: err.message || "문항을 저장하지 못했습니다." });
  }
  res.json({ ok: true, questions: exam.questions });
});

app.post("/api/admin/exams/:id/import-pdf", auth, adminOnly, async (req, res) => {
  try {
    const filename = decodeURIComponent(
      String((req.headers["x-filename"] || (req.body && req.body.filename) || "questions.pdf")).replace(/"/g, "")
    );
    const payload = Buffer.isBuffer(req.body) ? req.body : req.body && req.body.pdf;
    const text = await extractTextFromUpload(payload, filename);
    const result = parseQuestionsFromText(text);
    await persistParsedQuestions(req.params.id, result.questions);
    if (!result.questions.length) {
      return res.status(400).json({
        error: "문항을 찾지 못했습니다. 글자가 선택되는 PDF인지, 1. 과 ① ② 형식으로 되어 있는지 확인해 주세요.",
        preview: previewImportedText(result.text),
      });
    }
    res.json({
      count: result.questions.length,
      answerCount: result.answerCount || 0,
      unmatched: result.unmatched || [],
      questions: result.questions,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || "PDF를 읽지 못했습니다. 텍스트가 있는 PDF만 사용할 수 있습니다." });
  }
});

app.post("/api/admin/exams/:id/import-docx", auth, adminOnly, async (req, res) => {
  try {
    const filename = decodeURIComponent(
      String((req.headers["x-filename"] || (req.body && req.body.filename) || "questions.docx")).replace(/"/g, "")
    );
    const result = Buffer.isBuffer(req.body)
      ? await parseDocxUpload(req.body, filename, { persistImagesForExam: req.params.id })
      : await parseDocxUpload(req.body && req.body.docx, filename, {
          persistImagesForExam: req.params.id,
          html: req.body && req.body.html,
          rawText: req.body && (req.body.rawText || req.body.text),
        });
    await persistParsedQuestions(req.params.id, result.questions);
    if (!result.questions.length) {
      return res.status(400).json({
        error: "문항을 찾지 못했습니다. 1. 문제와 ① ② 또는 (1)(2) 보기 형식인지, 파일이 .docx인지 확인해 주세요.",
        preview: previewImportedText(result.text),
      });
    }
    res.json({
      count: result.questions.length,
      answerCount: result.answerCount || 0,
      unmatched: result.unmatched || [],
      questions: result.questions,
    });
  } catch (err) {
    res.status(400).json({ error: err.message || "Word 파일을 읽지 못했습니다. .doc 이 아니라 .docx로 저장해 주세요." });
  }
});

app.post("/api/admin/exams/:id/media", auth, adminOnly, async (req, res) => {
  try {
    const buf = Buffer.isBuffer(req.body)
      ? req.body
      : decodeUploadBuffer((req.body && (req.body.image || req.body.dataUrl)) || "");
    if (!buf.length) return res.status(400).json({ error: "이미지가 비어 있습니다." });
    const mime = String(req.headers["content-type"] || (req.body && req.body.mime) || "image/png").split(";")[0].trim();
    const safeMime = /^image\/(png|jpe?g|gif|webp|svg\+xml)$/i.test(mime) ? mime : "image/png";
    const url = await saveDataUriImage(req.params.id, `data:${safeMime};base64,${buf.toString("base64")}`);
    if (!url) return res.status(400).json({ error: "이미지를 저장하지 못했습니다." });
    res.json({ url });
  } catch (err) {
    res.status(400).json({ error: err.message || "이미지를 저장하지 못했습니다." });
  }
});

app.post("/api/admin/exams/:id/import-answers", auth, adminOnly, async (req, res) => {
  try {
    const questions = Array.isArray(req.body.questions) ? req.body.questions : [];
    if (!questions.length) {
      return res.status(400).json({ error: "먼저 문항 파일을 올려 주세요." });
    }
    const text = await extractTextFromUpload(req.body.file || req.body.answers, req.body.filename || "answers.txt", {
      tablesAsText: true,
    });
    const keys = parseAnswerKeyFromText(String(text || "").replace(/<<IMG\s+[\s\S]*?>>/g, " "));
    if (!keys.length) {
      return res.status(400).json({
        error: "정답을 찾지 못했습니다. 1. ③ 또는 1번 3, 1,3 형식으로 번호와 답이 적혀 있는지 확인해 주세요.",
        preview: text.slice(0, 500),
      });
    }
    const applied = applyAnswersToQuestions(questions, keys);
    res.json({
      count: keys.length,
      answerCount: applied.matched,
      unmatched: applied.unmatched,
      questions: applied.questions,
      preview: text.slice(0, 300),
    });
  } catch (err) {
    res.status(400).json({ error: err.message || "정답 파일을 읽지 못했습니다." });
  }
});

app.post("/api/admin/exams/:id/import-explains", auth, adminOnly, async (req, res) => {
  try {
    const questions = Array.isArray(req.body.questions) ? req.body.questions : [];
    if (!questions.length) {
      return res.status(400).json({ error: "먼저 문항 파일을 올려 주세요." });
    }
    const text = await extractTextFromUpload(req.body.file || req.body.explains, req.body.filename || "explains.txt", {
      tablesAsText: true,
    });
    const keys = parseExplainKeyFromText(String(text || "").replace(/<<IMG\s+[\s\S]*?>>/g, " "));
    if (!keys.length) {
      return res.status(400).json({
        error: "해설을 찾지 못했습니다. 1. 또는 1번 뒤에 해설이 적혀 있는지 확인해 주세요.",
        preview: text.slice(0, 500),
      });
    }
    const applied = applyExplainsToQuestions(questions, keys);
    res.json({
      count: keys.length,
      explainCount: applied.matched,
      unmatched: applied.unmatched,
      questions: applied.questions,
      preview: text.slice(0, 300),
    });
  } catch (err) {
    res.status(400).json({ error: err.message || "해설 파일을 읽지 못했습니다." });
  }
});

app.put("/api/admin/exams/:id/questions/:index", auth, adminOnly, async (req, res) => {
  const exam = await findExam(req.params.id);
  if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
  const index = Number(req.params.index);
  exam.questions = exam.questions || [];
  const current = exam.questions[index];
  if (!current) return res.status(404).json({ error: "문항을 찾을 수 없습니다." });
  const q = String(req.body.q || "").trim();
  const type = req.body.type === "short" ? "short" : "mcq";
  const explain = String(req.body.explain != null ? req.body.explain : current.explain || "").trim();
  const section = String(req.body.section != null ? req.body.section : current.section || "").trim();
  if (!q) return res.status(400).json({ error: "문제를 입력해 주세요." });
  let next;
  if (type === "short") {
    const answer = String(req.body.answerText != null ? req.body.answerText : req.body.answer || "").trim();
    if (!answer) return res.status(400).json({ error: "주관식 정답을 입력해 주세요." });
    next = { ...current, q, type: "short", choices: [], answer, explain, section, choiceImages: [] };
  } else {
    const choices = Array.isArray(req.body.choices) ? req.body.choices.map((item) => String(item || "").trim()).filter(Boolean) : [];
    const answer = normalizeMcqAnswer(req.body.answer, choices.length);
    if (choices.length < 2 || answer == null) {
      return res.status(400).json({ error: "문제, 보기, 정답을 모두 입력해 주세요." });
    }
    next = {
      ...current,
      q,
      type: "mcq",
      choices,
      answer,
      multi: Array.isArray(answer) || isMultiMcq({ ...current, q, choices, answer }),
      explain,
      section,
    };
  }
  const media = await persistQuestionMedia(exam.id, {
    images: req.body.images != null ? req.body.images : current.images,
    choiceImages: req.body.choiceImages != null ? req.body.choiceImages : next.choiceImages,
  });
  next.images = media.images;
  next.choiceImages = media.choiceImages;
  exam.questions[index] = next;
  exam.questionCount = exam.questions.length;
  await writeExam(exam);
  res.json({ ok: true, questions: exam.questions });
});

app.delete("/api/admin/exams/:id/questions/:index", auth, adminOnly, async (req, res) => {
  const exam = await findExam(req.params.id);
  if (!exam) return res.status(404).json({ error: "시험을 찾을 수 없습니다." });
  const index = Number(req.params.index);
  exam.questions = exam.questions || [];
  exam.questions.splice(index, 1);
  exam.questionCount = exam.questions.length;
  await writeExam(exam);
  res.json({ ok: true, questions: exam.questions });
});

app.get("/api/admin/attempts", auth, adminOnly, async (req, res) => {
  try {
    await dbx.ensureMongo();
    const mongoList = dbx.mongoReady() ? await dbx.listAttempts() : [];
    const jsonList = loadDb().attempts || [];
    const list = mergeAttempts(mongoList, jsonList);
    res.json(
      list.map((item) => ({
        id: item.id,
        userId: item.userId,
        userName: item.userName,
        title: item.title,
        correct: item.correct,
        total: item.total,
        percent: item.percent,
        at: item.at,
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message || "응시 기록을 불러오지 못했습니다." });
  }
});

app.delete("/api/admin/attempts/:id", auth, adminOnly, async (req, res) => {
  try {
    let removed = false;
    if (dbx.mongoReady()) {
      const attempt = await dbx.deleteAttempt(req.params.id);
      if (attempt) removed = true;
    }
    try {
      const db = loadDb();
      const before = (db.attempts || []).length;
      db.attempts = (db.attempts || []).filter((item) => item.id !== req.params.id);
      if (db.attempts.length !== before) {
        saveDb(db);
        removed = true;
      }
    } catch (err) {
      console.error("응시 기록 로컬 삭제 실패:", err.message);
    }
    if (!removed) return res.status(404).json({ error: "응시 기록을 찾을 수 없습니다." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || "응시 기록을 삭제하지 못했습니다." });
  }
});

function jsonUsersWithCounts(db) {
  return (db.users || []).map((user) => {
    const mine = (db.attempts || []).filter((item) => item.userId === user.id);
    const last = mine[0];
    return {
      id: user.id,
      name: user.name,
      examNo: dbx.formatExamNo(user.examNo),
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt || "",
      disabled: Boolean(user.disabled),
      attemptCount: mine.length,
      lastAttemptAt: last ? last.at : "",
    };
  });
}

app.get("/api/admin/users", auth, adminOnly, async (req, res) => {
  try {
    if (dbx.mongoReady()) {
      const users = await dbx.listUsers();
      return res.json({ mongo: true, users });
    }
    res.json({ mongo: false, users: jsonUsersWithCounts(loadDb()) });
  } catch (err) {
    res.status(500).json({ error: err.message || "회원 목록을 불러오지 못했습니다." });
  }
});

app.patch("/api/admin/users/:id", auth, adminOnly, async (req, res) => {
  try {
    if (dbx.mongoReady()) {
      const user = await dbx.setUserDisabled(req.params.id, Boolean(req.body.disabled));
      if (!user) return res.status(404).json({ error: "회원을 찾을 수 없습니다." });
      return res.json({ ok: true, user: dbx.publicUser(user) });
    }
    const db = loadDb();
    const user = db.users.find((item) => item.id === req.params.id);
    if (!user) return res.status(404).json({ error: "회원을 찾을 수 없습니다." });
    user.disabled = Boolean(req.body.disabled);
    saveDb(db);
    res.json({ ok: true, user: { id: user.id, name: user.name, disabled: user.disabled } });
  } catch (err) {
    res.status(500).json({ error: err.message || "회원 상태를 바꾸지 못했습니다." });
  }
});

app.post("/api/admin/users/:id/reset-password", auth, adminOnly, async (req, res) => {
  const password = String(req.body.password || "").trim();
  if (password.length < 4) {
    return res.status(400).json({ error: "비밀번호는 4자 이상이어야 합니다." });
  }
  try {
    if (dbx.mongoReady()) {
      const user = await dbx.resetUserPassword(req.params.id, hash(password));
      if (!user) return res.status(404).json({ error: "회원을 찾을 수 없습니다." });
      return res.json({ ok: true });
    }
    const db = loadDb();
    const user = db.users.find((item) => item.id === req.params.id);
    if (!user) return res.status(404).json({ error: "회원을 찾을 수 없습니다." });
    user.password = hash(password);
    saveDb(db);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || "비밀번호를 바꾸지 못했습니다." });
  }
});

app.delete("/api/admin/users/:id", auth, adminOnly, async (req, res) => {
  try {
    if (dbx.mongoReady()) {
      const user = await dbx.deleteUser(req.params.id);
      if (!user) return res.status(404).json({ error: "회원을 찾을 수 없습니다." });
      return res.json({ ok: true });
    }
    const db = loadDb();
    const index = db.users.findIndex((item) => item.id === req.params.id);
    if (index < 0) return res.status(404).json({ error: "회원을 찾을 수 없습니다." });
    const userId = db.users[index].id;
    db.users.splice(index, 1);
    db.users.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    db.users.forEach((item, i) => {
      item.examNo = String(i + 1).padStart(4, "0");
    });
    db.attempts = (db.attempts || []).filter((item) => item.userId !== userId);
    saveDb(db);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || "회원을 삭제하지 못했습니다." });
  }
});

app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === "entity.too.large" || err.status === 413) {
    return res.status(413).json({ error: "파일이 너무 큽니다. 문항 파일만 올리거나 이미지 용량을 줄여 주세요." });
  }
  if (err instanceof SyntaxError && "body" in err) {
    return res.status(400).json({ error: "요청 형식이 올바르지 않습니다." });
  }
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err.message || "서버 오류가 발생했습니다." });
});

if (process.argv.includes("--sync-media")) {
  boot
    .then((ok) => {
      process.exit(ok ? 0 : 1);
    })
    .catch(() => process.exit(1));
} else if (require.main === module) {
  boot.finally(() => {
    app.listen(PORT, () => {
      loadDb();
      console.log(`온코드랩 시험장 http://127.0.0.1:${PORT}`);
      console.log(dbx.mongoReady() ? "회원 DB: MongoDB" : "회원 DB: JSON (MongoDB 미연결)");
    });
  });
}

module.exports = app;
