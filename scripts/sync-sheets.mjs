// Pull lab content from a public Google Sheet and regenerate the JSON seeds in
// src/data/generated/*.json that the data modules import.
//
// The sheet is read as CSV (no API key needed; sharing must be set to "Anyone
// with the link" as Viewer). Column mapping is by header NAME, so column order
// is irrelevant.
//
// A dataset can read SEVERAL tabs (e.g. a hand-edited tab plus a Google Form
// response tab); their rows are concatenated in the order listed in
// scripts/sheets.config.json. A tab's `columns` map renames its headers (form
// question titles) to the canonical headers the transforms below expect, so
// no bridging formulas are needed in the sheet itself.
//
// All shaping happens here, in one place: ids, sorting, news URL slugs, date
// normalization. The sheet only holds raw input.
//
// Safe by design:
//   - If scripts/sheets.config.json has no spreadsheetId, this is a no-op and the
//     committed seeds are kept (so local/CI builds work before setup is done).
//   - If any tab of a dataset fails to fetch/parse, that dataset's existing JSON
//     seed is kept (never a partial dataset).
//   - Data problems (bad dates, unknown types, missing images, ...) are reported
//     as warnings — GitHub Actions annotations in CI — but never block a deploy.
//
// Usage: node scripts/sync-sheets.mjs   (also: bun run sync)
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const genDir = resolve(root, "src/data/generated");
const publicDir = resolve(root, "public");

// --- warnings -----------------------------------------------------------------
const warnings = [];
/** Record a data problem; printed at the end (and as a CI annotation). */
function warn(dataset, message) {
  warnings.push({ dataset, message });
}

// --- tiny RFC-4180 CSV parser (handles quoted fields, embedded newlines/commas/quotes) ---
function parseCSV(text) {
  // Normalize newlines; strip a leading BOM if present.
  text = text.replace(/^﻿/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows = [];
  let field = "";
  let row = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") {
        row.push(field);
        field = "";
      } else if (c === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else field += c;
    }
  }
  // flush last field/row (unless the file ended on a clean newline with no trailing data)
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = (r[idx] ?? "").trim();
    });
    return obj;
  });
}

// --- helpers ---
const clean = (v) => (v == null ? "" : String(v).trim());
const slug = (s) =>
  clean(s)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-") || "item";

/** Split "A, B, C & D" into ["A","B","C","D"]. */
const splitAuthors = (s) =>
  clean(s)
    .split(/,\s*|\s*&\s*|\s+and\s+/i)
    .map((x) => x.trim())
    .filter(Boolean);

/** Split "a; b; c" (or newlines) into a trimmed array. */
const splitLines = (s) =>
  clean(s)
    .split(/\s*;\s*|\n+/)
    .map((x) => x.trim())
    .filter(Boolean);

/** Placeholder answers people type into optional form fields ("n/a", "-", "없음"). */
const isPlaceholder = (v) =>
  ["n/a", "na", "-", "--", "x", "none", "없음", "해당없음", "해당 없음"].includes(
    clean(v).toLowerCase(),
  );

const stripDoi = (s) =>
  isPlaceholder(s) ? "" : clean(s).replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");

/** Truthy for spreadsheet flag cells like 1 / TRUE / O / Y; falsy for 0 / X / - / blank. */
const isTrue = (v) => {
  const s = clean(v).toLowerCase();
  return s !== "" && !["0", "false", "no", "n", "-", "x"].includes(s);
};

/** Set key on obj only when value is a non-empty string. */
const put = (obj, key, val) => {
  const v = clean(val);
  if (v) obj[key] = v;
};

/**
 * Normalize the date formats a sheet/form produces ("2026-11-14",
 * "2026. 11. 14", "2026/11/14", "2026-11-14 9:00:00") to ISO `YYYY-MM-DD`.
 * Returns "" when the value isn't a recognizable date.
 */
function normalizeDate(v) {
  const m = clean(v).match(/^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})/);
  if (!m) return "";
  return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
}

/**
 * Turn a Google Form "타임스탬프"/"Timestamp" cell into a compact sortable
 * `YYYYMMDDHHmmss` string, or "" when it can't be read. Handles the Korean
 * ("2026. 12. 1 오후 3:12:45"), ISO ("2026-12-01 15:12:45") and US
 * ("12/1/2026 15:12:45") display formats the CSV export uses.
 */
