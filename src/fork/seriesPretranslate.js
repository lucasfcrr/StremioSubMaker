'use strict';
/**
 * Fork (lucasbay): series pre-translation + per-series glossary.
 *
 * When the user translates an episode that has no Portuguese subtitle, the next
 * NEXT_EPISODES episodes are translated in the background, one at a time, from the
 * same provider and the closest release name, so the style stays consistent. After
 * every finished translation a short glossary (names, places, terms, forms of
 * address) is extracted with Gemini and fed to the next episodes' prompts.
 * Finished translations show up in the subtitle list as a ready "PT-BR · IA ✓" entry.
 */
const fs = require('fs');
const path = require('path');
const { LRUCache } = require('lru-cache');
const log = require('../utils/logger');
const { DEFAULT_TRANSLATION_PROMPT } = require('../services/gemini');
const forkUsage = require('./usageMeter');

const NEXT_EPISODES = Math.max(0, parseInt(process.env.FORK_PRETRANSLATE_NEXT, 10) || 2);
const MAX_PER_DAY = Math.max(1, parseInt(process.env.FORK_PRETRANSLATE_MAX_PER_DAY, 10) || 20);
const WAIT_FOR_CACHE_MS = 20 * 60 * 1000;
const GLOSSARY_MAX_TERMS = 80;
const GLOSSARY_MODEL = process.env.FORK_GLOSSARY_MODEL || 'gemini-flash-lite-latest';
const STORE_PATH = process.env.FORK_SERIES_STORE || path.join(__dirname, '..', '..', 'data', 'fork-series.json');

// ---------- persistent state (ready translations + glossaries) ----------
let state = { ready: {}, glossary: {}, daily: { day: '', count: 0 } };
try {
  state = { ...state, ...JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) };
} catch (_) { /* first run */ }
let saveTimer = null;
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.promises.writeFile(STORE_PATH, JSON.stringify(state)).catch(e => log.warn(() => `[ForkSeries] save failed: ${e.message}`));
  }, 2000);
}

// ---------- in-memory knowledge from subtitle searches ----------
const sourceInfo = new LRUCache({ max: 20000, ttl: 24 * 60 * 60 * 1000 }); // hash|fileId -> {videoId, provider, name}
const episodeInfo = new LRUCache({ max: 2000, ttl: 6 * 60 * 60 * 1000 }); // hash|videoId -> {hasTarget, sourceFileIds}
const triggered = new LRUCache({ max: 2000, ttl: 30 * 60 * 1000 });
const queued = new LRUCache({ max: 2000, ttl: 6 * 60 * 60 * 1000 });
const chains = new Map(); // hash -> Promise (one background translation at a time per user)

const hashOf = (config) => String(config?.__configHash || config?.userHash || 'default');

function parseSeriesId(videoId) {
  const m = /^(tt\d+):(\d+):(\d+)$/.exec(String(videoId || ''));
  return m ? { imdb: m[1], season: Number(m[2]), episode: Number(m[3]) } : null;
}

const PT_CODES = new Set(['pob', 'por', 'pt', 'pt-br', 'ptbr', 'pt-pt']);
function isTargetLike(code, targetLanguages = []) {
  const c = String(code || '').toLowerCase();
  if (targetLanguages.some(t => String(t).toLowerCase() === c)) return true;
  const wantsPt = targetLanguages.some(t => PT_CODES.has(String(t).toLowerCase()));
  return wantsPt && PT_CODES.has(c);
}

/** Called by the subtitle handler for every search. */
function rememberEpisode(config, videoId, { foundSubtitles = [], sourceSubtitles = [] } = {}) {
  try {
    const hash = hashOf(config);
    const hasTarget = foundSubtitles.some(s => isTargetLike(s?.languageCode, config?.targetLanguages || []));
    const ids = [];
    for (const s of sourceSubtitles) {
      if (!s?.fileId) continue;
      ids.push(s.fileId);
      sourceInfo.set(`${hash}|${s.fileId}`, {
        videoId,
        provider: String(s.provider || String(s.fileId).split('_')[0] || '').toLowerCase(),
        name: String(s.name || s.originalFilename || '')
      });
    }
    episodeInfo.set(`${hash}|${videoId}`, { hasTarget, sourceFileIds: ids });
  } catch (e) {
    log.debug(() => `[ForkSeries] rememberEpisode failed: ${e.message}`);
  }
}

