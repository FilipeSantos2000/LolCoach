const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { toBucket, createOpggCache } = require('../src/opgg');
const { suggestChampions } = require('../src/draft');
const { recommend } = require('../src/engine');

const dirs = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const tmpDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lolcoach-opgg-'));
  dirs.push(d);
  return d;
};

const champ = (id, key, tags, attack, magic, defense = 5) => ({ id, key: String(key), name: id, tags, info: { attack, magic, defense } });
const champions = {
  Garen: champ('Garen', 86, ['Fighter', 'Tank'], 7, 1, 7),
  Darius: champ('Darius', 122, ['Fighter', 'Tank'], 9, 1, 5),
  Malphite: champ('Malphite', 54, ['Tank', 'Fighter'], 5, 7, 10),
  Camille: champ('Camille', 164, ['Fighter', 'Assassin'], 8, 3, 6),
  Zed: champ('Zed', 238, ['Assassin'], 9, 1, 2),
  Jinx: champ('Jinx', 222, ['Marksman'], 9, 2, 2),
};
const keyToId = new Map(Object.values(champions).map((c) => [Number(c.key), c.id]));

const garenJson = {
  data: {
    summary: { positions: [{ name: 'TOP', stats: { play: 1000, win_rate: 0.51 } }] },
    last_items: [{ ids: [6631], play: 950, win: 500 }, { ids: [3053], play: 400, win: 220 }],
    boots: [{ ids: [3006], play: 600, win: 310 }],
    core_items: [{ ids: [6631, 3053, 6333], play: 300, win: 170 }, { ids: [6631, 6333, 3053], play: 100, win: 50 }],
    counters: [{ champion_id: 122, play: 200, win: 90 }, { champion_id: 9999, play: 5, win: 1 }],
  },
};

test('toBucket converts OP.GG builds and counters to the meta bucket format', () => {
  const b = toBucket(garenJson, 'TOP', keyToId);
  assert.equal(b.games, 1000);
  assert.equal(b.wins, 510);
  assert.deepEqual(b.items['6631'], [950, 500]);
  assert.deepEqual(b.items['3006'], [600, 310]);
  assert.deepEqual(b.order[1], { 6631: [400, 220] });
  assert.deepEqual(b.order[2], { 3053: [300, 170], 6333: [100, 50] });
  assert.deepEqual(b.vs, { Darius: [200, 90] });
  assert.equal(toBucket(garenJson, 'JUNGLE', keyToId), null, 'no data for unplayed position');
});

test('cache fetches once in the background, then serves from memory and disk', async () => {
  const dir = tmpDir();
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => garenJson };
  };
  const data = { version: '16.23.1', champions };
  const c = createOpggCache({ cacheDir: dir, fetchImpl });
  c.setData(data);

  assert.equal(c.get('Garen', 'TOP'), null, 'first call starts the fetch');
  await c.idle();
  assert.equal(c.get('Garen', 'TOP').games, 1000);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].endsWith('/86/TOP?tier=emerald_plus'));
  assert.equal(c.metaFor('Garen', 'TOP').champions.Garen.ALL.games, 1000);

  const fresh = createOpggCache({ cacheDir: dir, fetchImpl: async () => { throw new Error('no network'); } });
  fresh.setData(data);
  assert.equal(fresh.get('Garen', 'TOP').games, 1000, 'read from disk cache');
});

test('cache backs off after a failure', async () => {
  let calls = 0;
  const c = createOpggCache({ cacheDir: tmpDir(), fetchImpl: async () => { calls += 1; throw new Error('blocked'); } });
  c.setData({ version: '16.23.1', champions });
  const warn = console.warn;
  console.warn = () => {};
  try {
    c.get('Garen', 'TOP');
    await c.idle();
    c.get('Garen', 'TOP');
    await c.idle();
  } finally {
    console.warn = warn;
  }
  assert.equal(calls, 1);
});

test('champ select: enemy AD comp lifts durable champions; enemy matchups shift picks', () => {
  const data = { version: '16.23.1', champions };
  const top = (winRate, tier) => ({ TOP: { winRate, roleRate: 0.9, tier, pickRate: 0.05, games: 1000 } });
  const tierList = {
    stats: { Garen: top(0.515, 1), Malphite: top(0.505, 1), Camille: top(0.508, 2), Darius: top(0.51, 1), Zed: { MIDDLE: { winRate: 0.5, roleRate: 0.9, tier: 2 } }, Jinx: { BOTTOM: { winRate: 0.5, roleRate: 0.9, tier: 1 } } },
    positions: {},
  };
  const session = (enemies) => ({
    localPlayerCellId: 0,
    myTeam: [{ cellId: 0, assignedPosition: 'top', championId: 0 }],
    theirTeam: enemies.map((k, i) => ({ cellId: 5 + i, championId: k })),
  });

  const base = suggestChampions({ session: session([]), data, tierList }).picks.map((p) => p.id);
  assert.equal(base[0], 'Garen');

  const vsAD = suggestChampions({ session: session([238, 222]), data, tierList });
  assert.equal(vsAD.picks[0].id, 'Malphite');
  assert.ok(vsAD.picks[0].reasons.some((r) => r.key === 'draft.vsAD'));

  // Darius (top) beats Garen hard: Garen drops below Camille.
  const matchups = { Darius: { vs: { Garen: [400, 280], Camille: [400, 190] } } };
  const vsDarius = suggestChampions({ session: session([122]), data, tierList, matchups });
  const ids = vsDarius.picks.map((p) => p.id);
  assert.ok(ids.indexOf('Camille') < ids.indexOf('Garen'));
  const garen = vsDarius.picks.find((p) => p.id === 'Garen');
  assert.ok(garen.reasons.some((r) => r.key === 'draft.vs' && r.params.name === 'Darius' && r.params.delta.num < 0));
});

test('marksmen keep dominant meta boots against AD; frontliners adapt', () => {
  const sr = { 11: true };
  const item = (name, tags, extra = {}) => ({ name, tags, maps: sr, gold: { total: 1100, purchasable: true }, stats: {}, ...extra });
  const data = {
    version: 't',
    champions: { ...champions, Jinx: champ('Jinx', 222, ['Marksman'], 9, 2), Talon: champ('Talon', 91, ['Assassin'], 9, 1) },
    items: {
      3006: item("Berserker's", ['Boots', 'AttackSpeed'], { from: ['1001'] }),
      3047: item('Steelcaps', ['Boots', 'Armor'], { from: ['1001'] }),
    },
  };
  const bucket = { games: 100, wins: 50, items: { 3006: [90, 46] } };
  const meta = (id) => ({ champions: { [id]: { TOP: bucket, BOTTOM: bucket, ALL: bucket } } });
  const g = (id, position) => ({
    activePlayer: { riotId: 'Me' },
    allPlayers: [
      { riotId: 'Me', rawChampionName: `game_character_displayname_${id}`, team: 'ORDER', position, items: [] },
      ...['Zed', 'Talon', 'Darius'].map((c, i) => ({ riotId: `E${i}`, rawChampionName: `game_character_displayname_${c}`, team: 'CHAOS', items: [] })),
    ],
    gameData: { mapNumber: 11 },
  });
  assert.equal(recommend(g('Jinx', 'BOTTOM'), data, { meta: meta('Jinx') }).boots.id, '3006');
  assert.equal(recommend(g('Garen', 'TOP'), data, { meta: meta('Garen') }).boots.id, '3047');
});