function parseTimestamp(v) {
  const s = clean(v);
  let y, mo, d, ampm, h, mi, se;
  let m = s.match(
    /^(\d{4})\s*[-./]\s*(\d{1,2})\s*[-./]\s*(\d{1,2})\.?\s*(오전|오후|AM|PM)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i,
  );
  if (m) {
    [, y, mo, d, , h, mi, se] = m;
    ampm = m[4] || m[8];
  } else {
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
    if (!m) return "";
    [, mo, d, y, h, mi, se, ampm] = m;
  }
  let hour = Number(h);
  const half = (ampm ?? "").toUpperCase();
  if ((half === "PM" || half === "오후") && hour < 12) hour += 12;
  if ((half === "AM" || half === "오전") && hour === 12) hour = 0;
  const two = (x) => String(Number(x ?? 0)).padStart(2, "0");
  return `${y}${two(mo)}${two(d)}${two(hour)}${two(mi)}${two(se)}`;
}

/** Collapse whitespace so "A  B" and "A B " count as the same title. */
const titleKey = (s) => clean(s).replace(/\s+/g, " ").toLowerCase();

/**
 * Validate an image cell. Site images live in the repo under public/images/ and
 * are referenced as "/images/...". Google Drive links (what a form's file-upload
 * question stores) can't be embedded, so they're dropped. Returns the usable
 * value or "".
 */
