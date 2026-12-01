// Per-champion build and matchup data from OP.GG, converted to the same "bucket" shape as the
// Riot meta (meta/store.js), so the item engine and champ select use it unchanged.
// Unofficial endpoint used by the OP.GG website: it can change or block requests at any time.
const fs = require('fs');
const path = require('path');

const BASE = 'https://lol-api-champion.op.gg/api/global/champions/ranked';
const TIER = 'emerald_plus';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_FAIL_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 20000;

// App position -> OP.GG position.
const OPGG_POSITION = { TOP: 'TOP', JUNGLE: 'JUNGLE', MIDDLE: 'MID', BOTTOM: 'ADC', UTILITY: 'SUPPORT' };
const APP_POSITION = { TOP: 'TOP', JUNGLE: 'JUNGLE', MID: 'MIDDLE', ADC: 'BOTTOM', SUPPORT: 'UTILITY' };

function add(map, id, play, win) {
  const stat = (map[String(id)] ??= [0, 0]);
  stat[0] += play || 0;
  stat[1] += win || 0;
}

/**
 * OP.GG champion detail -> bucket { games, wins, items, order, vs, with }.
 * All stats are [games, wins], as in the Riot meta.
 */
function toBucket(json, position, keyToId) {
  const d = json?.data;
  if (!d) return null;
  const pos = (d.summary?.positions || []).find((p) => APP_POSITION[p.name] === position)?.stats;
  const games = pos?.play || 0;
  if (!games) return null;

  const bucket = { games, wins: Math.round(games * (pos.win_rate || 0.5)), items: {}, order: {}, vs: {}, with: {} };

  // Single completed items and boots, with how often they were built.
  for (const entry of [...(d.last_items || []), ...(d.boots || [])]) {
    for (const id of entry.ids || []) add(bucket.items, id, entry.play, entry.win);
  }
  // Core builds are ordered 3-item paths: item i is the i-th completed purchase.
  for (const entry of d.core_items || []) {
    (entry.ids || []).forEach((id, i) => {
      add((bucket.order[i + 1] ??= {}), id, entry.play, entry.win);
      if (!bucket.items[String(id)]) add(bucket.items, id, entry.play, entry.win);
    });
  }
  // Lane matchups from this champion's point of view.
  for (const c of d.counters || []) {
    const id = keyToId.get(Number(c.champion_id));
    if (id) add(bucket.vs, id, c.play, c.win);
  }
  return bucket;
}

/**
 * Lazily loads and caches OP.GG buckets per (champion, position).
 * get() returns the cached bucket immediately (or null) and starts a fetch in the background if needed.
 */
function createOpggCache({ cacheDir, fetchImpl = fetch, now = Date.now } = {}) {
  let data = null;
  let patch = null;
  let keyToId = new Map();
  const memory = new Map(); // key -> { bucket, at }
  const inflight = new Set();
  const failedAt = new Map();

  const fileFor = (key) => path.join(cacheDir, `opgg-${patch}`, `${key}.json`);

  function setData(staticData) {
    const nextPatch = String(staticData.version).split('.').slice(0, 2).join('.');
    data = staticData;
    keyToId = new Map(Object.values(staticData.champions).map((c) => [Number(c.key), c.id]));
    if (nextPatch !== patch) {
      patch = nextPatch;
      memory.clear();
      failedAt.clear();
    }
  }

  function readDisk(key) {
    try {
      return JSON.parse(fs.readFileSync(fileFor(key), 'utf8'));
    } catch {
      return null;
    }
  }

  async function fetchBucket(champId, position, key) {
    inflight.add(key);
    try {
      const champ = data.champions[champId];
      const url = `${BASE}/${champ.key}/${OPGG_POSITION[position]}?tier=${TIER}`;
      const res = await fetchImpl(url, {
        headers: { 'User-Agent': 'LoLCoach (personal overlay)', Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bucket = toBucket(await res.json(), position, keyToId);
      const entry = { bucket, at: now() };
      memory.set(key, entry);
      fs.mkdirSync(path.dirname(fileFor(key)), { recursive: true });
      fs.writeFileSync(fileFor(key), JSON.stringify(entry));
      failedAt.delete(key);
    } catch (err) {
      failedAt.set(key, now());
      console.warn(`OP.GG build ${champId} ${position} unavailable:`, err.message);
    } finally {
      inflight.delete(key);
    }
  }

  /** Cached bucket for champion+position (null while unknown); refreshes in the background. */
  function get(champId, position) {
    if (!data || !data.champions[champId] || !OPGG_POSITION[position]) return null;
    const key = `${champId}-${position}`;
    let entry = memory.get(key);
    if (!entry) {
      entry = readDisk(key);
      if (entry) memory.set(key, entry);
    }
    const stale = !entry || now() - entry.at > MAX_AGE_MS;
    const recentlyFailed = now() - (failedAt.get(key) || 0) < RETRY_AFTER_FAIL_MS;
    if (stale && !inflight.has(key) && !recentlyFailed) fetchBucket(champId, position, key);
    return entry?.bucket || null;
  }

  /** Meta-shaped object for engine.recommend(): { champions: { id: { POS: bucket, ALL: bucket } } } */
  function metaFor(champId, position) {
    const bucket = get(champId, position);
    return bucket ? { source: 'opgg', patch, champions: { [champId]: { [position]: bucket, ALL: bucket } } } : null;
  }

  // Waits for pending fetches (tests).
  const idle = async () => {
    while (inflight.size) await new Promise((r) => setTimeout(r, 5));
  };

  return { setData, get, metaFor, idle };
}

module.exports = { createOpggCache, toBucket, OPGG_POSITION };
