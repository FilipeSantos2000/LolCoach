// Champion tier list per position, without a Riot API key.
// - OP.GG (unofficial JSON used by their site): win/pick/role rate and tier per position, refreshed daily.
//   Not an official API: it can change or block requests at any time; the app then falls back to cache/Meraki.
// - Meraki Analytics (public CDN): which positions each champion is played in. Fallback for roles only.
const fs = require('fs');
const path = require('path');

const OPGG_URL = 'https://lol-api-champion.op.gg/api/global/champions/ranked?tier=emerald_plus';
const MERAKI_URL = 'https://cdn.merakianalytics.com/riot/lol/resources/latest/en-US/champions.json';
const OPGG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 20000;

// Source position names -> Live Client / LCU names used everywhere else.
const POSITION_MAP = {
  TOP: 'TOP', JUNGLE: 'JUNGLE', MID: 'MIDDLE', MIDDLE: 'MIDDLE',
  ADC: 'BOTTOM', BOTTOM: 'BOTTOM', SUPPORT: 'UTILITY', UTILITY: 'UTILITY',
};

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'LoLCoach (personal overlay)', Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** OP.GG payload -> { [ddragonId]: { [position]: { winRate, pickRate, roleRate, tier, games } } } */
function parseOpgg(json, keyToId) {
  const out = {};
  for (const champ of json?.data || []) {
    const id = keyToId.get(Number(champ.id));
    if (!id) continue;
    for (const pos of champ.positions || []) {
      const position = POSITION_MAP[pos.name];
      const s = pos.stats;
      if (!position || !s) continue;
      (out[id] ??= {})[position] = {
        winRate: s.win_rate,
        pickRate: s.pick_rate,
        roleRate: s.role_rate,
        tier: s.tier_data?.tier ?? null,
        games: s.play,
      };
    }
  }
  return out;
}

/** Meraki payload -> { [ddragonId]: [positions] } */
function parseMeraki(json, keyToId) {
  const out = {};
  for (const champ of Object.values(json || {})) {
    const id = keyToId.get(Number(champ.id));
    const positions = (champ.positions || []).map((p) => POSITION_MAP[p]).filter(Boolean);
    if (id && positions.length) out[id] = positions;
  }
  return out;
}

function readCache(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Loads the tier list for a patch, using the on-disk cache when fresh enough.
 * Never throws: returns whatever could be loaded ({ stats, positions } may be empty).
 * @param {string} cacheDir
 * @param {{version:string, champions:object}} data  Data Dragon data (for numeric key -> id)
 */
async function loadTierList(cacheDir, data, { fetchImpl = fetch, now = Date.now } = {}) {
  const patch = String(data.version).split('.').slice(0, 2).join('.');
  const file = path.join(cacheDir, `tierlist-${patch}.json`);
  const cached = readCache(file) || {};
  const keyToId = new Map(Object.values(data.champions).map((c) => [Number(c.key), c.id]));
  const result = {
    patch,
    stats: cached.stats || {},
    statsAt: cached.statsAt || 0,
    statsPatch: cached.statsPatch || null,
    positions: cached.positions || {},
  };
  let changed = false;

  if (!result.statsAt || now() - result.statsAt > OPGG_MAX_AGE_MS) {
    try {
      const json = await getJson(fetchImpl, OPGG_URL);
      const stats = parseOpgg(json, keyToId);
      if (Object.keys(stats).length) {
        Object.assign(result, { stats, statsAt: now(), statsPatch: json?.meta?.version || null });
        changed = true;
      }
    } catch (err) {
      console.warn('Tier list (OP.GG) unavailable:', err.message);
    }
  }

  if (!Object.keys(result.positions).length) {
    try {
      const positions = parseMeraki(await getJson(fetchImpl, MERAKI_URL), keyToId);
      if (Object.keys(positions).length) {
        result.positions = positions;
        changed = true;
      }
    } catch (err) {
      console.warn('Champion positions (Meraki) unavailable:', err.message);
    }
  }

  if (changed) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(result));
  }
  return result;
}

module.exports = { loadTierList, parseOpgg, parseMeraki, POSITION_MAP };