function checkImage(dataset, label, img) {
  const v = clean(img);
  if (!v) return "";
  if (/^https?:\/\/(drive|docs)\.google\.com\//i.test(v)) {
    warn(
      dataset,
      `"${label}": 이미지 칸에 구글 드라이브 링크가 있습니다. 파일을 public/images/에 올리고 /images/... 경로를 적어 주세요.`,
    );
    return "";
  }
  if (/^https?:\/\//i.test(v)) return v; // external URL: allowed, not checked
  if (!v.startsWith("/")) {
    warn(
      dataset,
      `"${label}": 이미지 경로 "${v}"는 "/"로 시작해야 합니다 (예: /images/news/file.jpg).`,
    );
    return "";
  }
  if (!existsSync(resolve(publicDir, "." + decodeURI(v)))) {
    warn(
      dataset,
      `"${label}": 이미지 "${v}"가 저장소에 없습니다. 먼저 public${v} 위치에 올려 주세요.`,
    );
    return "";
  }
  return v;
}

// --- per-dataset transforms ---
const STATUS_ROLE = {
  지도교수: { role: "professor" },
  "박사 또는 통합 재학": { role: "doctoral" },
  "석사 재학": { role: "masters" },
  "박사 졸업": { role: "alumni", alumniDegree: "phd" },
  "석사 졸업": { role: "alumni", alumniDegree: "ma" },
};

/**
 * Parse an admission-semester cell into a sortable number (year * 10 + term,
 * term 1 = spring, 2 = fall), or 0 when it can't be read. Accepts what people
 * tend to type or pick in a form: "2024-1", "2024년 1학기", "2024 봄", "2024
 * Spring", "2024 가을학기", "2024 후기", or a date/month like "2024.09"
 * (March–August = spring, September–December = fall).
 */
function parseSemester(v) {
  const s = clean(v).toLowerCase();
  const ym = s.match(/(\d{4})/);
  if (!ym) return 0;
  const year = Number(ym[1]);
  const rest = s.slice(ym.index + 4);
  let term = 0;
  if (/봄|spring|전기|상반기/.test(rest)) term = 1;
  else if (/가을|fall|autumn|후기|하반기/.test(rest)) term = 2;
  else {
    const n = rest.match(/(\d{1,2})/);
    if (n) {
      const k = Number(n[1]);
      // "1"/"2" = semester number; otherwise a month (Mar–Aug spring, else fall).
      if (k === 1 || k === 2) term = k;
      else if (k >= 3 && k <= 8) term = 1;
      else if (k >= 9 && k <= 12) term = 2;
    }
  }
  return term ? year * 10 + term : 0;
}

const STUDENT_ROLES = new Set(["doctoral", "masters"]);
const koCollator = new Intl.Collator("ko");

// People rows can come from the hand-edited People tab AND the People-Form
// response tab. Rows for the same person (영문명 + 상태) are merged field by field;
// a non-empty value from a LATER row/tab wins, so a form re-submission corrects
// the earlier entry. (A student who is also an alumna keeps two separate rows,
// since their 상태 differs.)
//
// Current students are ordered by 입학 학기 (earliest first), then by name
// (Korean name in 가나다 order; English name for international students).
// Everyone else keeps the sheet's row order.
async function transformPeople(rows) {
  const byKey = new Map();
  for (const r of rows) {
    const nameEn = clean(r["영문명"]);
    if (!nameEn) continue;
    const k = `${titleKey(nameEn)}|${clean(r["상태"])}`;
    const prev = byKey.get(k) ?? {};
    for (const [f, v] of Object.entries(r)) if (clean(v)) prev[f] = v;
    byKey.set(k, prev);
  }

  const usedIds = new Set();
  const makeId = (nameEn, role) => {
    let base = slug(nameEn);
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let candidate = role === "alumni" ? `${base}-alumni` : `${base}-2`;
    let n = 2;
    while (usedIds.has(candidate)) candidate = `${base}-${++n}`;
    usedIds.add(candidate);
    return candidate;
  };

  const people = [];
  const noSemester = [];
  for (const r of byKey.values()) {
    const status = clean(r["상태"]);
    const mapped = STATUS_ROLE[status];
    if (!mapped)
      warn(
        "people",
        `"${clean(r["영문명"])}": 상태 "${status}"는 알 수 없는 값이라 석사 졸업으로 처리했습니다.`,
      );
    const { role, alumniDegree } = mapped || { role: "alumni", alumniDegree: "ma" };
    const nameKo = clean(r["한국어명"]);
    const p = {
      id: makeId(r["영문명"], role),
      nameEn: clean(r["영문명"]),
      role,
    };
    if (nameKo) p.nameKo = nameKo;
    else if (role !== "professor") p.international = true;
    put(p, "email", r["이메일"]);
    let img = clean(r["사진"] || r["사진 URL"] || r["photo"]);
    const upload = clean(r["사진 업로드"]);
    if (!img && upload) img = await fetchDrivePhoto("people", p.nameEn, upload);
    put(p, "img", checkImage("people", p.nameEn, img));
    put(p, "interests", r["관심분야"]);
    const edu = splitLines(r["교육 및 경력"]);
    if (edu.length) p.education = edu;
    put(p, "thesis", r["석사학위논문"]);
    put(p, "thesisUrl", r["석사학위논문 링크"]);
    put(p, "affiliation", r["소속"]);
    put(p, "dissertation", r["학위논문"]);
    put(p, "dissertationUrl", r["학위논문 링크"]);
    if (alumniDegree) p.alumniDegree = alumniDegree;
    const gy = clean(r["졸업연도"]);
    if (gy && !Number.isNaN(Number(gy))) p.gradYear = Number(gy);
    put(p, "scholar", r["구글 스칼라"]);
    put(p, "homepage", r["개인 홈페이지"]);
    const aliases = splitLines(r["논문 표기 이름"]).filter((a) => a !== p.nameEn && a !== p.nameKo);
    if (aliases.length) p.aliases = aliases;

    // Sort key only (not written to JSON).
    const sem = parseSemester(r["입학 학기"]);
    if (STUDENT_ROLES.has(role) && !sem) {
      const raw = clean(r["입학 학기"]);
      noSemester.push(raw ? `${p.nameKo || p.nameEn}("${raw}")` : p.nameKo || p.nameEn);
    }
    Object.defineProperty(p, "semester", { value: sem || Infinity, enumerable: false });
    people.push(p);
  }
  if (noSemester.length)
    warn(
      "people",
      `입학 학기가 비었거나 읽을 수 없어 재학생 목록 맨 뒤에 표시했습니다: ${noSemester.join(", ")}. ` +
        `People 탭의 "입학 학기" 칸에 2024-1, 2024-2처럼 적어 주세요.`,
    );

  // Reorder only the student slots; professor/alumni stay where they were.
  const students = people
    .filter((p) => STUDENT_ROLES.has(p.role))
    .sort(
      (a, b) =>
        a.semester - b.semester ||
        (a.semester === Infinity
          ? 0
          : koCollator.compare(a.nameKo || a.nameEn, b.nameKo || b.nameEn)),
    );
  let i = 0;
  return people.map((p) => (STUDENT_ROLES.has(p.role) ? students[i++] : p));
}

function transformProjects(rows) {
  return rows
    .filter((r) => clean(r["영문명"]) || clean(r["한국어명"]))
    .map((r) => {
      const titleKo = clean(r["한국어명"]);
      const titleEn = clean(r["영문명"]);
      const proj = {
        id: slug(titleEn || titleKo),
        titleKo, // may be "" — the UI falls back to titleEn
        titleEn,
        period: clean(r["연구 기간"]),
        funder: clean(r["지원기관"]),
        members: clean(r["참여연구원"]),
      };
      put(proj, "img", checkImage("projects", titleKo || titleEn, r["이미지 URL"] || r["이미지"]));
      proj.description = clean(r["프로젝트 설명"]);
      const rel = splitLines(r["연관 논문 ID"]).map((x) => x.replace(/,+$/, "").trim());
      if (rel.length) proj.relatedPubIds = rel;
      return proj;
    });
}

const PUB_TYPES = ["journal", "conference", "book"];

function transformPublications(rows) {
  const pubs = rows
    .filter((r) => clean(r["title"]))
    .map((r) => {
      const title = clean(r["title"]);
      let type = clean(r["type"]).toLowerCase();
      if (!PUB_TYPES.includes(type)) {
        warn(
          "publications",
          `"${title}": 논문 유형 "${clean(r["type"])}"을 알 수 없어 journal로 처리했습니다 (journal/conference/book 중 하나).`,
        );
        type = "journal";
      }
      const journal = clean(r["journal"]);
      const vol = clean(r["volume_issue"]);
      let venue = clean(r["venue"]);
      if (!venue)
        venue = type === "journal" && journal ? journal + (vol ? `, ${vol}` : "") : journal;

      const badges = [];
      const award = isPlaceholder(r["award"]) ? "" : clean(r["award"]).replace(/🏆/g, "").trim();
      if (award) badges.push({ label: award, kind: "award" });
      const indexCol = clean(r["index"]);
      if (indexCol) {
        indexCol
          .split(/[;,]/)
          .map((x) => x.trim())
          .filter(Boolean)
          .forEach((label) => badges.push({ label, kind: "index" }));
      } else {
        if (isTrue(r["ssci"])) badges.push({ label: "SSCI", kind: "index" });
        if (isTrue(r["scopus"])) badges.push({ label: "SCOPUS", kind: "index" });
        if (isTrue(r["kci"])) badges.push({ label: "KCI", kind: "index" });
      }

      const year = Number(clean(r["year"])) || 0;
      if (!year)
        warn("publications", `"${title}": 연도 "${clean(r["year"])}"가 비었거나 숫자가 아닙니다.`);
      const pub = {
        id: clean(r["id"]),
        title,
        authors: splitAuthors(r["authors"]),
        venue,
        year,
        type,
      };
      if (badges.length) pub.badges = badges;
      const doi = stripDoi(r["doi"]);
      if (doi && !/^10\.\S+\/\S+/.test(doi))
        warn("publications", `"${title}": DOI "${doi}"가 DOI 형식(10.xxxx/...)이 아닙니다.`);
      if (doi) pub.doi = doi;
      put(pub, "pdf", r["pdf"]);
      put(pub, "acmdl", r["acmdl"]);
      put(pub, "website", r["website"]);
      // Form submission time, used below for a stable id (not written to JSON).
      const stamp = parseTimestamp(r["타임스탬프"] ?? r["Timestamp"]);
      if (stamp) Object.defineProperty(pub, "stamp", { value: stamp, enumerable: false });
      return pub;
    });

  // Rows with a blank id get one automatically. The id isn't shown on the site
  // but drives ordering (newest-first, by id descending) and Projects' related-
  // publication links, so it must not change when OTHER rows are added/removed.
  //  - Form rows: YYYY-<t>-f<submission time>, e.g. 2026-j-f20261201151245.
  //    "f" sorts after digits, so form entries stay above the hand-numbered
  //    ones of the same year+type, newest submission first.
  //  - Other blank rows (no timestamp): continue the YYYY-<t>-NNN sequence after
  //    the highest explicit number for that year+type, in row order.
  for (const p of pubs) {
    if (!p.id && p.stamp) p.id = `${p.year}-${p.type[0]}-f${p.stamp}`;
  }
  const maxSeq = {};
  for (const p of pubs) {
    const m = p.id.match(/^(\d{4})-([a-z])-0*(\d+)$/i);
    if (m) {
      const key = `${m[1]}-${m[2].toLowerCase()}`;
      maxSeq[key] = Math.max(maxSeq[key] || 0, Number(m[3]));
    }
  }
  for (const p of pubs) {
    if (p.id) continue;
    const letter = p.type[0];
    const key = `${p.year}-${letter}`;
    const next = (maxSeq[key] = (maxSeq[key] || 0) + 1);
    p.id = `${p.year}-${letter}-${String(next).padStart(3, "0")}`;
  }

  const seenIds = new Set();
  const seenTitles = new Map();
  for (const p of pubs) {
    if (seenIds.has(p.id)) warn("publications", `id "${p.id}"가 두 번 쓰였습니다 ("${p.title}").`);
    seenIds.add(p.id);
    const k = titleKey(p.title);
    if (seenTitles.has(k))
      warn(
        "publications",
        `"${p.title}" 논문이 두 번 있습니다 (id ${seenTitles.get(k)}, ${p.id}). 한 행을 지워 주세요.`,
      );
    seenTitles.set(k, p.id);
  }

  // Newest first: year+type group order is decided by the page; id desc within.
  return pubs.sort((a, b) => b.id.localeCompare(a.id));
}

// News URL slugs: date + ASCII-ified title. Korean-only titles reduce to just
// the date, so when several items share a base slug, EVERY one of them gets a
// short title hash — keeping slugs independent of row order. An explicit `slug`
// cell always wins (use it to keep a URL stable after editing a title).
// Changing this algorithm changes published URLs.
function newsSlugBase(item) {
  const titlePart = String(item.title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 40)
    .replace(/-+$/, "");
  return titlePart ? `${item.date}-${titlePart}` : item.date;
}

/** Short deterministic FNV-1a hash (base36). */
function shortHash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).slice(0, 5);
}