function rememberSourceVideo(config, fileId, videoId) {
  if (!fileId || !videoId) return;
  const key = `${hashOf(config)}|${fileId}`;
  const cur = sourceInfo.get(key) || {};
  if (!cur.videoId) sourceInfo.set(key, { ...cur, videoId });
}

// ---------- ready translations ----------
const readyKey = (hash, videoId, lang) => `${hash}|${videoId}|${String(lang).toLowerCase()}`;
function getReady(config, videoId, lang) {
  return state.ready[readyKey(hashOf(config), videoId, lang)] || null;
}
const sourceMetaOf = (config, fileId) => {
  const m = sourceInfo.get(`${hashOf(config)}|${fileId}`) || {};
  return { provider: m.provider || '', name: m.name || '' };
};
function markReady(config, videoId, lang, fileId) {
  state.ready[readyKey(hashOf(config), videoId, lang)] = { fileId, at: Date.now(), ...sourceMetaOf(config, fileId) };
  persist();
}
/** Source chosen for an upcoming episode; listed (and auto-selected) before it is translated. */
function markPending(config, videoId, lang, fileId) {
  state.ready[readyKey(hashOf(config), videoId, lang)] = { fileId, at: Date.now(), pending: true, ...sourceMetaOf(config, fileId) };
  persist();
}
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Entries for the subtitle list: finished translations (✓) and ones planned for this episode. */
async function readyEntries(config, videoId, { hasCached, urlExtension = '.srt' } = {}) {
  const out = [];
  if (!parseSeriesId(videoId) && !/^tt\d+$/.test(String(videoId || ''))) return out;
  for (const lang of config?.targetLanguages || []) {
    const ready = getReady(config, videoId, lang);
    if (!ready) continue;
    let cached = false;
    try { cached = hasCached ? await hasCached(ready.fileId, lang, config) : false; } catch (_) { cached = false; }
    // Finished, or chosen for this episode and not translated yet (selecting it starts or joins the translation).
    if (!cached && !(ready.pending && Date.now() - ready.at < PENDING_TTL_MS)) continue;
    const label = `${lang === 'pob' ? 'PT-BR' : String(lang).toUpperCase()} · IA${cached ? ' ✓' : ''}`;
    out.push({
      id: `ready_${ready.fileId}_${lang}`,
      lang,
      label,
      url: `{{ADDON_URL}}/translate/${ready.fileId}/${lang}${urlExtension}?videoId=${encodeURIComponent(videoId)}`
    });
  }
  return out;
}

