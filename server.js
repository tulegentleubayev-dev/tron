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

// ---------- Правила ----------
const ROLES = {
  treasurer: 'Казначей',
  assassin: 'Убийца',
  bandit: 'Разбойник',
  mage: 'Маг',
  paladin: 'Паладин',
};
const ACTIONS = {
  income: { n: 'Доход' },
  aid: { n: 'Иностранная помощь', blk: ['treasurer'] },
  tax: { n: 'Налог', role: 'treasurer' },
  steal: { n: 'Грабёж', role: 'bandit', tgt: true, blk: ['bandit', 'mage'] },
  assassinate: { n: 'Устранение', role: 'assassin', cost: 3, tgt: true, blk: ['paladin'] },
  exchange: { n: 'Обмен', role: 'mage' },
  vote: { n: 'Вотум недоверия', cost: 7, tgt: true },
};
// Сколько секунд даётся на решение
const T = { action: 60000, away: 3000, challenge: 30000, block: 30000, lose: 25000, exchange: 40000, more: 30000 };
const MAX_PLAYERS = 6;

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
        claimant: pd.claimant, role: pd.role, text: pd.text,
        canAct: pd.eligible.includes(me.id) && !pd.passed.includes(me.id),
      });
    } else if (pd.kind === 'block') {
      Object.assign(pending, {
        actor: pd.actor, action: pd.action, text: pd.text, roles: ACTIONS[pd.action].blk,
        canAct: pd.eligible.includes(me.id) && !pd.passed.includes(me.id),
        waitingOn: pd.eligible.filter((id) => !pd.passed.includes(id)),
      });
    } else if (pd.kind === 'lose') {
      pending.reason = pd.who === me.id ? pd.reason : null;
    } else if (pd.kind === 'exchange') {
      pending.keep = pd.keep;
      if (pd.who === me.id) pending.pool = pd.pool;
    }
  }
  return {
    code: room.code,
    you: me.id,
    hostId: room.hostId,
    phase: room.phase,
    cur: room.cur != null && room.order ? room.order[room.cur] : null,
    deckCount: room.deck ? room.deck.length : 0,
    winner: room.winner || null,
    practice: !!room.practice,
    now: Date.now(),
    players: (room.order ? room.order.map((id) => byId(room, id)).filter(Boolean) : room.players)
      .concat(room.order ? room.players.filter((p) => !room.order.includes(p.id)) : [])
      .map((p) => ({
        id: p.id,
        name: p.name,
        coins: p.coins,
        connected: p.connected,
        bot: !!p.bot,
        inGame: p.cards.length > 0,
        alive: alive(p),
        cards: p.cards.map((c) => (p.id === me.id || c.dead ? { r: c.r, v: c.v, dead: c.dead } : { r: null, v: 0, dead: false })),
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

// ---------- Боты для пробной партии ----------
const BOT_NAMES = ['Лорд Морн', 'Леди Вейл', 'Брат Ульрих', 'Старый Гарт', 'Сестра Ирма'];
const PRIO = { assassin: 5, treasurer: 4, paladin: 3, bandit: 2, mage: 1 };
const has = (p, r) => live(p).some((c) => c.r === r);
const chance = (x) => Math.random() < x;

function botAct(room, p) {
  const opps = alivePlayers(room).filter((o) => o !== p)
    .sort((a, b) => live(b).length - live(a).length || b.coins - a.coins);
  const top = opps[0];
  if (p.coins >= 10 || (p.coins >= 7 && chance(0.85))) return { a: 'vote', t: top.id };
  if (p.coins >= 3 && (has(p, 'assassin') || chance(0.12))) return { a: 'assassinate', t: (chance(0.6) ? top : pick(opps)).id };
  if (has(p, 'treasurer') || chance(0.2)) return { a: 'tax' };
  const rich = opps.slice().sort((a, b) => b.coins - a.coins)[0];
  if (rich.coins >= 2 && (has(p, 'bandit') || chance(0.12))) return { a: 'steal', t: rich.id };
  if (has(p, 'mage') && chance(0.4)) return { a: 'exchange' };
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
  if (own) return own;
  const x = pd.action === 'assassinate' ? (live(o).length === 1 ? 0.65 : 0.3) : pd.action === 'steal' ? 0.2 : 0.07;
  return chance(x) ? pick(rs) : null;
}
function botsRespond(room) {
  const pd = room.pending;
  if (!pd) return;
  const later = (ms, fn) => setTimeout(() => { if (room.pending === pd && room.resolve) fn(); }, ms);
  const bot = (id) => { const p = byId(room, id); return p && p.bot ? p : null; };
  if (pd.kind === 'action' && bot(pd.who)) later(1100, () => room.resolve(botAct(room, bot(pd.who))));
  else if (pd.kind === 'lose' && bot(pd.who)) later(700, () => {
    const p = bot(pd.who);
    const c = live(p).sort((a, b) => PRIO[a.r] - PRIO[b.r])[0];
    room.resolve(p.cards.indexOf(c));
  });
  else if (pd.kind === 'exchange' && bot(pd.who)) later(900, () => {
    room.resolve(pd.pool.map((r, i) => i).sort((x, y) => PRIO[pd.pool[y].r] - PRIO[pd.pool[x].r]).slice(0, pd.keep));
  });
  else if (pd.kind === 'challenge' || pd.kind === 'block') {
    for (const id of pd.eligible) {
      const o = bot(id);
      if (!o) continue;
      later(500 + Math.random() * 1500, () => {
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

async function loseCard(room, p, reason) {
  const l = live(p);
  if (!l.length) return;
  let c = l[0];
  if (l.length > 1) {
    const idx = await wait(room, { kind: 'lose', who: p.id, reason }, p.connected ? T.lose : T.away,
      () => p.cards.indexOf(pick(l)));
    c = p.cards[idx] && !p.cards[idx].dead ? p.cards[idx] : l[0];
  }
  c.dead = true;
  log(room, `${p.name} теряет союзника: ${ROLES[c.r]}`, 'bad', alive(p) ? 'lose' : '');
  if (!alive(p)) log(room, `${p.name} выбывает из борьбы за трон`, 'bad', 'out');
  push(room);
  await sleep(600);
}

async function askChallenge(room, claimant, role, text, action = null, target = null) {
  const eligible = alivePlayers(room).filter((p) => p !== claimant && p.connected).map((p) => p.id);
  if (!eligible.length) return null;
  const id = await wait(room, { kind: 'challenge', claimant: claimant.id, role, text, eligible, passed: [], action, targetId: target ? target.id : null },
    T.challenge, () => null);
  return id ? byId(room, id) : null;
}

async function resolveChallenge(room, claimant, role, challenger) {
  log(room, `${challenger.name}: «Не верю!»`, '', 'challenge');
  push(room);
  await sleep(700);
  const c = live(claimant).find((x) => x.r === role);
  if (c) {
    io.to(room.code).emit('reveal', { name: claimant.name, role, v: c.v, truth: true });
    log(room, `${claimant.name} показывает карту: ${ROLES[role]}. Это правда!`, 'good', 'truth');
    room.deck.push({ r: c.r, v: c.v });
    shuffle(room.deck);
    Object.assign(c, room.deck.pop());
    push(room);
    await sleep(1600);
    await loseCard(room, challenger, 'Ты не поверил, а это была правда');
    return true;
  }
  io.to(room.code).emit('reveal', { name: claimant.name, role, truth: false });
  log(room, `${claimant.name}: блеф раскрыт!`, 'good', 'bluff');
  push(room);
  await sleep(1600);
  await loseCard(room, claimant, 'Тебя поймали на блефе');
  return false;
}

async function askBlock(room, actor, a, target, text) {
  const cands = a === 'aid' ? alivePlayers(room).filter((p) => p !== actor) : [target];
  const eligible = cands.filter((p) => p.connected && alive(p)).map((p) => p.id);
  if (!eligible.length) return null;
  const r = await wait(room, { kind: 'block', actor: actor.id, action: a, text, eligible, passed: [] },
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
  log(room, `${p.name}: ${X.n}${t ? ' → ' + t.name : ''}${X.role ? ` (заявляет: ${ROLES[X.role]})` : ''}`, '',
    { vote: 'vote', assassinate: 'assassin', steal: 'steal', exchange: 'exchange' }[a] || 'act');
  if (X.cost) p.coins -= X.cost;
  push(room);

  const what = `${p.name}: ${X.n}${t ? ' → ' + t.name : ''}`;
  if (X.role) {
    const ch = await askChallenge(room, p, X.role, `${what}. Заявляет, что он ${ROLES[X.role]}.`, a, t);
    if (ch && !(await resolveChallenge(room, p, X.role, ch))) {
      if (a === 'assassinate') p.coins += 3;
      log(room, `Действие «${X.n}» отменено`);
      return;
    }
  }
  if (!alive(p) || (t && !alive(t))) return;

  if (X.blk) {
    const b = await askBlock(room, p, a, t, `${what}.`);
    if (b) {
      log(room, `${b.p.name} блокирует (заявляет: ${ROLES[b.r]})`, '', 'block');
      push(room);
      const ch = await askChallenge(room, b.p, b.r, `${b.p.name} блокирует «${X.n}», заявляя, что он ${ROLES[b.r]}.`, 'block', p);
      if (!ch || (await resolveChallenge(room, b.p, b.r, ch))) {
        log(room, `Действие «${X.n}» отменено`);
        return;
      }
    }
  }
  if (!alive(p) || (t && !alive(t))) return;

  if (a === 'income') p.coins += 1;
  else if (a === 'aid') p.coins += 2;
  else if (a === 'tax') p.coins += 3;
  else if (a === 'steal') {
    const n = Math.min(2, t.coins);
    t.coins -= n;
    p.coins += n;
    log(room, `Грабёж: ${p.name} +${n}, ${t.name} −${n} золотых`);
  } else if (a === 'vote') await loseCard(room, t, 'Совет вынес тебе Вотум недоверия');
  else if (a === 'assassinate') await loseCard(room, t, 'Убийца добрался до твоего союзника');
  else if (a === 'exchange') {
    const l = live(p);
    const pool = [...l.map((c) => ({ r: c.r, v: c.v })), room.deck.pop(), room.deck.pop()];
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
  }
  push(room);
}

async function runGame(room) {
  room.phase = 'game';
  room.winner = null;
  room.log = [];
  room.deck = shuffle(Object.keys(ROLES).flatMap((r) => [0, 1, 2].map((v) => ({ r, v }))));
  for (const p of room.players) {
    p.coins = 2;
    p.cards = [{ ...room.deck.pop(), dead: false }, { ...room.deck.pop(), dead: false }];
  }
  room.order = shuffle(room.players.map((p) => p.id));
  room.cur = 0;
  log(room, `Король мёртв. Борьба за трон началась! Первый ход: ${byId(room, room.order[0]).name}`, '', 'start');
  push(room);

  while (!room.dead && alivePlayers(room).length > 1) {
    const p = byId(room, room.order[room.cur]);
    if (p && alive(p)) await turn(room, p);
    if (room.dead) return;
    if (alivePlayers(room).length > 1) {
      do room.cur = (room.cur + 1) % room.order.length;
      while (!byId(room, room.order[room.cur]) || !alive(byId(room, room.order[room.cur])));
    }
    push(room);
  }
  const w = alivePlayers(room)[0];
  room.phase = 'over';
  room.winner = w ? w.id : null;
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
    p = { id: rid(), token, name, socketId: socket.id, connected: true, coins: 0, cards: [] };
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