function assignNewsSlugs(items) {
  const baseCounts = new Map();
  for (const item of items) {
    const b = item.slug ?? newsSlugBase(item);
    baseCounts.set(b, (baseCounts.get(b) ?? 0) + 1);
  }
  for (const item of items) {
    if (item.slug) continue;
    const base = newsSlugBase(item);
    item.slug = (baseCounts.get(base) ?? 0) > 1 ? `${base}-${shortHash(item.title)}` : base;
  }
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.slug))
      warn(
        "news",
        `"${item.title}": 주소(slug) "${item.slug}"가 두 소식에 겹칩니다. slug 칸에 다른 값을 적어 주세요.`,
      );
    seen.add(item.slug);
  }
  return items;
}

// Photos uploaded through the News / People forms live in Google Drive. They're
// fetched at sync time into public/images/<dataset>/form/ (git-ignored, rebuilt
// every deploy), so nobody has to download and re-upload them by hand. This
// needs the form's upload folder shared as "Anyone with the link: Viewer".
const FORM_PHOTO_DIR = { news: "images/news/form", people: "images/people/form" };
const IMAGE_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Drive file id from an "open?id=…" / "/file/d/…/" link, or "". */
function driveFileId(link) {
  const m = clean(link).match(/[?&]id=([\w-]{20,})|\/d\/([\w-]{20,})/);
  return m ? (m[1] ?? m[2]) : "";
}

