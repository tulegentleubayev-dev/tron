// Сервер игры: комнаты, лобби, правила и таймеры.
// Вся логика игры живёт здесь, чтобы никто не мог подсмотреть чужие карты.
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const io = new Server(server);

// ---------- Правила (версия 1.1) ----------
const ROLES = {
  treasurer: 'Казначей',
  assassin: 'Убийца',
  bandit: 'Разбойник',
  mage: 'Маг',
  paladin: 'Паладин',
};
// blkAll: заблокировать может любой живой игрок, а не только цель
const ACTIONS = {
  income: { n: 'Доход' },
  aid: { n: 'Иностранная помощь', blk: ['treasurer'], blkAll: true },
  tax: { n: 'Налог', role: 'treasurer' },
  steal: { n: 'Грабёж', role: 'bandit', tgt: true, blk: ['bandit', 'paladin'] },
  assassinate: { n: 'Устранение', role: 'assassin', cost: 3, tgt: true, blk: ['paladin'], blkAll: true },
  interrogate: { n: 'Допрос', role: 'mage', tgt: true, blk: ['assassin'] },
  exchange: { n: 'Обмен', role: 'mage' },
  vote: { n: 'Вотум недоверия', cost: 7, tgt: true },
};
// Сколько времени даётся на решение
const T = { action: 60000, away: 3000, challenge: 30000, block: 30000, lose: 25000, exchange: 40000, show: 25000, inspect: 25000, more: 30000 };
const MAX_PLAYERS = 6;
const BRIBE_MAX = 3;

const rooms = new Map();
const rid = () => crypto.randomBytes(6).toString('hex');
const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const pick = (a) => a[crypto.randomInt(a.length)];
const live = (p) => p.cards.filter((c) => !c.dead);
const alive = (p) => live(p).length > 0;
const byId = (room, id) => room.players.find((p) => p.id === id);
const inGame = (room) => room.players.filter((p) => p.cards.length);
const alivePlayers = (room) => inGame(room).filter(alive);
const has = (p, r) => live(p).some((c) => c.r === r);
const fx = (room, e) => io.to(room.code).emit('fx', e);
const newStats = () => ({ claims: 0, bluffs: 0, caught: 0, challenges: 0, goodChallenges: 0, wrongChallenges: 0, gold: 0, bribes: 0, outRound: null, killedBy: null });

function newCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do {
    c = Array.from({ length: 4 }, () => L[crypto.randomInt(L.length)]).join('');
  } while (rooms.has(c));
  return c;
}

