// Champion select suggestions: role win rate + lane matchup + ally synergy + team composition.

const POSITIONS = { top: 'TOP', jungle: 'JUNGLE', middle: 'MIDDLE', bottom: 'BOTTOM', utility: 'UTILITY' };

// Used only without meta, to keep suggestions role-appropriate.
const ROLE_TAGS = {
  TOP: ['Fighter', 'Tank'],
  JUNGLE: ['Fighter', 'Assassin', 'Tank'],
  MIDDLE: ['Mage', 'Assassin'],
  BOTTOM: ['Marksman'],
  UTILITY: ['Support'],
};

const K_BASE = 50; // prior games pulling role win rate to 50%
const K_PAIR = 20; // prior games pulling matchup/synergy to the champion's base
const MIN_ROLE_GAMES = 20;
const SYNERGY_WEIGHT = 0.5;
const SHOW_DELTA = 0.5; // percentage points
const MIN_ROLE_RATE = 0.1; // champion must be played in the role in at least 10% of its games
// Tier dominates (it already accounts for pick/ban); win rate alone favours niche off-role picks.
const TIER_BONUS = { 1: 6, 2: 3, 3: 0, 4: -3, 5: -6 };
const TIER_WR_WEIGHT = 60; // per 1.0 win rate above 50%
const MAIN_ROLE_RATE = 0.5; // below this share of games in the role, the pick is treated as off-role

// Does this champion actually play `role`? Tier list stats > known positions > tags.
function playsRole(tierList, champ, role) {
  const stats = tierList?.stats?.[champ.id];
  if (stats) return (stats[role]?.roleRate || 0) >= MIN_ROLE_RATE;
  const positions = tierList?.positions?.[champ.id];
  if (positions) return positions.includes(role);
  return ROLE_TAGS[role].some((t) => champ.tags.includes(t));
}

// Reasons are translation keys with params (see renderer/i18n.js).
const smooth = (wins, games, prior, k) => (wins + prior * k) / (games + k);
const apLeaning = (c) => c.info.magic > c.info.attack;

function compBonus(champ, allyChamps) {
  if (allyChamps.length < 2) return [];
  const adShare = allyChamps.reduce((s, c) => s + c.info.attack / (c.info.attack + c.info.magic || 1), 0) / allyChamps.length;
  const out = [];
  if (adShare >= 0.65 && apLeaning(champ)) out.push([1.5, { key: 'draft.addsAP' }]);
  if (adShare <= 0.35 && !apLeaning(champ)) out.push([1.5, { key: 'draft.addsAD' }]);
  if (!allyChamps.some((c) => c.tags.includes('Tank')) && champ.tags[0] === 'Tank') out.push([1, { key: 'draft.frontline' }]);
  return out;
}

// Enemy damage profile: durable champions (Data Dragon defense rating) are worth more
// against one-sided teams, e.g. Malphite against mostly AD.
const DURABLE_DEFENSE = 7;
function enemyCompBonus(champ, enemyChamps) {
  if (enemyChamps.length < 2) return [];
  const adShare = enemyChamps.reduce((s, c) => s + c.info.attack / (c.info.attack + c.info.magic || 1), 0) / enemyChamps.length;
  const defense = champ.info.defense || 0;
  if (defense < DURABLE_DEFENSE) return [];
  const strength = (defense - DURABLE_DEFENSE + 1) * 0.75;
  if (adShare >= 0.65) return [[strength, { key: 'draft.vsAD' }]];
  if (adShare <= 0.35) return [[strength * 0.6, { key: 'draft.vsAP' }]];
  return [];
}

// Probability that an enemy champion plays a given role, from meta play counts (or the tier list).
function roleProbability(meta, champId, role, tierList = null) {
  const champ = meta?.champions?.[champId];
  if (champ?.ALL?.games) return (champ[role]?.games || 0) / champ.ALL.games;
  return tierList?.stats?.[champId]?.[role]?.roleRate || 0;
}

/**
 * @param {object} opts
 * @param {object} opts.session     LCU /lol-champ-select/v1/session
 * @param {object} opts.data        Data Dragon data
 * @param {object|null} opts.meta   Aggregated meta (store.js)
 * @param {number[]|null} opts.pickableIds  LCU pickable champion keys
 * @param {object|null} opts.tierList  tierlist.js result; used when there is no Riot meta
 * @param {object} [opts.matchups]  { [enemyId]: OP.GG bucket of that enemy in my role } (vs = enemy's [games, wins])
 */