/**
 * Download a form-uploaded Drive photo into public/images/<dataset>/form/ and
 * return its site path, or "" (with a warning) when it can't be used.
 */
async function fetchDrivePhoto(dataset, title, upload) {
  const field = dataset === "people" ? "프로필 사진" : "뉴스 사진";
  const fallback = dataset === "people" ? "사진" : "썸네일";
  // A file-upload answer can hold several links (comma-separated); use the first.
  const link = upload.split(/[,\s]+/).find(Boolean) ?? "";
  const id = driveFileId(link);
  if (!id) {
    warn(dataset, `"${title}": ${field} 칸의 값이 구글 드라이브 링크가 아닙니다.`);
    return "";
  }
  let res;
  try {
    res = await fetch(`https://drive.google.com/uc?export=download&id=${id}`, {
      redirect: "follow",
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    warn(
      dataset,
      `"${title}": 폼으로 올린 사진을 받아 오지 못했습니다 (${err.message}). 다음 배포 때 다시 시도합니다.`,
    );
    return "";
  }
  const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!res.ok || !type.startsWith("image/")) {
    warn(
      dataset,
      `"${title}": 폼으로 올린 사진을 열 수 없습니다 (HTTP ${res.status}). ` +
        `구글 드라이브의 폼 사진 폴더를 "링크가 있는 모든 사용자 · 뷰어"로 공유하거나, ${fallback} 칸을 직접 채워 주세요.`,
    );
    return "";
  }
  let buf = Buffer.from(await res.arrayBuffer());
  let ext = IMAGE_EXT[type];
  if (!ext) {
    // Other formats (GIF, TIFF, AVIF, ...) are converted to JPEG for the site.
    try {
      const { default: sharp } = await import("sharp");
      buf = await sharp(buf).rotate().jpeg({ quality: 85 }).toBuffer();
      ext = "jpg";
    } catch {
      warn(
        dataset,
        `"${title}": 폼으로 올린 사진이 ${type} 형식이라 브라우저에서 보이지 않습니다 (예: iPhone HEIC). ` +
          `JPG/PNG로 다시 받거나 ${fallback} 칸을 직접 채워 주세요.`,
      );
      return "";
    }
  }
  const dir = resolve(publicDir, FORM_PHOTO_DIR[dataset]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, `${id}.${ext}`), buf);
  return `/${FORM_PHOTO_DIR[dataset]}/${id}.${ext}`;
}