// ---------- release matching ----------
function releaseTokens(name) {
  return new Set(String(name || '').toLowerCase()
    .replace(/s\d{1,2}e\d{1,3}|\d{1,2}x\d{1,3}/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter(t => t && !/^\d+$/.test(t) && !['srt', 'ass', 'sub', 'eng', 'english', 'the', 'and'].includes(t)));
}
function releaseGroup(name) {
  const m = /-([a-z0-9]+)(?:\.[a-z0-9]{2,4})?\s*$/i.exec(String(name || '').trim());
  return m ? m[1].toLowerCase() : '';
}
function similarity(a, b) {
  const ta = releaseTokens(a), tb = releaseTokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  let score = inter / (ta.size + tb.size - inter);
  const ga = releaseGroup(a), gb = releaseGroup(b);
  if (ga && ga === gb) score += 0.5;
  return score;
}
function pickMatchingSource(original, candidates) {
  let best = null;
  for (const c of candidates) {
    const score = similarity(original?.name, c.name) + (c.provider && c.provider === original?.provider ? 1 : 0);
    if (!best || score > best.score) best = { ...c, score };
  }
  return best;
}

// ---------- glossary ----------
const glossaryKey = (imdb, lang) => `${imdb}|${String(lang).toLowerCase()}`;
function getGlossary(imdb, lang) {
  return state.glossary[glossaryKey(imdb, lang)]?.terms || [];
}

function styleGuide() {
  const m = /Style:\n([\s\S]*?)\nDo NOT include/.exec(DEFAULT_TRANSLATION_PROMPT || '');
  return m ? m[1].trim() : '';
}

/** Extra block appended to the batch prompts: PT-BR style guide + this series' glossary. */
function buildExtraInstructions(config, sourceFileId) {
  const parts = [];
  const style = styleGuide();
  if (style) parts.push(`STYLE GUIDE:\n${style}`);
  const meta = sourceInfo.get(`${hashOf(config)}|${sourceFileId}`);
  const series = parseSeriesId(meta?.videoId);
  if (series) {
    for (const lang of config?.targetLanguages || []) {
      const terms = getGlossary(series.imdb, lang);
      if (!terms.length) continue;
      const lines = terms.map(t => `- ${t.en} → ${t.pt}${t.note ? ` (${t.note})` : ''}`).join('\n');
      parts.push(`SERIES GLOSSARY (renderings used in earlier episodes; reuse them exactly for consistency):\n${lines}`);
      break;
    }
  }
  return parts.join('\n\n');
}

function parseCues(content) {
  const cues = [];
  for (const block of String(content || '').replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const ti = lines.findIndex(l => l.includes('-->'));
    if (ti < 0) continue;
    const text = lines.slice(ti + 1).join(' ').replace(/<[^>]+>|\{[^}]*\}/g, '').trim();
    if (text) cues.push({ time: lines[ti].trim(), text });
  }
  return cues;
}

/** Lines with mid-sentence capitalised words (names, places, titles) and their translations. */
function glossaryPairs(sourceContent, translatedContent, maxPairs = 220) {
  const src = parseCues(sourceContent);
  const dst = parseCues(translatedContent);
  const byTime = new Map(dst.map(c => [c.time, c.text]));
  const pairs = [];
  const freq = new Map();
  const candidatesOf = (text) => {
    const found = [];
    const re = /(?:^|[^.!?…\-]\s+)([A-Z][a-zA-Z'’-]{2,}(?:\s+[A-Z][a-zA-Z'’-]{2,})*)/g;
    let m;
    while ((m = re.exec(text))) found.push(m[1]);
    return found.filter(w => !/^(I|I'm|I'll|I've|I'd|Okay|OK|Mr|Mrs|Ms|Dr)$/.test(w));
  };
  src.forEach((c, i) => {
    const pt = byTime.get(c.time) || (src.length === dst.length ? dst[i]?.text : null);
    if (!pt) return;
    const cands = candidatesOf(c.text);
    for (const w of cands) freq.set(w, (freq.get(w) || 0) + 1);
    if (cands.length) pairs.push({ en: c.text, pt, cands });
  });
  const ranked = pairs
    .map(p => ({ ...p, score: p.cands.reduce((s, w) => s + (freq.get(w) || 0), 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxPairs);
  return ranked.map(p => `EN: ${p.en}\nPT: ${p.pt}`).join('\n');
}

async function callGeminiJson(apiKey, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GLOSSARY_MODEL}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json', maxOutputTokens: 4096 }
    }),
    signal: AbortSignal.timeout(90_000)
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = await res.json();
  forkUsage.record(GLOSSARY_MODEL, data?.usageMetadata, 'glossary');
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '[]';
  return JSON.parse(text);
}