function suggestChampions({ session, data, meta = null, tierList = null, matchups = {}, pickableIds = null, count = 10 }) {
  const byKey = new Map(Object.values(data.champions).map((c) => [Number(c.key), c.id]));
  const me = session?.myTeam?.find((c) => c.cellId === session.localPlayerCellId);
  if (!me) return { error: 'status.notInChampSelect' };

  const role = POSITIONS[String(me.assignedPosition || '').toLowerCase()] || null;
  const allyIds = session.myTeam
    .filter((c) => c.cellId !== me.cellId)
    .map((c) => byKey.get(c.championId || c.championPickIntent))
    .filter(Boolean);
  const enemyIds = (session.theirTeam || []).map((c) => byKey.get(c.championId)).filter(Boolean);
  const taken = new Set([...allyIds, ...enemyIds]);
  const allyChamps = allyIds.map((id) => data.champions[id]);
  const enemyChamps = enemyIds.map((id) => data.champions[id]);

  const pool = (pickableIds?.length ? pickableIds.map((k) => byKey.get(k)) : Object.keys(data.champions))
    .filter((id) => id && !taken.has(id));

  // Lane opponent is hidden, so weight each enemy by how often it plays my role.
  let laneWeights = role ? enemyIds.map((id) => [id, roleProbability(meta, id, role, tierList)]) : [];
  const useTiers = !meta && role && Object.keys(tierList?.stats || {}).length > 0;
  const totalWeight = laneWeights.reduce((s, [, p]) => s + p, 0);
  if (totalWeight > 1) laneWeights = laneWeights.map(([id, p]) => [id, p / totalWeight]);

  const picks = [];
  for (const id of pool) {
    const champ = data.champions[id];
    const bucket = role ? meta?.champions?.[id]?.[role] : meta?.champions?.[id]?.ALL;
    const reasons = [];
    let score = 0;

    if (meta) {
      if (!bucket || bucket.games < MIN_ROLE_GAMES) continue; // not played in this role
      const base = smooth(bucket.wins, bucket.games, 0.5, K_BASE);
      score = (base - 0.5) * 100;
      reasons.push({
        key: 'draft.base',
        params: { wr: { num: base * 100 }, role: { key: `roleIn.${role || 'ALL'}` }, games: bucket.games },
      });

      const deltas = [];
      for (const [enemy, p] of laneWeights) {
        const stat = bucket.vs?.[enemy];
        if (!stat || p <= 0) continue;
        const d = (smooth(stat[1], stat[0], base, K_PAIR) - base) * 100 * p;
        score += d;
        deltas.push([d, 'draft.vs', data.champions[enemy].name]);
      }
      for (const ally of allyIds) {
        const stat = bucket.with?.[ally];
        if (!stat) continue;
        const d = (smooth(stat[1], stat[0], base, K_PAIR) - base) * 100 * SYNERGY_WEIGHT;
        score += d;
        deltas.push([d, 'draft.with', data.champions[ally].name]);
      }
      deltas.sort((a, b) => Math.abs(b[0]) - Math.abs(a[0]));
      for (const [d, key, name] of deltas.slice(0, 2)) {
        if (Math.abs(d) >= SHOW_DELTA) reasons.push({ key, params: { delta: { num: d, sign: true }, name } });
      }
    } else {
      if (role && !playsRole(tierList, champ, role)) continue;
      const stat = useTiers ? tierList.stats[id]?.[role] : null;
      if (stat) {
        score = (stat.winRate - 0.5) * TIER_WR_WEIGHT + (TIER_BONUS[stat.tier] || 0)
          + (Math.min(stat.roleRate || 0, MAIN_ROLE_RATE) - MAIN_ROLE_RATE) * 6;
        reasons.push({
          key: stat.tier ? 'draft.tier' : 'draft.tierWr',
          params: { tier: stat.tier, wr: { num: stat.winRate * 100 }, role: { key: `roleIn.${role}` } },
        });

        // Lane matchups, from each enemy's OP.GG data (their wins vs me), weighted by how
        // likely that enemy is my lane opponent.
        const deltas = [];
        for (const [enemy, p] of laneWeights) {
          const vs = matchups[enemy]?.vs?.[id];
          if (!vs || p <= 0) continue;
          const [games, enemyWins] = vs;
          const d = (smooth(games - enemyWins, games, stat.winRate, K_PAIR) - stat.winRate) * 100 * p;
          score += d;
          deltas.push([d, data.champions[enemy].name]);
        }
        deltas.sort((a, b) => Math.abs(b[0]) - Math.abs(a[0]));
        for (const [d, name] of deltas.slice(0, 2)) {
          if (Math.abs(d) >= SHOW_DELTA) reasons.push({ key: 'draft.vs', params: { delta: { num: d, sign: true }, name } });
        }
      } else if (useTiers) {
        score = -5; // plays the role but has no stats: below ranked champions
      }
    }

    for (const [bonus, reason] of [...compBonus(champ, allyChamps), ...enemyCompBonus(champ, enemyChamps)]) {
      score += bonus;
      reasons.push(reason);
    }
    if (!meta && !reasons.length) reasons.push({ key: 'draft.fitsRole' });

    picks.push({ id, name: champ.name, image: champ.image?.full, score, reasons });
  }

  picks.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return {
    role,
    allies: allyIds.map((id) => data.champions[id].name),
    enemies: enemyIds.map((id) => data.champions[id].name),
    hasMeta: Boolean(meta) || Boolean(useTiers),
    picks: picks.slice(0, count),
  };
}

module.exports = { suggestChampions, roleProbability, playsRole, POSITIONS };