// News headers (as on the hand-edited News tab): 날짜, 제목, 국문 본문, 영문 본문,
// 썸네일, plus optional `slug` and `사진 업로드` (a form's file-upload answer).
// 썸네일 wins; when it's empty, the uploaded photo is downloaded and used.
async function transformNews(rows) {
  // Rows with the same title are one item (e.g. a form submission that was also
  // copied into the hand-edited tab, or a corrected re-submission). Merge them
  // field by field; a non-empty value from a LATER row/tab wins.
  const byTitle = new Map();
  for (const r of rows) {
    const title = clean(r["제목"]);
    if (!title) continue;
    const fields = {
      title,
      date: clean(r["날짜"]),
      img: clean(r["썸네일"]),
      slug: clean(r["slug"]),
      contentKo: clean(r["국문 본문"]),
      contentEn: clean(r["영문 본문"]),
      upload: clean(r["사진 업로드"]),
    };
    const k = titleKey(title);
    const prev = byTitle.get(k) ?? {};
    for (const [f, v] of Object.entries(fields)) if (v) prev[f] = v;
    byTitle.set(k, prev);
  }

  const items = [];
  for (const m of byTitle.values()) {
    const date = normalizeDate(m.date);
    if (!date) {
      // Without a date the item can't be sorted or given a URL — leave it out.
      warn(
        "news",
        `"${m.title}": 날짜 "${m.date ?? ""}"가 비었거나 형식이 틀려 게시하지 않았습니다 (YYYY-MM-DD).`,
      );
      continue;
    }
    if (m.upload && !m.img) m.img = await fetchDrivePhoto("news", m.title, m.upload);
    const item = { title: m.title, date, img: checkImage("news", m.title, m.img) };
    put(item, "slug", m.slug);
    put(item, "contentKo", m.contentKo);
    put(item, "contentEn", m.contentEn);
    items.push(item);
  }

  // Stable newest-first order (ties broken by title) so the JSON diff stays quiet.
  items.sort((a, b) => b.date.localeCompare(a.date) || a.title.localeCompare(b.title));
  return assignNewsSlugs(items);
}

const TRANSFORMS = {
  people: transformPeople,
  projects: transformProjects,
  publications: transformPublications,
  news: transformNews,
};

/** Headers each dataset can't work without (checked after column mapping). */
const REQUIRED_HEADERS = {
  people: ["영문명"],
  projects: ["영문명"],
  publications: ["title"],
  news: ["제목", "날짜"],
};

/**
 * Resolve Projects' 연관 논문 entries, which may be a publication id OR its
 * title (titles are easier to look up, and survive id changes). Titles are
 * replaced by the matching id in place. Runs on the final data (fresh or kept).
 * Returns true when any project was changed.
 */
function resolveRelatedPubs(data) {
  const pubs = data.publications ?? [];
  const pubIds = new Set(pubs.map((p) => p.id));
  const idByTitle = new Map(pubs.map((p) => [titleKey(p.title), p.id]));
  let changed = false;
  for (const proj of data.projects ?? []) {
    if (!proj.relatedPubIds) continue;
    const resolved = [];
    for (const ref of proj.relatedPubIds) {
      if (pubIds.has(ref)) resolved.push(ref);
      else if (idByTitle.has(titleKey(ref))) {
        resolved.push(idByTitle.get(titleKey(ref)));
        changed = true;
      } else
        warn(
          "projects",
          `"${proj.titleKo || proj.titleEn}": 연관 논문 "${ref}"와 같은 id나 제목의 논문이 없습니다.`,
        );
    }
    proj.relatedPubIds = resolved;
  }
  return changed;
}