async function updateGlossary(config, imdb, lang, sourceContent, translatedContent) {
  const apiKey = config?.geminiApiKey || (Array.isArray(config?.geminiApiKeys) && config.geminiApiKeys[0]) || process.env.GEMINI_API_KEY;
  if (!apiKey) return;
  const pairs = glossaryPairs(sourceContent, translatedContent);
  if (!pairs) return;
  const existing = getGlossary(imdb, lang);
  const prompt = `These are English subtitle lines from one episode of a TV series and the Brazilian Portuguese translation that was used.
Build a glossary so later episodes are translated consistently: character names and nicknames, places, organisations, ranks and titles, in-universe terms, recurring expressions, and (when clear) how main characters address each other (você / o senhor / a senhora).
Use the Portuguese rendering that appears in these translations. Skip ordinary words. At most 50 items.
${existing.length ? `Already in the glossary (do not repeat): ${existing.map(t => t.en).join(', ')}\n` : ''}Return a JSON array of objects: {"en": "...", "pt": "...", "note": "short note or empty"}.

${pairs}`;
  const items = await callGeminiJson(apiKey, prompt);
  if (!Array.isArray(items)) return;
  const merged = [...existing];
  const seen = new Set(existing.map(t => t.en.toLowerCase()));
  for (const it of items) {
    const en = String(it?.en || '').trim();
    const pt = String(it?.pt || '').trim();
    if (!en || !pt || seen.has(en.toLowerCase()) || en.length > 60 || pt.length > 60) continue;
    seen.add(en.toLowerCase());
    merged.push({ en, pt, note: String(it?.note || '').trim().slice(0, 60) });
  }
  state.glossary[glossaryKey(imdb, lang)] = { terms: merged.slice(0, GLOSSARY_MAX_TERMS), updatedAt: Date.now() };
  persist();
  log.warn(() => `[ForkSeries] Glossary ${imdb}/${lang}: ${merged.length} terms`);
}

/** Called by performTranslation after a translation is saved. Never throws. */
function onTranslationComplete({ config, sourceFileId, targetLanguage, sourceContent, translatedContent }) {
  try {
    const meta = sourceInfo.get(`${hashOf(config)}|${sourceFileId}`);
    if (!meta?.videoId) return;
    markReady(config, meta.videoId, targetLanguage, sourceFileId);
    const series = parseSeriesId(meta.videoId);
    if (series && typeof sourceContent === 'string' && typeof translatedContent === 'string') {
      updateGlossary(config, series.imdb, targetLanguage, sourceContent, translatedContent)
        .catch(e => log.warn(() => `[ForkSeries] glossary failed: ${e.message}`));
    }
  } catch (e) {
    log.warn(() => `[ForkSeries] onTranslationComplete failed: ${e.message}`);
  }
}

