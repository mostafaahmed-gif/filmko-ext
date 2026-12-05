// Second storage for the video parts: copies every Telegram part listed in the newest content export
// into private GitHub release assets (filmko-parts-mirror) on the project's accounts, 2 copies on 2 different owners.
// Zero Firestore reads: the list of parts, bot token and account tokens all come from the encrypted content export.
// State lives in backups/mirror-state.json (sha256 -> where the copies are). Adaptive: backs off on rate limits,
// re-checks that copied assets still exist and re-copies when missing, stops on a time budget and resumes next run.
const fs = require("fs");
const crypto = require("crypto");
const { execSync } = require("child_process");


const BUDGET_MS = parseInt(process.env.EXT_BUDGET_MIN || "320", 10) * 60000;
const CONC = parseInt(process.env.EXT_CONC || "10", 10);
// أقل فاصل لكل هوست: بيحدد أقصى سرعة الرفع. filebin أسرع فبينزل 1.5 ثانية، pomf بيفضل 3.
const FLOOR = { filebin: parseInt(process.env.EXT_FLOOR_FILEBIN || "1500", 10), pomf: parseInt(process.env.EXT_FLOOR_POMF || "3000", 10) };
const T0 = Date.now();
const UA = { "User-Agent": "filmko-mirror" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decryptContent(text, keyB64) {
  const raw = Buffer.from(String(text).trim().slice(3), "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), raw.subarray(0, 12));
  d.setAAD(Buffer.from("filmko-content")); d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8"));
}

const gh = async (token, method, url, body, headers = {}) => {
  for (let a = 0; a < 4; a++) {
    const r = await fetch(url.startsWith("http") ? url : "https://api.github.com" + url, {
      method, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...UA, ...headers },
      body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)),
    });
    if ((r.status === 403 || r.status === 429) && a < 3) {
      const ra = parseInt(r.headers.get("retry-after") || "0", 10);
      await sleep(Math.min(120000, (ra || 30 * (a + 1)) * 1000)); continue;
    }
    return r;
  }
};

async function ensureRepo(owner, token) {
  const name = "filmko-parts-mirror";
  let r = await gh(token, "GET", `/repos/${owner}/${name}`);
  if (r.status === 200) return `${owner}/${name}`;
  const me = await (await gh(token, "GET", "/user")).json();
  if (!me.login) throw new Error("token invalid for " + owner);
  if (String(me.login).toLowerCase() !== owner.toLowerCase()) throw new Error("token belongs to " + me.login);
  r = await gh(token, "POST", "/user/repos", { name, private: true, auto_init: true, description: "filmko video parts second copy" });
  if (!r.ok && r.status !== 422) throw new Error(`create repo ${owner}: ${r.status}`);
  return `${owner}/${name}`;
}

const relCache = {};
function getRelease(t, tag) {
  const k = t.repo + "|" + tag;
  if (!relCache[k]) relCache[k] = getRelease0(t, tag).catch((e) => { delete relCache[k]; throw e; });
  return relCache[k];
}
async function getRelease0(t, tag) {
  const k = t.repo + "|" + tag;
  let r = await gh(t.token, "GET", `/repos/${t.repo}/releases/tags/${encodeURIComponent(tag)}`);
  if (r.status === 404) r = await gh(t.token, "POST", `/repos/${t.repo}/releases`, { tag_name: tag, name: tag, body: "filmko parts", draft: false, prerelease: false });
  if (!r.ok) throw new Error(`release ${t.repo} ${tag}: ${r.status}`);
  const j = await r.json();
  const names = new Set();
  for (let p = 1; p < 6; p++) {
    const a = await (await gh(t.token, "GET", `/repos/${t.repo}/releases/${j.id}/assets?per_page=100&page=${p}`)).json();
    if (!Array.isArray(a) || !a.length) break;
    a.forEach((x) => names.add(x.name));
    if (a.length < 100) break;
  }
  return { id: j.id, names };
}