// ---------- Отправка состояния ----------
function view(room, me) {
  const pd = room.pending;
  let pending = null;
  if (pd) {
    pending = { kind: pd.kind, deadline: pd.deadline, total: pd.total, who: pd.who || null,
      canMore: (pd.kind === 'challenge' || pd.kind === 'block') && me.cards.length > 0 && alive(me) && !pd.extended.includes(me.id) };
    if (pd.kind === 'challenge') {
      Object.assign(pending, {
        claimant: pd.claimant, role: pd.role, text: pd.text, targetId: pd.targetId,
        canAct: pd.eligible.includes(me.id) && !pd.passed.includes(me.id),
      });
    } else if (pd.kind === 'block') {
      Object.assign(pending, {
        actor: pd.actor, action: pd.action, text: pd.text, roles: ACTIONS[pd.action].blk, targetId: pd.targetId,
        canAct: pd.eligible.includes(me.id) && !pd.passed.includes(me.id),
        waitingOn: pd.eligible.filter((id) => !pd.passed.includes(id)),
      });
    } else if (pd.kind === 'lose') {
      pending.reason = pd.who === me.id ? pd.reason : null;
    } else if (pd.kind === 'exchange') {
      pending.keep = pd.keep;
      if (pd.who === me.id) pending.pool = pd.pool;
    } else if (pd.kind === 'show') {
      pending.actor = pd.actor;
    } else if (pd.kind === 'inspect') {
      pending.targetId = pd.targetId;
      if (pd.who === me.id) pending.card = pd.card;
    } else if (pd.kind === 'action') {
      pending.actor = pd.who;
    }
  }
  const players = (room.order ? room.order.map((id) => byId(room, id)).filter(Boolean) : room.players)
    .concat(room.order ? room.players.filter((p) => !room.order.includes(p.id)) : []);
  return {
    code: room.code,
    you: me.id,
    hostId: room.hostId,
    phase: room.phase,
    round: room.round || 0,
    cur: room.cur != null && room.order ? room.order[room.cur] : null,
    deckCount: room.deck ? room.deck.length : 0,
    winner: room.winner || null,
    awards: room.phase === 'over' ? room.awards || [] : [],
    practice: !!room.practice,
    now: Date.now(),
    canBribe: room.phase === 'game' && alive(me) && me.bribeRound !== room.round && me.coins - (me.reserved || 0) > 0,
    players: players.map((p) => ({
      id: p.id,
      name: p.name,
      coins: p.coins,
      connected: p.connected,
      bot: !!p.bot,
      inGame: p.cards.length > 0,
      alive: alive(p),
      outRound: p.st ? p.st.outRound : null,
      killedBy: p.st ? p.st.killedBy : null,
      cards: p.cards.map((c) => (p.id === me.id || c.dead || room.phase === 'over' ? { r: c.r, v: c.v, dead: c.dead } : { r: null, v: 0, dead: false })),
    })),
    log: room.log.slice(-60),
    pending,
  };
}
function push(room) {
  room.lastActive = Date.now();
  for (const p of room.players) if (p.connected && p.socketId) io.to(p.socketId).emit('state', view(room, p));
}
// s — метка звука для клиента
function log(room, t, c = '', s = '') {
  room.logN = (room.logN || 0) + 1;
  room.log.push({ t, c, s, n: room.logN });
  if (room.log.length > 120) room.log.shift();
}
function gain(room, p, n, from = null) {
  if (n <= 0) return;
  p.coins += n;
  p.st.gold += n;
  fx(room, { type: 'coins', from: from ? from.id : null, to: p.id, n });
}

// ---------- Ожидание решений ----------
function wait(room, pending, ms, onTimeout) {
  return new Promise((res) => {
    clearTimeout(room.timer);
    room.pending = { ...pending, deadline: Date.now() + ms, total: ms, extended: [] };
    room.onTimeout = onTimeout;
    room.resolve = (v) => {
      clearTimeout(room.timer);
      room.pending = null;
      room.resolve = null;
      res(v);
    };
    room.timer = setTimeout(() => room.resolve && room.resolve(onTimeout()), ms);
    push(room);
    botsRespond(room);
  });
}

// ---------- Боты ----------
const BOT_NAMES = ['Лорд Морн', 'Леди Вейл', 'Брат Ульрих', 'Старый Гарт', 'Сестра Ирма'];
const PRIO = { assassin: 5, treasurer: 4, paladin: 3, bandit: 2, mage: 1 };
const chance = (x) => Math.random() < x;

