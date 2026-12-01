const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadTierList, parseOpgg, parseMeraki } = require('../src/tierlist');
const { suggestChampions } = require('../src/draft');

const dirs = [];
const tmpDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lolcoach-tl-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const champ = (id, key, tags, attack = 5, magic = 5) => ({ id, key: String(key), name: id, tags, info: { attack, magic } });
const data = {
  version: '16.23.1',
  champions: {
    Garen: champ('Garen', 86, ['Fighter', 'Tank'], 7, 1),
    Amumu: champ('Amumu', 32, ['Tank', 'Mage'], 2, 8),
    Darius: champ('Darius', 122, ['Fighter', 'Tank'], 9, 1),
    Kayle: champ('Kayle', 10, ['Fighter', 'Support'], 6, 7),
    Malphite: champ('Malphite', 54, ['Tank', 'Fighter'], 5, 7),
  },
};
const keyToId = new Map(Object.values(data.champions).map((c) => [Number(c.key), c.id]));

const pos = (name, win_rate, role_rate, tier) => ({ name, stats: { win_rate, role_rate, pick_rate: 0.05, play: 10000, tier_data: { tier } } });
const opgg = {
  meta: { version: '16.23' },
  data: [
    { id: 86, positions: [pos('TOP', 0.51, 0.93, 1)] },
    { id: 32, positions: [pos('JUNGLE', 0.50, 0.73, 4), pos('SUPPORT', 0.52, 0.26, 3)] },
    { id: 122, positions: [pos('TOP', 0.495, 0.9, 3)] },
    { id: 10, positions: [pos('TOP', 0.55, 0.05, 2)] }, // rarely top: filtered out
    { id: 999, positions: [pos('MID', 0.5, 1, 3)] }, // unknown champion
  ],
};
const meraki = { Garen: { id: 86, positions: ['TOP'] }, Amumu: { id: 32, positions: ['JUNGLE', 'SUPPORT'] }, Malphite: { id: 54, positions: ['TOP'] } };

test('parses OP.GG and Meraki into Data Dragon ids and app position names', () => {
  const stats = parseOpgg(opgg, keyToId);
  assert.deepEqual(Object.keys(stats.Amumu).sort(), ['JUNGLE', 'UTILITY']);
  assert.equal(stats.Garen.TOP.tier, 1);
  assert.equal(stats.Garen.TOP.roleRate, 0.93);
  assert.equal(Object.keys(stats).length, 4);
  assert.deepEqual(parseMeraki(meraki, keyToId).Amumu, ['JUNGLE', 'UTILITY']);
});

test('loadTierList caches, refreshes OP.GG daily and survives failures', async () => {
  const dir = tmpDir();
  let calls = 0;
  const ok = async (url) => {
    calls += 1;
    return { ok: true, json: async () => (url.includes('op.gg') ? opgg : meraki) };
  };
  const t0 = 1_000_000;
  const first = await loadTierList(dir, data, { fetchImpl: ok, now: () => t0 });
  assert.equal(calls, 2);
  assert.equal(first.statsPatch, '16.23');

  const cached = await loadTierList(dir, data, { fetchImpl: ok, now: () => t0 + 1000 });
  assert.equal(calls, 2, 'fresh cache: no requests');
  assert.deepEqual(cached.stats, first.stats);

  const failing = async () => { throw new Error('blocked'); };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const stale = await loadTierList(dir, data, { fetchImpl: failing, now: () => t0 + 2 * 86400000 });
    assert.deepEqual(stale.stats, first.stats, 'old stats kept when OP.GG fails');
    const none = await loadTierList(tmpDir(), data, { fetchImpl: failing });
    assert.deepEqual(none.stats, {});
  } finally {
    console.warn = warn;
  }
});

test('champ select only suggests real top laners, ranked by tier', () => {
  const tierList = { stats: parseOpgg(opgg, keyToId), positions: parseMeraki(meraki, keyToId) };
  const session = { localPlayerCellId: 0, myTeam: [{ cellId: 0, assignedPosition: 'top', championId: 0 }], theirTeam: [] };
  const r = suggestChampions({ session, data, tierList });
  const ids = r.picks.map((p) => p.id);
  assert.equal(ids[0], 'Garen');
  assert.ok(ids.includes('Darius'));
  assert.ok(!ids.includes('Amumu'), 'Amumu is not a top laner');
  assert.ok(!ids.includes('Kayle'), 'rare top pick filtered');
  assert.ok(ids.includes('Malphite'), 'no stats but known top laner via Meraki');
  assert.ok(ids.indexOf('Malphite') > ids.indexOf('Darius'), 'champions without stats rank below');
  assert.deepEqual(r.picks[0].reasons[0], { key: 'draft.tier', params: { tier: 1, wr: { num: 51 }, role: { key: 'roleIn.TOP' } } });
  assert.equal(r.hasMeta, true);
});