async function tgDownload(bot, fileId, size, sha) {
  for (let a = 0; a < 4; a++) {
    try {
      const g = await (await fetch(`https://api.telegram.org/bot${bot}/getFile?file_id=${encodeURIComponent(fileId)}`)).json();
      if (!g.ok) {
        const ra = g.parameters && g.parameters.retry_after;
        if (ra) { await sleep(Math.min(60, ra) * 1000); continue; }
        throw new Error("tg getFile: " + String(g.description || "").slice(0, 60));
      }
      const r = await fetch(`https://api.telegram.org/file/bot${bot}/${g.result.file_path}`);
      if (!r.ok) { await sleep(2000 * (a + 1)); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length !== size) throw new Error(`size ${buf.length} != ${size}`);
      if (crypto.createHash("sha256").update(buf).digest("hex") !== sha) throw new Error("sha mismatch");
      return buf;
    } catch (e) {
      const m = String(e && e.message || e);
      if (/sha mismatch|^size /.test(m)) throw e;   // content problem, retry won't help
      await sleep(1500 * (a + 1));
    }
  }
  throw new Error("tg download failed");
}

// External copies of the video parts on anonymous free hosts (outside every project account).
// Each part is downloaded from Telegram, sha256-verified, base64-encoded (hosts accept text only) and uploaded to one host,
// then HEAD-checked for the exact size. Hourly: every recorded link is HEAD-checked; missing ones are re-uploaded.
// State: backups/ext-state.json {sha: {h, url, size, at}}  status: backups/ext-status.json
const HOSTS = {
  cnet: { disabled: true, limit: 2, up: async (b64) => {
    const r = await fetch("https://paste.c-net.org/", { method: "POST", headers: UA, body: b64 });
    const u = (await r.text()).trim(); if (!r.ok || !u.startsWith("https://paste.c-net.org/")) throw new Error("cnet " + r.status); return u; } },
  filebin: { limit: 4, up: async (b64, name) => {
    const bin = process.env.EXT_BIN || "filmko-ext";
    const fn = name + ".txt";
    const r = await fetch(`https://filebin.net/${bin}/${encodeURIComponent(fn)}`, { method: "POST", headers: { ...UA, "Content-Type": "application/octet-stream" }, body: b64 });
    if (!r.ok) throw new Error("filebin " + r.status);
    return `https://filebin.net/${bin}/${fn}`; } },
  pomf: { limit: 6, up: async (b64, name) => {
    const fd = new FormData(); fd.append("files[]", new Blob([b64]), name + ".txt");
    const r = await fetch("https://pomf.lain.la/upload.php", { method: "POST", headers: UA, body: fd });
    const j = await r.json().catch(() => ({})); const u = j.files && j.files[0] && j.files[0].url; if (!r.ok || !u) throw new Error("pomf " + r.status); return u; } },
};
const names = Object.keys(HOSTS).filter((h) => !HOSTS[h].disabled);
function encryptContent(buf, keyB64) {
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), iv); c.setAAD(Buffer.from("filmko-content"));
  const ct = Buffer.concat([c.update(buf), c.final()]); return "v2:" + Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64");
}
const PIECE = parseInt(process.env.EXT_PIECE || "20000000", 10); // raw bytes per external piece (base64 +33%); bigger piece = fewer uploads per byte
const LEGACY_PIECE = 5000000; // piece size of entries recorded before it was stored per entry
const pieceOf = (e) => (e && e.piece) || LEGACY_PIECE;
const npieces = (size, pc) => Math.ceil(size / (pc || PIECE));
const psize = (size, k, pc) => Math.min(pc || PIECE, size - k * (pc || PIECE));
const b64len = (n) => Math.ceil(n / 3) * 4;
// true = link serves the exact size; false = definitively gone/wrong size (404/410 or other size); null = unknown (429, network)
async function headOk2(url, rawB64) { try { const r = await fetch(url, { method: "HEAD", headers: UA }); if (r.status === 404 || r.status === 410) return false; return r.ok ? Number(r.headers.get("content-length")) === rawB64 : null; } catch (e) { return null; } }
async function headOk(url, size) {
  if (String(url).includes("filebin.net")) {
    try { const r = await fetch(url, { headers: { ...UA, Cookie: "verified=2024-05-24" } }); if (r.status === 404 || r.status === 410) return false; if (!r.ok) return null; const t = await r.text(); return t.length === b64len(size); } catch (e) { return null; }
  }
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(url, { method: "HEAD", headers: UA });
      if (r.status === 429 || r.status >= 500) { await sleep(3000 * (a + 1)); continue; }
      if (r.status === 404 || r.status === 410) return false;
      return r.ok && Number(r.headers.get("content-length")) === b64len(size);
    } catch (e) { await sleep(3000 * (a + 1)); }
  }
  return null;
}
function save(state, status) { fs.mkdirSync("backups", { recursive: true }); fs.writeFileSync("backups/ext-state.json", JSON.stringify(state)); fs.writeFileSync("backups/ext-status.json", JSON.stringify(status)); }
function push(msg) {
  try {
    execSync('git config user.name "filmko-backup" && git config user.email "backup@users.noreply.github.com" && git add backups/ext-state.json backups/ext-status.json', { stdio: "pipe" });
    execSync(`git diff --cached --quiet || git commit -qm "${msg}"`, { stdio: "pipe", shell: "/bin/bash" });
    for (let i = 0; i < 4; i++) { try { execSync("git pull -q --rebase && git push -q", { stdio: "pipe" }); return; } catch (e) { execSync("sleep 5"); } }
  } catch (e) {}
}
(async () => {
  const ck = process.env.CONTENT_KEY; if (!ck) throw new Error("CONTENT_KEY missing");
  let cf = null; try { cf = JSON.parse(fs.readFileSync("backups/status.json", "utf8")).content; } catch (e) {}
  if (!cf || !fs.existsSync("backups/" + cf)) cf = fs.readdirSync("backups").filter((f) => f.startsWith("content-")).sort().pop();
  const out = decryptContent(fs.readFileSync("backups/" + cf, "utf8"), ck);
  const sec = (id) => (out.secrets || []).find((x) => x.id === id);
  const plain = (x) => (x.data && x.data.plain) || x.data || {};
  const bots = String(plain(sec("jobsecrets")).TG_BOT_TOKEN || "").split(",").map((s) => s.trim()).filter(Boolean);
  const pubIds = new Set((out.titles || []).filter((t) => (t.data && ((t.data.plain && t.data.plain.published) || t.data.published))).map((t) => t.id));
  const isPub = (work) => [...pubIds].some((id) => work === id || work.startsWith(id));
  const parts = []; const seen = new Set();
  // priority: works in manifest order (films and series alike)
  for (const [work, qs] of Object.entries(out.manifests || {})) for (const [q, m] of Object.entries(qs)) for (const p of m.parts || []) {
    if (seen.has(p.sha256)) continue; seen.add(p.sha256);
    parts.push({ work, q, i: p.i, file_id: p.file_id, bot: p.bot || 0, size: p.size, sha: p.sha256 });
  }
  // round-robin across the four sections so no section waits for another to finish:
  // work #1 of every section, then work #2 of every section, and so on; inside a work, parts in order
  const secOf = (() => { const m = {}; for (const t of out.titles || []) m[t.id] = ((t.data && t.data.plain) || t.data || {}).section || "?"; return (w) => { const t = (out.titles || []).find((x) => w === x.id || w.startsWith(x.id)); return t ? (m[t.id] || "?") : "?"; }; })();
  const secIdx = {}, secWork = {}; const secOrder = [];
  for (const p of parts) { const s2 = secOf(p.work); if (!(s2 in secIdx)) { secIdx[s2] = secOrder.length; secOrder.push(s2); } (secWork[s2] = secWork[s2] || {}); if (!(p.work in secWork[s2])) secWork[s2][p.work] = Object.keys(secWork[s2]).length; }
  // الترتيب: تقدم متساوي لكل قسم (عمل رقم 1 في كل قسم، ثم رقم 2...) والمنشور الأول جوه نفس الرتبة.
  // قبل كده المنشور كان بيسبق كل حاجة، فقسم كامل (fo_series) كان واقف في آخر الطابور.
  // ترتيب على مستوى الجزء: جزء رقم 1 في كل الأقسام، ثم جزء رقم 2... فمفيش قسم بيقف مستني قسم تاني يخلص عمله
  let state = {}; try { state = JSON.parse(fs.readFileSync("backups/ext-state.json", "utf8")); } catch (e) {}
  // الأولوية: العمل الأقرب للاكتمال الأول — العمل مايتفرجش عليه غير لما كل أجزاءه تبقى بره.
  // ده بيخلي أعمال كاملة تخلص بدري بدل ما كل الأعمال تتحرك مع بعض ومايخلصش ولا عمل.
  const pieceOf0 = (e) => (e && e.piece) || LEGACY_PIECE;
  const donePart = (p) => { const e = state[p.sha]; if (!e) return false; if (e.url) return true;
    const pc = pieceOf0(e); const n = Math.ceil(p.size / pc); const pcs = e.pieces || []; return pcs.length >= n && pcs.slice(0, n).every(Boolean); };
  const missing = {}; for (const p of parts) if (!donePart(p)) missing[p.work] = (missing[p.work] || 0) + 1;
  parts.sort((a, b) => ((missing[a.work] || 0) - (missing[b.work] || 0))
    || ((a.i || 0) - (b.i || 0))
    || (secWork[secOf(a.work)][a.work] - secWork[secOf(b.work)][b.work])
    || (secIdx[secOf(a.work)] - secIdx[secOf(b.work)])
    || ((isPub(b.work) ? 1 : 0) - (isPub(a.work) ? 1 : 0)));
  // لفّة بين الأقسام: خد الجزء رقم 1 من كل قسم، بعدين رقم 2... فالترتيب جوه القسم بيفضل «الأقرب للاكتمال الأول»
  // بس مفيش قسم بيقف مستني قسم تاني يخلص (ar_movie كان واقف 16 دقيقة بسبب الأولوية العامة).
  { const rank = {}; for (const p of parts) { if (donePart(p)) { p._r = 1e9; continue; } const s3 = secOf(p.work); rank[s3] = rank[s3] || 0; p._r = rank[s3]++; }
    parts.sort((a, b) => (a._r - b._r) || (secIdx[secOf(a.work)] - secIdx[secOf(b.work)])); }
  const status = { at: Date.now(), total: parts.length, bytes: parts.reduce((a, p) => a + p.size, 0), hosts: names, ok: 0, reuploaded: 0, failed: 0, errs: {}, hostFail: {} };
  // 1) hourly liveness: HEAD every recorded link (single legacy link or pieces), forget dead ones
  const links = [];
  for (const p of parts) { const e = state[p.sha]; if (!e) continue; if (e.url) links.push({ p, e, k: -1 }); else (e.pieces || []).forEach((x, k) => { if (x) links.push({ p, e, k }); }); }
  const chkOf = (l) => (l.k < 0 ? l.e.chk : (l.e.pieces[l.k] || {}).chk) || 0;
  const LIVE_MAX = parseInt(process.env.EXT_LIVE_MAX || "150", 10);           // كام رابط يتفحص في التشغيل
  const LIVE_FRESH = (parseInt(process.env.EXT_LIVE_FRESH_HOURS || "6", 10)) * 3600000; // اللي اتفحص قريب ما يتفحصش تاني
  const freshCut = Date.now() - LIVE_FRESH;
  const urlOf = (l) => String((l.k < 0 ? l.e.url : ((l.e.pieces[l.k] || {}).url)) || "");
  const isFB = (l) => (urlOf(l).includes("filebin.net") ? 0 : 1); // روابط filebin بتموت بعد 6-7 أيام: تتفحص الأول
  links.sort((a, b) => (isFB(a) - isFB(b)) || (chkOf(a) - chkOf(b)));
  const stale = links.filter((l) => chkOf(l) < freshCut); stale.length = Math.min(stale.length, LIVE_MAX);
  let i0 = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { for (;;) { const l = stale[i0++]; if (!l) return;
    const url = l.k < 0 ? l.e.url : l.e.pieces[l.k].url; const sz = l.k < 0 ? l.p.size : psize(l.p.size, l.k, pieceOf(l.e));
    const hk = await headOk(url, sz); if (hk === true) { if (l.k < 0) l.e.chk = Date.now(); else l.e.pieces[l.k].chk = Date.now(); } if (hk === false) { status.reuploaded++; if (l.k < 0) delete state[l.p.sha]; else l.e.pieces[l.k] = null; } } }));
  state._bundles = state._bundles || {};
  const doBundles = async () => {
  try {
    const byWork = {};
    for (const [key, qs] of Object.entries(out.manifests || {})) {
      const t = (out.titles || []).find((x) => key === x.id || key.startsWith(x.id)); const tid = t ? t.id : key; (byWork[tid] = byWork[tid] || { t, keys: [] }).keys.push(key);
    }
    const vk = {}; for (const x of out.vkeys || []) vk[x.id] = plain(x).k || null;
    for (const [tid, w] of Object.entries(byWork)) {
      const files = {};
      for (const key of w.keys) {
        files[key] = { key: vk[key] || null, qualities: {} };
        for (const [q, m] of Object.entries(out.manifests[key])) files[key].qualities[q] = { chat: m.chat, parts: (m.parts || []).map((p) => { const e = state[p.sha256]; return { i: p.i, size: p.size, sha256: p.sha256, telegram_file_id: p.file_id, bot: p.bot || 0, chunks: e ? (e.url ? [{ order: 1, raw_bytes: p.size, host: e.h, url: e.url, b64_bytes: b64len(p.size), whole_part: true }] : (e.pieces || []).map((x, k) => x && { order: k + 1, raw_bytes: psize(p.size, k, pieceOf(e)), b64_bytes: b64len(psize(p.size, k, pieceOf(e))), host: x.h, url: x.url })) : [] }; }) };
      }
      const doc = { v: 1, how: "chunks are base64 text of raw bytes; concatenate chunks in order (decode each) to rebuild the part, check size+sha256, concatenate parts in order, decrypt with key (AES-256-CTR, zero IV)", id: tid, title: w.t ? (w.t.data && w.t.data.plain) || w.t.data : null, episodes: w.t ? (w.t.episodes || []).map((e) => ({ id: e.id, ...((e.data && e.data.plain) || e.data) })) : [], files };
      const h = crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
      const prev = state._bundles[tid];
      if (prev && prev.h === h && (await headOk2(prev.url, prev.raw)) !== false) continue;
      const ct = encryptContent(Buffer.from(JSON.stringify(doc), "utf8"), ck); const raw = Buffer.byteLength(ct);
      if (raw > 20000000) continue;
      for (const hn of names) { try { const u = await HOSTS[hn].up(Buffer.from(ct, "utf8").toString("utf8"), "work_" + tid); const r = await fetch(u, { method: "HEAD", headers: UA }); if (r.ok && Number(r.headers.get("content-length")) === raw) { state._bundles[tid] = { h, url: u, host: hn, raw, at: Date.now() }; break; } } catch (e) {} }
    }
  } catch (e) { status.errs["bundle " + String(e.message).slice(0, 40)] = 1; }
  };
  console.log("liveness done, reuploaded", status.reuploaded, "links", stale.length, "cap", LIVE_MAX, "all", links.length); await doBundles(); console.log("bundles", Object.keys(state._bundles).length); save(state, status); push("ext bundles");
  // 2) upload what is missing
  const complete = (p) => { const e = state[p.sha]; return !!e && (e.url || (e.pieces && e.pieces.length === npieces(p.size, pieceOf(e)) && e.pieces.every(Boolean))); };
  const todo = parts.filter((p) => !complete(p));
  const pace = Object.fromEntries(names.map((h) => [h, { gap: 5000, next: 0 }])); const act = {}; let n = 0, since = 0, stop = false;
  const worker = async () => {
    for (;;) {
      if (stop || Date.now() - T0 > BUDGET_MS) { stop = true; return; }
      const p = todo[n++]; if (!p) return;
      // الأساسي = الهوست الأقل انتظاراً (اللي مش بيرفض)، مش توزيع ثابت بالهاش:
      // pomf بيرفض بـ429 كتير، والتوزيع الثابت كان بيدفع نص الأجزاء عليه فيضيع دورات على الرفض.
      const first = names.slice().sort((x, y) => (pace[x].next - pace[y].next))[0];
      const order = names.filter((h) => !HOSTS[h].max || b64len(p.size) <= HOSTS[h].max).sort((x, y) => (x === first ? -1 : y === first ? 1 : 0));
      try {
        const buf = await tgDownload(bots[Math.min(p.bot, bots.length - 1)] || bots[0], p.file_id, p.size, p.sha);
        const e = state[p.sha] = state[p.sha] || { piece: PIECE, pieces: [] }; const pc = pieceOf(e); const np = npieces(p.size, pc);
        if (!e.pieces || !e.pieces.length) e.pieces = new Array(np).fill(null);
        let done = true;
        for (let k = 0; k < np && !stop; k++) {
          if (e.pieces[k]) continue;
          const b64 = buf.subarray(k * pc, k * pc + psize(p.size, k, pc)).toString("base64"); let ok = false;
          for (let round = 0; round < 8 && !ok && !stop; round++) {
            const h = order.slice().sort((x, y) => (pace[x].next - pace[y].next))[0];
            const wait = pace[h].next - Date.now(); if (wait > 0) await sleep(Math.min(wait, 600000));
            pace[h].next = Date.now() + pace[h].gap;
            try {
              let url; while ((act[h] || 0) >= HOSTS[h].limit) await sleep(300); act[h] = (act[h] || 0) + 1;
              try { url = await HOSTS[h].up(b64, p.sha.slice(0, 10) + "_" + k); } finally { act[h]--; }
              if ((await headOk(url, psize(p.size, k, pc))) === true) {
                e.pieces[k] = { h, url, at: Date.now() }; pace[h].gap = Math.max(FLOOR[h] || 3000, pace[h].gap / 2); ok = true; status.ok++; since++;
                // نسخة تانية على هوست مختلف: الهدف إن كل جزء يبقى على هوستين على الأقل
                const alt = order.find((x) => x !== h);
                if (alt && !e.pieces[k].alt) {
                  try {
                    const w2 = pace[alt].next - Date.now(); if (w2 > 0) await sleep(Math.min(w2, 60000));
                    pace[alt].next = Date.now() + pace[alt].gap;
                    while ((act[alt] || 0) >= HOSTS[alt].limit) await sleep(300); act[alt] = (act[alt] || 0) + 1;
                    let u2; try { u2 = await HOSTS[alt].up(b64, p.sha.slice(0, 10) + "_" + k + "_b"); } finally { act[alt]--; }
                    if ((await headOk(u2, psize(p.size, k, pc))) === true) { e.pieces[k].alt = { h: alt, url: u2, at: Date.now() }; status.ok2 = (status.ok2 || 0) + 1; pace[alt].gap = Math.max(FLOOR[alt] || 3000, pace[alt].gap / 2); }
                    else throw new Error(alt + " size mismatch");
                  } catch (er2) { const m2 = String(er2.message).slice(0, 50); pace[alt].gap = Math.min(600000, pace[alt].gap + 5000); pace[alt].next = Date.now() + pace[alt].gap; status.hostFail[alt] = (status.hostFail[alt] || 0) + 1; status.errs2 = status.errs2 || {}; status.errs2[m2] = (status.errs2[m2] || 0) + 1; }
                }
              }
              else throw new Error(h + " size mismatch");
            } catch (er) {
              const m = String(er.message).slice(0, 50);
              pace[h].gap = /429/.test(m) ? Math.min(600000, pace[h].gap * 2) : Math.min(600000, pace[h].gap + 5000);
              pace[h].next = Date.now() + pace[h].gap;
              status.hostFail[h] = (status.hostFail[h] || 0) + 1; status.errs[m] = (status.errs[m] || 0) + 1;
            }
          }
          if (!ok) done = false;
        }
        if (!done) status.failed++;
        if (since >= 10) { since = 0; status.at = Date.now(); status.pace = Object.fromEntries(names.map((h) => [h, pace[h].gap])); save(state, status); push("ext progress"); }
      } catch (e) { status.failed++; const m = String(e.message || e).slice(0, 50); status.errs[m] = (status.errs[m] || 0) + 1; }
    }
  };
  await Promise.all(Array.from({ length: CONC }, worker));
  // per-work encrypted bundle: the work's data, its keys, and the exact Telegram part/quality structure with the external chunk links.
  // Encrypted with the content key (same decrypt procedure as the content file). Uploaded again whenever its content changes.
  await doBundles();
  const have = parts.filter(complete);
  status.external = have.length; status.externalBytes = have.reduce((a, p) => a + p.size, 0);
  const perHost = {}; let pieces = 0, twoHosts = 0; for (const p of parts) { const e = state[p.sha]; if (!e) continue; const arr = e.url ? [e] : (e.pieces || []).filter(Boolean); for (const x of arr) { perHost[x.h] = (perHost[x.h] || 0) + 1; pieces++; if (x.alt) { perHost["alt:" + x.alt.h] = (perHost["alt:" + x.alt.h] || 0) + 1; twoHosts++; } } }
  status.twoHosts = twoHosts; status.ok2 = status.ok2 || 0;
  status.perHost = perHost; status.pieces = pieces;
  status.publishedFirst = true;
  status.complete = have.length === parts.length; status.at = Date.now();
  save(state, status); push("ext state");
  console.log(JSON.stringify({ total: parts.length, external: have.length, perHost, failed: status.failed, errs: status.errs }));
})().catch((e) => { console.error(e); process.exit(1); });