function botAct(room, p) {
  const opps = alivePlayers(room).filter((o) => o !== p)
    .sort((a, b) => live(b).length - live(a).length || b.coins - a.coins);
  const top = opps[0];
  if (p.coins >= 10 || (p.coins >= 7 && chance(0.85))) return { a: 'vote', t: top.id };
  if (p.coins >= 3 && (has(p, 'assassin') || chance(0.12))) return { a: 'assassinate', t: (chance(0.6) ? top : pick(opps)).id };
  if (has(p, 'treasurer') || chance(0.18)) return { a: 'tax' };
  const rich = opps.slice().sort((a, b) => b.coins - a.coins)[0];
  if (rich.coins >= 2 && (has(p, 'bandit') || chance(0.12))) return { a: 'steal', t: rich.id };
  if (has(p, 'mage') && chance(0.5)) return chance(0.5) ? { a: 'interrogate', t: pick(opps).id } : { a: 'exchange' };
  return { a: chance(0.45) ? 'aid' : 'income' };
}
function botChallenges(room, o, pd) {
  const k = live(o).filter((c) => c.r === pd.role).length;
  let x = k >= 2 ? 0.75 : 0.1 + 0.2 * k;
  if (pd.targetId === o.id && pd.action === 'assassinate' && live(o).length === 1) x = has(o, 'paladin') ? 0 : 0.55;
  else if (live(o).length === 1) x *= 0.5;
  return chance(x);
}
function botBlocks(room, o, pd) {
  const rs = ACTIONS[pd.action].blk;
  const own = rs.find((r) => has(o, r));
  const isTarget = pd.targetId === o.id;
  if (pd.action === 'assassinate' && !isTarget) return own && chance(0.25) ? own : null;
  if (pd.action === 'interrogate') return own ? (chance(0.5) ? own : null) : (chance(0.06) ? pick(rs) : null);
  if (own) return own;
  if (pd.action === 'aid') return chance(0.07) ? pick(rs) : null;
  const x = pd.action === 'assassinate' ? (live(o).length === 1 ? 0.65 : 0.3) : 0.2;
  return chance(x) ? pick(rs) : null;
}
function botsRespond(room) {
  const pd = room.pending;
  if (!pd) return;
  const later = (ms, fn) => setTimeout(() => { if (room.pending === pd && room.resolve) fn(); }, ms);
  const bot = (id) => { const p = byId(room, id); return p && p.bot ? p : null; };
  if (pd.kind === 'action' && bot(pd.who)) later(1400, () => room.resolve(botAct(room, bot(pd.who))));
  else if (pd.kind === 'lose' && bot(pd.who)) later(800, () => {
    const p = bot(pd.who);
    const c = live(p).sort((a, b) => PRIO[a.r] - PRIO[b.r])[0];
    room.resolve(p.cards.indexOf(c));
  });
  else if (pd.kind === 'exchange' && bot(pd.who)) later(900, () => {
    room.resolve(pd.pool.map((r, i) => i).sort((x, y) => PRIO[pd.pool[y].r] - PRIO[pd.pool[x].r]).slice(0, pd.keep));
  });
  else if (pd.kind === 'show' && bot(pd.who)) later(800, () => {
    const p = bot(pd.who);
    room.resolve(p.cards.indexOf(pick(live(p))));
  });
  else if (pd.kind === 'inspect' && bot(pd.who)) later(900, () => room.resolve(PRIO[pd.card.r] >= 4));
  else if (pd.kind === 'challenge' || pd.kind === 'block') {
    for (const id of pd.eligible) {
      const o = bot(id);
      if (!o) continue;
      later(700 + Math.random() * 1800, () => {
        if (pd.passed.includes(id)) return;
        if (pd.kind === 'challenge' && botChallenges(room, o, pd)) return room.resolve(id);
        if (pd.kind === 'block') { const r = botBlocks(room, o, pd); if (r) return room.resolve({ id, role: r }); }
        pd.passed.push(id);
        if (pd.passed.length >= pd.eligible.length) room.resolve(null);
        else push(room);
      });
    }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loseCard(room, p, reason, by = null) {
  const l = live(p);
  if (!l.length) return;
  let c = l[0];
  if (l.length > 1) {
    const idx = await wait(room, { kind: 'lose', who: p.id, reason }, p.connected ? T.lose : T.away,
      () => p.cards.indexOf(pick(l)));
    c = p.cards[idx] && !p.cards[idx].dead ? p.cards[idx] : l[0];
  }
  c.dead = true;
  fx(room, { type: 'burn', who: p.id, r: c.r, v: c.v });
  log(room, `${p.name} теряет союзника: ${ROLES[c.r]}`, 'bad', alive(p) ? 'lose' : '');
  if (!alive(p)) {
    p.st.outRound = room.round;
    p.st.killedBy = by ? by.name : null;
    // золото выбывшего уходит в казну
    if (p.coins > 0) fx(room, { type: 'coins', from: p.id, to: null, n: p.coins });
    p.coins = 0;
    fx(room, { type: 'out', who: p.id });
    log(room, `${p.name} выбывает из борьбы за трон`, 'bad', 'out');
  }
  push(room);
  await sleep(1800);
}

function claim(p, role) {
  p.st.claims++;
  if (!has(p, role)) p.st.bluffs++;
}

async function askChallenge(room, claimant, role, text, action = null, target = null) {
  const eligible = alivePlayers(room).filter((p) => p !== claimant && p.connected).map((p) => p.id);
  if (!eligible.length) return null;
  const id = await wait(room, { kind: 'challenge', claimant: claimant.id, role, text, eligible, passed: [], action, targetId: target ? target.id : null },
    T.challenge, () => null);
  return id ? byId(room, id) : null;
}

async function resolveChallenge(room, claimant, role, challenger) {
  challenger.st.challenges++;
  log(room, `${challenger.name}: «Не верю!»`, '', 'challenge');
  fx(room, { type: 'dagger', from: challenger.id, to: claimant.id });
  push(room);
  await sleep(1300);
  const c = live(claimant).find((x) => x.r === role);
  if (c) {
    challenger.st.wrongChallenges++;
    fx(room, { type: 'reveal', who: claimant.id, name: claimant.name, role, v: c.v, truth: true });
    log(room, `${claimant.name} показывает карту: ${ROLES[role]}. Это правда!`, 'good', 'truth');
    await sleep(2400);
    room.deck.push({ r: c.r, v: c.v });
    shuffle(room.deck);
    Object.assign(c, room.deck.pop());
    push(room);
    await loseCard(room, challenger, 'Ты не поверил, а это была правда', claimant);
    return true;
  }
  challenger.st.goodChallenges++;
  claimant.st.caught++;
  fx(room, { type: 'reveal', who: claimant.id, name: claimant.name, role, truth: false });
  log(room, `${claimant.name}: блеф раскрыт!`, 'good', 'bluff');
  push(room);
  await sleep(2400);
  await loseCard(room, claimant, 'Тебя поймали на блефе', challenger);
  return false;
}

async function askBlock(room, actor, a, target, text) {
  const X = ACTIONS[a];
  const cands = X.blkAll ? alivePlayers(room).filter((p) => p !== actor) : [target];
  const eligible = cands.filter((p) => p.connected && alive(p)).map((p) => p.id);
  if (!eligible.length) return null;
  const r = await wait(room, { kind: 'block', actor: actor.id, action: a, text, eligible, passed: [], targetId: target ? target.id : null },
    T.block, () => null);
  return r ? { p: byId(room, r.id), r: r.role } : null;
}

function autoAction(room, p) {
  if (p.coins >= 10) {
    const t = pick(alivePlayers(room).filter((o) => o !== p));
    return { a: 'vote', t: t.id };
  }
  return { a: 'income' };
}

async function turn(room, p) {
  const v = await wait(room, { kind: 'action', who: p.id }, p.connected ? T.action : T.away, () => autoAction(room, p));
  if (!v) return;
  const a = v.a;
  const X = ACTIONS[a];
  const t = v.t ? byId(room, v.t) : null;
  // золото за действие списывается только в конце, чтобы его движение ничего не выдавало
  let pay = !!X.cost;
  p.reserved = X.cost || 0;
  try {
    if (X.role) claim(p, X.role);
    log(room, `${p.name}: ${X.n}${t ? ' → ' + t.name : ''}${X.role ? ` (заявляет: ${ROLES[X.role]})` : ''}`, '',
      { vote: 'vote', assassinate: 'assassin', steal: 'steal', exchange: 'exchange', interrogate: 'exchange' }[a] || 'act');
    push(room);

    const what = `${p.name}: ${X.n}${t ? ' → ' + t.name : ''}`;
    if (X.role) {
      const ch = await askChallenge(room, p, X.role, `${what}. Заявляет, что он ${ROLES[X.role]}.`, a, t);
      if (ch && !(await resolveChallenge(room, p, X.role, ch))) {
        pay = false;
        log(room, `Действие «${X.n}» отменено: ${p.name} блефовал`);
        fx(room, { type: 'cancel', actor: p.id, text: `${X.n} сорван: блеф раскрыт` });
        return;
      }
    }
    if (!alive(p) || (t && !alive(t))) return;

    if (X.blk) {
      const blkText = a === 'assassinate'
        ? `${what}. Любой может заступиться, заявив Паладина.`
        : `${what}.`;
      const b = await askBlock(room, p, a, t, blkText);
      if (b) {
        claim(b.p, b.r);
        const forWho = a === 'assassinate' && b.p !== t ? ` и заступается за ${t.name}` : '';
        log(room, `${b.p.name} блокирует${forWho} (заявляет: ${ROLES[b.r]})`, '', 'block');
        fx(room, { type: 'block', who: b.p.id, role: b.r, target: t ? t.id : null });
        push(room);
        const ch = await askChallenge(room, b.p, b.r, `${b.p.name} блокирует «${X.n}», заявляя, что он ${ROLES[b.r]}.`, 'block', p);
        if (!ch || (await resolveChallenge(room, b.p, b.r, ch))) {
          log(room, `Действие «${X.n}» отменено: ${b.p.name} заблокировал (${ROLES[b.r]})`);
          fx(room, { type: 'cancel', actor: p.id, text: `${X.n} сорван: ${b.p.name} блокирует (${ROLES[b.r]})` });
          return;
        }
      }
    }
    if (!alive(p) || (t && !alive(t))) return;

    if (a === 'income') gain(room, p, 1);
    else if (a === 'aid') gain(room, p, 2);
    else if (a === 'tax') gain(room, p, 2);
    else if (a === 'steal') {
      const n = Math.min(2, t.coins);
      t.coins -= n;
      gain(room, p, n, t);
      log(room, `Грабёж: ${p.name} +${n}, ${t.name} −${n} золотых`);
    } else if (a === 'vote') {
      p.coins -= X.cost; pay = false;
      fx(room, { type: 'seal', to: t.id });
      await sleep(900);
      await loseCard(room, t, 'Совет вынес тебе Вотум недоверия', p);
    } else if (a === 'assassinate') {
      p.coins -= X.cost; pay = false;
      fx(room, { type: 'slash', to: t.id });
      await sleep(700);
      await loseCard(room, t, 'Убийца добрался до твоего союзника', p);
    } else if (a === 'exchange') {
      const l = live(p);
      const pool = [...l.map((c) => ({ r: c.r, v: c.v })), room.deck.pop()];
      const def = l.map((_, i) => i);
      let picks = await wait(room, { kind: 'exchange', who: p.id, pool, keep: l.length },
        p.connected ? T.exchange : T.away, () => def);
      const ok = Array.isArray(picks) && picks.length === l.length && new Set(picks).size === picks.length &&
        picks.every((i) => Number.isInteger(i) && i >= 0 && i < pool.length);
      if (!ok) picks = def;
      picks.forEach((pi, j) => Object.assign(l[j], pool[pi]));
      pool.forEach((r, i) => { if (!picks.includes(i)) room.deck.push(r); });
      shuffle(room.deck);
      log(room, `${p.name} обменивается с колодой`);
    } else if (a === 'interrogate') {
      const tl = live(t);
      let idx = t.cards.indexOf(tl[0]);
      if (tl.length > 1) {
        idx = await wait(room, { kind: 'show', who: t.id, actor: p.id }, t.connected ? T.show : T.away,
          () => t.cards.indexOf(pick(tl)));
        if (!t.cards[idx] || t.cards[idx].dead) idx = t.cards.indexOf(tl[0]);
      }
      const card = t.cards[idx];
      log(room, `${t.name} показывает одну карту Магу ${p.name}`);
      const swap = await wait(room, { kind: 'inspect', who: p.id, targetId: t.id, card: { r: card.r, v: card.v } },
        p.connected ? T.inspect : T.away, () => false);
      if (swap) {
        room.deck.push({ r: card.r, v: card.v });
        shuffle(room.deck);
        Object.assign(card, room.deck.pop());
        log(room, `${p.name} заставляет ${t.name} сменить карту`, '', 'exchange');
      } else {
        log(room, `${p.name} оставляет карту ${t.name} как есть`);
      }
    }
  } finally {
    if (pay && X.cost) p.coins = Math.max(0, p.coins - X.cost);
    p.reserved = 0;
    push(room);
  }
}

function computeAwards(room) {
  const ps = inGame(room);
  const out = [];
  const best = (f) => ps.slice().sort((a, b) => f(b) - f(a))[0];
  const liar = best((p) => p.st.bluffs);
  if (liar && liar.st.bluffs > 0) out.push({ title: 'Главный лжец', text: `${liar.name}: блефовал ${liar.st.bluffs} раз, пойман ${liar.st.caught}` });
  const eye = best((p) => p.st.goodChallenges);
  if (eye && eye.st.goodChallenges > 0) out.push({ title: 'Зоркий глаз', text: `${eye.name}: поймал на лжи ${eye.st.goodChallenges} раз` });
  const trusting = ps.slice().sort((a, b) => a.st.challenges - b.st.challenges)[0];
  if (trusting) out.push({ title: 'Самый доверчивый', text: trusting.st.challenges === 0 ? `${trusting.name}: ни разу не сказал «Не верю!»` : `${trusting.name}: сказал «Не верю!» всего ${trusting.st.challenges} раз` });
  const rich = best((p) => p.st.gold);
  if (rich && rich.st.gold > 0) out.push({ title: 'Казначей года', text: `${rich.name}: заработал ${rich.st.gold} золотых` });
  const generous = best((p) => p.st.bribes);
  if (generous && generous.st.bribes > 0) out.push({ title: 'Щедрая душа', text: `${generous.name}: раздал взяток на ${generous.st.bribes} золотых` });
  const first = ps.filter((p) => p.st.outRound != null).sort((a, b) => a.st.outRound - b.st.outRound)[0];
  if (first) out.push({ title: 'Первая жертва', text: `${first.name}: пал на ${first.st.outRound}-м круге${first.st.killedBy ? ` от руки ${first.st.killedBy}` : ''}` });
  out.push({ title: 'Длительность', text: `Партия длилась ${room.round} ${room.round % 10 === 1 && room.round % 100 !== 11 ? 'круг' : [2, 3, 4].includes(room.round % 10) && ![12, 13, 14].includes(room.round % 100) ? 'круга' : 'кругов'}` });
  return out;
}

async function runGame(room) {
  room.phase = 'game';
  room.winner = null;
  room.awards = [];
  room.log = [];
  room.round = 1;
  room.deck = shuffle(Object.keys(ROLES).flatMap((r) => [0, 1, 2].map((v) => ({ r, v }))));
  for (const p of room.players) {
    p.coins = 2;
    p.reserved = 0;
    p.bribeRound = 0;
    p.st = newStats();
    p.cards = [{ ...room.deck.pop(), dead: false }, { ...room.deck.pop(), dead: false }];
  }
  room.order = shuffle(room.players.map((p) => p.id));
  room.cur = 0;
  log(room, `Король мёртв. Борьба за трон началась! Первый ход: ${byId(room, room.order[0]).name}`, '', 'start');
  push(room);
  await sleep(1500);

  while (!room.dead && alivePlayers(room).length > 1) {
    const p = byId(room, room.order[room.cur]);
    if (p && alive(p)) await turn(room, p);
    if (room.dead) return;
    if (alivePlayers(room).length > 1) {
      const prev = room.cur;
      do room.cur = (room.cur + 1) % room.order.length;
      while (!byId(room, room.order[room.cur]) || !alive(byId(room, room.order[room.cur])));
      if (room.cur <= prev) room.round++;
    }
    push(room);
  }
  const w = alivePlayers(room)[0];
  room.winner = w ? w.id : null;
  room.awards = computeAwards(room);
  room.phase = 'over';
  if (w) log(room, `Да здравствует король ${w.name}!`, 'good', 'win');
  push(room);
}

// ---------- Подключения ----------
function joinRoom(socket, room, name, token) {
  let p = room.players.find((x) => x.token === token);
  if (p) {
    p.socketId = socket.id;
    p.connected = true;
  } else {
    if (room.phase === 'game') return { err: 'Партия уже идёт. Дождись, пока она закончится.' };
    if (room.players.length >= MAX_PLAYERS) return { err: 'Комната заполнена: максимум 6 игроков.' };
    p = { id: rid(), token, name, socketId: socket.id, connected: true, coins: 0, cards: [], st: newStats() };
    room.players.push(p);
    if (!room.hostId || !byId(room, room.hostId)) room.hostId = p.id;
  }
  socket.data = { code: room.code, pid: p.id };
  socket.join(room.code);
  push(room);
  return { ok: true, code: room.code };
}
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 16) || 'Игрок';
const cleanToken = (t) => String(t || '').slice(0, 64) || rid();

io.on('connection', (socket) => {
  const ctx = () => {
    const d = socket.data || {};
    const room = rooms.get(d.code);
    const p = room && byId(room, d.pid);
    return room && p ? { room, p } : null;
  };

  socket.on('create', (m, cb) => {
    if (typeof cb !== 'function') return;
    const code = newCode();
    const room = { code, players: [], phase: 'lobby', log: [], hostId: null, lastActive: Date.now() };
    rooms.set(code, room);
    cb(joinRoom(socket, room, cleanName(m && m.name), cleanToken(m && m.token)));
  });

  socket.on('practice', (m, cb) => {
    if (typeof cb !== 'function') return;
    const code = newCode();
    const room = { code, players: [], phase: 'lobby', log: [], hostId: null, lastActive: Date.now(), practice: true };
    rooms.set(code, room);
    const res = joinRoom(socket, room, cleanName(m && m.name), cleanToken(m && m.token));
    const n = Math.min(5, Math.max(1, Number(m && m.bots) || 3));
    for (const name of shuffle(BOT_NAMES.slice()).slice(0, n)) {
      room.players.push({ id: rid(), token: rid(), name, bot: true, connected: true, socketId: null, coins: 0, cards: [] });
    }
    cb(res);
    runGame(room).catch((e) => { console.error(e); room.phase = 'over'; push(room); });
  });

  socket.on('join', (m, cb) => {
    if (typeof cb !== 'function') return;
    const room = rooms.get(String((m && m.code) || '').toUpperCase().trim());
    if (!room) return cb({ err: 'Комната не найдена. Проверь код.' });
    cb(joinRoom(socket, room, cleanName(m && m.name), cleanToken(m && m.token)));
  });

  socket.on('addBot', () => {
    const c = ctx();
    if (!c || c.room.hostId !== c.p.id || c.room.phase !== 'lobby' || c.room.players.length >= MAX_PLAYERS) return;
    const used = new Set(c.room.players.map((p) => p.name));
    const name = shuffle(BOT_NAMES.slice()).find((n) => !used.has(n)) || 'Бот';
    c.room.players.push({ id: rid(), token: rid(), name, bot: true, connected: true, socketId: null, coins: 0, cards: [] });
    push(c.room);
  });

  socket.on('removeBot', (id) => {
    const c = ctx();
    if (!c || c.room.hostId !== c.p.id || c.room.phase !== 'lobby') return;
    c.room.players = c.room.players.filter((p) => !(p.bot && p.id === id));
    push(c.room);
  });

  socket.on('start', () => {
    const c = ctx();
    if (!c || c.room.hostId !== c.p.id || c.room.phase === 'game') return;
    const room = c.room;
    room.players = room.players.filter((p) => p.connected);
    if (room.players.length < 2) return;
    room.order = null;
    for (const p of room.players) p.cards = [];
    runGame(room).catch((e) => {
      console.error(e);
      room.phase = 'over';
      push(room);
    });
  });

  socket.on('bribe', (m) => {
    const c = ctx();
    if (!c || !m) return;
    const { room, p } = c;
    if (room.phase !== 'game' || !alive(p) || p.bribeRound === room.round) return;
    const to = byId(room, m.to);
    const n = Number(m.n);
    if (!to || to === p || !alive(to) || !Number.isInteger(n) || n < 1 || n > BRIBE_MAX) return;
    if (p.coins - (p.reserved || 0) < n) return;
    const note = String(m.note || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    p.coins -= n;
    p.bribeRound = room.round;
    p.st.bribes += n;
    gain(room, to, n, p);
    log(room, `${p.name} → ${to.name}: взятка ${n} зол.${note ? ` «${note}»` : ''}`, '', 'steal');
    push(room);
  });

  socket.on('act', (m) => {
    const c = ctx();
    if (!c || !m) return;
    const { room, p } = c;
    const pd = room.pending;
    if (!pd || !room.resolve) return;
    switch (m.type) {
      case 'action': {
        if (pd.kind !== 'action' || pd.who !== p.id) return;
        const X = ACTIONS[m.a];
        if (!X || !Object.prototype.hasOwnProperty.call(ACTIONS, m.a)) return;
        if (X.cost && p.coins < X.cost) return;
        if (p.coins >= 10 && m.a !== 'vote') return;
        let t = null;
        if (X.tgt) {
          t = byId(room, m.t);
          if (!t || t === p || !alive(t)) return;
        }
        room.resolve({ a: m.a, t: t ? t.id : null });
        break;
      }
      case 'challenge':
        if (pd.kind !== 'challenge' || !pd.eligible.includes(p.id) || pd.passed.includes(p.id)) return;
        room.resolve(p.id);
        break;
      case 'pass':
        if ((pd.kind !== 'challenge' && pd.kind !== 'block') || !pd.eligible.includes(p.id) || pd.passed.includes(p.id)) return;
        pd.passed.push(p.id);
        if (pd.passed.length >= pd.eligible.length) room.resolve(null);
        else push(room);
        break;
      case 'block':
        if (pd.kind !== 'block' || !pd.eligible.includes(p.id) || pd.passed.includes(p.id)) return;
        if (!ACTIONS[pd.action].blk.includes(m.role)) return;
        room.resolve({ id: p.id, role: m.role });
        break;
      case 'more': {
        if ((pd.kind !== 'challenge' && pd.kind !== 'block') || !alive(p) || pd.extended.includes(p.id)) return;
        pd.extended.push(p.id);
        pd.deadline += T.more;
        pd.total += T.more;
        clearTimeout(room.timer);
        const fn = room.onTimeout;
        room.timer = setTimeout(() => room.resolve && room.resolve(fn()), pd.deadline - Date.now());
        log(room, `${p.name} просит ещё 30 секунд на спор`, '', 'more');
        push(room);
        break;
      }
      case 'lose':
        if (pd.kind !== 'lose' || pd.who !== p.id) return;
        if (!Number.isInteger(m.i) || !p.cards[m.i] || p.cards[m.i].dead) return;
        room.resolve(m.i);
        break;
      case 'exchange':
        if (pd.kind !== 'exchange' || pd.who !== p.id) return;
        room.resolve(Array.isArray(m.picks) ? m.picks.slice(0, 2) : null);
        break;
      case 'show':
        if (pd.kind !== 'show' || pd.who !== p.id) return;
        if (!Number.isInteger(m.i) || !p.cards[m.i] || p.cards[m.i].dead) return;
        room.resolve(m.i);
        break;
      case 'inspect':
        if (pd.kind !== 'inspect' || pd.who !== p.id) return;
        room.resolve(!!m.swap);
        break;
    }
  });

  socket.on('disconnect', () => {
    const c = ctx();
    if (!c) return;
    const { room, p } = c;
    if (p.socketId !== socket.id) return; // уже переподключился с другой вкладки
    p.connected = false;
    if (room.phase !== 'game') {
      room.players = room.players.filter((x) => x !== p);
      if (room.hostId === p.id) room.hostId = room.players[0] ? room.players[0].id : null;
    }
    if (!room.players.some((x) => !x.bot)) {
      room.dead = true;
      clearTimeout(room.timer);
      if (room.resolve) room.resolve(null);
      rooms.delete(room.code);
      return;
    }
    if (room.practice && !room.players.some((x) => !x.bot && x.connected)) {
      setTimeout(() => {
        if (room.players.some((x) => !x.bot && x.connected)) return;
        room.dead = true;
        clearTimeout(room.timer);
        if (room.resolve) room.resolve(null);
        rooms.delete(room.code);
      }, 2 * 60 * 1000);
    }
    push(room);
  });
});

// Пустые комнаты удаляются через 20 минут
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.players.some((p) => p.connected && !p.bot) && now - room.lastActive > 20 * 60 * 1000) {
      room.dead = true;
      clearTimeout(room.timer);
      if (room.resolve) room.resolve(null);
      rooms.delete(room.code);
    }
  }
}, 60 * 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Игра запущена: http://localhost:${PORT}`));