// A summary of the last sync, published with the site as /sync-report.json so
// the Google Sheet's Apps Script (scripts/apps-script/Code.gs) can show the
// warnings in a "점검 결과" tab and email them — no GitHub needed to see them.
const REPORT_PATH = resolve(publicDir, "sync-report.json");

const DATASET_KO = {
  people: "People",
  projects: "Projects",
  publications: "Publications",
  news: "News",
};

// --- config -------------------------------------------------------------------
/**
 * Normalize `tabs` config. Each dataset is a tab name, or a list of tab names /
 * `{ "name": "...", "columns": { "<sheet header>": "<canonical header>" }, "optional": true }`.
 * `optional` tabs are skipped (instead of failing the dataset) when missing.
 */
function datasetTabs(spec) {
  const list = Array.isArray(spec) ? spec : [spec];
  return list.map((t) =>
    typeof t === "string" ? { name: t, columns: {} } : { columns: {}, ...t },
  );
}

/** Rename a row's headers per a tab's `columns` map (unmapped headers pass through). */
function applyColumns(rows, columns) {
  return rows.map((r) => {
    const out = {};
    for (const [h, v] of Object.entries(r)) out[columns[h] ?? h] = v;
    return out;
  });
}

// --- fetching -----------------------------------------------------------------
// Google's gviz CSV endpoint (tqx=out:csv&sheet=<name>) can serve a stale cached
// response for a few minutes right after an edit, and drops cells whose type
// differs from the rest of their column. The /export?format=csv&gid=<id>
// endpoint reliably reflects the latest content, but needs a numeric gid rather
// than a tab name. We discover name->gid by scraping the public htmlview page
// (which lists every tab's gid), then fetch export by gid. If that discovery
// fails for any reason, fall back to the gviz-by-name endpoint.
async function fetchTabGids(spreadsheetId) {
  const res = await fetch(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/htmlview`);
  if (!res.ok) throw new Error(`htmlview HTTP ${res.status}`);
  const html = await res.text();
  const gids = {};
  const re = /items\.push\(\{name:\s*"((?:[^"\\]|\\.)*)"[^}]*?gid:\s*"(\d+)"/g;
  let m;
  while ((m = re.exec(html))) {
    gids[m[1].replace(/\\"/g, '"')] = m[2];
  }
  return gids;
}

async function fetchCsv(spreadsheetId, tabName, gidByName) {
  const gid = gidByName?.[tabName];
  if (gid != null) {
    const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`;
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (res.ok) return res.text();
    } catch {
      // fall through to the gviz fallback below
    }
  } else if (Object.keys(gidByName ?? {}).length) {
    // Discovery worked but this tab name is not among the sheet's tabs — usually a
    // rename. gviz may still answer from a stale cache under the OLD name, which
    // silently deploys outdated data, so make the mismatch loud.
    throw new Error(
      `tab "${tabName}" not found in the spreadsheet (tabs: ${Object.keys(gidByName)
        .map((n) => `"${n}"`)
        .join(", ")}). Update scripts/sheets.config.json if the tab was renamed.`,
    );
  }
  // headers=1: without it gviz guesses the header row count and can glue the
  // first data row onto the headers.
  const url =
    `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&headers=1` +
    `&sheet=${encodeURIComponent(tabName)}`;
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for tab "${tabName}"`);
  return res.text();
}

/** Fetch every tab of a dataset, map its columns, and concatenate the rows. */
async function loadDatasetRows(key, tabs, spreadsheetId, gidByName) {
  const all = [];
  const headers = new Set();
  for (const { name, columns, optional } of tabs) {
    // An optional tab (e.g. a form whose response tab isn't connected yet) is
    // skipped only when tab discovery worked and confirms it doesn't exist. If
    // discovery failed we can't tell, and the gviz fallback answers an unknown
    // tab name with the FIRST tab's data, so fail the dataset instead (its
    // previous seed is kept rather than publishing it without the form rows).
    if (optional && gidByName?.[name] == null) {
      if (!Object.keys(gidByName ?? {}).length)
        throw new Error(`could not check whether optional tab "${name}" exists`);
      console.log(`[sync] ${key}: optional tab "${name}" not found — skipped.`);
      continue;
    }
    const rows = parseCSV(await fetchCsv(spreadsheetId, name, gidByName));
    const tabHeaders = new Set(rows.length ? Object.keys(rows[0]) : []);
    for (const h of Object.keys(columns)) {
      if (!tabHeaders.has(h))
        warn(
          key,
          `"${name}" 탭에 "${h}" 열이 없습니다. 폼 질문 제목을 바꿨다면 scripts/sheets.config.json도 같이 고쳐야 합니다.`,
        );
    }
    const mapped = applyColumns(rows, columns);
    if (mapped.length) Object.keys(mapped[0]).forEach((h) => headers.add(h));
    all.push(...mapped);
  }
  const missing = REQUIRED_HEADERS[key].filter((h) => !headers.has(h));
  if (missing.length)
    throw new Error(`no ${missing.map((h) => `"${h}"`).join(", ")} column in any tab`);
  return all;
}

async function main() {
  const config = JSON.parse(readFileSync(resolve(root, "scripts/sheets.config.json"), "utf8"));
  const spreadsheetId = clean(config.spreadsheetId);
  if (!spreadsheetId) {
    console.log(
      "[sync] No spreadsheetId configured in scripts/sheets.config.json — keeping existing seeds.",
    );
    return;
  }
  let gidByName = {};
  try {
    gidByName = await fetchTabGids(spreadsheetId);
  } catch (err) {
    console.warn(
      `[sync] could not discover tab gids (${err.message}) — falling back to gviz by name.`,
    );
  }

  let anyChange = false;
  const finalData = {};
  const counts = {};
  for (const [key, spec] of Object.entries(config.tabs)) {
    const outPath = resolve(genDir, `${key}.json`);
    const prev = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    const tabs = datasetTabs(spec);
    try {
      if (!TRANSFORMS[key]) throw new Error(`unknown dataset "${key}"`);
      const rows = await loadDatasetRows(key, tabs, spreadsheetId, gidByName);
      const data = await TRANSFORMS[key](rows);
      if (!data.length)
        throw new Error(`tabs ${tabs.map((t) => `"${t.name}"`).join(", ")} produced 0 rows`);
      const next = JSON.stringify(data, null, 2) + "\n";
      if (next !== prev) {
        writeFileSync(outPath, next, "utf8");
        anyChange = true;
      }
      finalData[key] = data;
      counts[key] = data.length;
      console.log(
        `[sync] ${key}: ${data.length} rows from ${tabs.map((t) => `"${t.name}"`).join(" + ")}` +
          (next !== prev ? " (updated)" : " (unchanged)"),
      );
    } catch (err) {
      warn(key, `시트를 읽지 못해 이 데이터는 직전 내용을 그대로 씁니다 (${err.message}).`);
      if (prev) finalData[key] = JSON.parse(prev);
    }
  }
  if (resolveRelatedPubs(finalData) && finalData.projects) {
    const outPath = resolve(genDir, "projects.json");
    writeFileSync(outPath, JSON.stringify(finalData.projects, null, 2) + "\n", "utf8");
    anyChange = true;
  }

  writeFileSync(
    REPORT_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        datasets: Object.keys(config.tabs).map((key) => ({
          name: DATASET_KO[key] ?? key,
          ok: key in counts,
          rows: counts[key] ?? (finalData[key] ?? []).length,
        })),
        warnings: warnings.map(({ dataset, message }) => ({
          dataset: DATASET_KO[dataset] ?? dataset,
          message,
        })),
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  for (const { dataset, message } of warnings) {
    // `::warning::` lines become annotations on the GitHub Actions run summary.
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Sheet ${dataset}::${message}`);
    else console.warn(`[sync] ⚠ ${dataset}: ${message}`);
  }
  console.log(
    (anyChange ? "[sync] done (some files updated)" : "[sync] done (no changes)") +
      (warnings.length ? `, ${warnings.length} warning(s).` : "."),
  );
}

// Only run the CLI when executed directly (not when imported for testing).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export {
  parseCSV,
  parseTimestamp,
  parseSemester,
  normalizeDate,
  applyColumns,
  datasetTabs,
  transformPeople,
  transformProjects,
  transformPublications,
  transformNews,
  warnings,
};