// ---------- scheduling ----------
function takeDailySlot() {
  const day = new Date().toISOString().slice(0, 10);
  if (state.daily.day !== day) state.daily = { day, count: 0 };
  if (state.daily.count >= MAX_PER_DAY) return false;
  state.daily.count++;
  persist();
  return true;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Called on every request of a translate URL. Cheap and idempotent.
 * deps.search(config, videoId) runs a subtitle search (fills episodeInfo).
 * deps.translate(config, fileId, lang, videoId) starts/joins a translation.
 * deps.hasCached(fileId, lang, config) tells whether it is finished.
 */
function maybeSchedule({ config, sourceFileId, targetLang, videoId, deps }) {
  if (!NEXT_EPISODES) return;
  const series = parseSeriesId(videoId);
  if (!series) return;
  const hash = hashOf(config);
  rememberSourceVideo(config, sourceFileId, videoId);
  const trigKey = `${hash}|${videoId}|${targetLang}`;
  if (triggered.has(trigKey)) return;
  triggered.set(trigKey, true);
  // Where the watched episode's subtitle came from (memory, or the saved record after a restart).
  let original = sourceInfo.get(`${hash}|${sourceFileId}`) || {};
  if (!original.provider) {
    const saved = state.ready[readyKey(hash, videoId, targetLang)];
    if (saved?.fileId === sourceFileId && saved.provider) original = { ...original, provider: saved.provider, name: saved.name };
  }

  // 1) Right away: choose the source for the next episodes and publish them as entries,
  //    so the player auto-selects the same translation even before it is finished.
  const plan = async () => {
    const picks = [];
    let { season, episode } = series;
    let found = 0;
    let misses = 0;
    while (found < NEXT_EPISODES && misses < 2) {
      episode += 1;
      let nextId = `${series.imdb}:${season}:${episode}`;
      let info = await searchEpisode(deps, config, nextId);
      if (!info || (!info.sourceFileIds.length && !info.hasTarget)) {
        // Maybe the season ended: try the first episode of the next one.
        const firstNext = `${series.imdb}:${season + 1}:1`;
        const nextInfo = episode > 1 ? await searchEpisode(deps, config, firstNext) : null;
        if (nextInfo && (nextInfo.sourceFileIds.length || nextInfo.hasTarget)) {
          season += 1; episode = 1; nextId = firstNext; info = nextInfo;
        } else {
          misses++;
          continue;
        }
      }
      found++;
      if (info.hasTarget) {
        log.warn(() => `[ForkSeries] ${nextId} already has Portuguese subtitles, skipping`);
        continue;
      }
      const ready = getReady(config, nextId, targetLang);
      if (ready?.fileId && info.sourceFileIds.includes(ready.fileId)) {
        picks.push({ nextId, fileId: ready.fileId });
        continue;
      }
      const candidates = info.sourceFileIds.map(fileId => ({ fileId, ...(sourceInfo.get(`${hash}|${fileId}`) || {}) }));
      const pick = pickMatchingSource(original, candidates);
      if (!pick) continue;
      markPending(config, nextId, targetLang, pick.fileId);
      log.warn(() => `[ForkSeries] Planned ${nextId} → ${targetLang} from ${pick.provider} "${pick.name}" (score ${pick.score.toFixed(2)})`);
      picks.push({ nextId, fileId: pick.fileId });
    }
    return picks;
  };

  // 2) In the background, one at a time: translate the planned episodes.
  const translateAll = async (picks) => {
    // Let the episode being watched finish first, so its glossary feeds the next ones.
    const until = Date.now() + WAIT_FOR_CACHE_MS;
    while (Date.now() < until && !(await deps.hasCached(sourceFileId, targetLang, config).catch(() => false))) {
      await sleep(15_000);
    }
    await sleep(45_000); // glossary extraction runs right after the translation is saved
    for (const { nextId, fileId } of picks) {
      const qKey = `${hash}|${nextId}|${targetLang}|${fileId}`;
      if (queued.has(qKey) || await deps.hasCached(fileId, targetLang, config).catch(() => false)) continue;
      if (forkUsage.overDailyCap()) {
        log.warn(() => `[ForkSeries] ${forkUsage.capMessage()} Not pre-translating ${nextId}.`);
        return;
      }
      if (!takeDailySlot()) {
        log.warn(() => `[ForkSeries] daily limit (${MAX_PER_DAY}) reached; ${nextId} will translate when played`);
        return;
      }
      queued.set(qKey, true);
      log.warn(() => `[ForkSeries] Pre-translating ${nextId} → ${targetLang} (${fileId})`);
      await deps.translate(config, fileId, targetLang, nextId).catch(e => log.warn(() => `[ForkSeries] translate ${nextId} failed: ${e.message}`));
      const waitUntil = Date.now() + WAIT_FOR_CACHE_MS;
      while (Date.now() < waitUntil && !(await deps.hasCached(fileId, targetLang, config).catch(() => false))) {
        await sleep(15_000);
      }
    }
  };

  const planned = plan().catch(e => { log.warn(() => `[ForkSeries] plan failed: ${e.message}`); return []; });
  const run = () => planned.then(translateAll);

  const prev = chains.get(hash) || Promise.resolve();
  const next = prev.then(run).catch(e => log.warn(() => `[ForkSeries] schedule failed: ${e.message}`));
  chains.set(hash, next);
  next.finally(() => { if (chains.get(hash) === next) chains.delete(hash); });
}

async function searchEpisode(deps, config, videoId) {
  try {
    await deps.search(config, videoId);
  } catch (e) {
    log.warn(() => `[ForkSeries] search ${videoId} failed: ${e.message}`);
  }
  return episodeInfo.get(`${hashOf(config)}|${videoId}`) || null;
}

module.exports = {
  rememberEpisode,
  rememberSourceVideo,
  readyEntries,
  buildExtraInstructions,
  onTranslationComplete,
  maybeSchedule,
  __testing: { parseSeriesId, similarity, pickMatchingSource, glossaryPairs, isTargetLike, styleGuide }
};
