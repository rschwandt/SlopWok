// Alle /api-Routen. Jede Route bekommt einen Kontext { db, user, hh, members, params, query, body, today } und gibt ein JSON-Objekt zurück.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { validateDish, SLOTS } from '../shared/dish.js';
import * as L from './logic.js';
import { sendPush, generateVapidKeys } from './push.js';
import { makeAuto } from './auto.js';
import { LIMITS, readPhoto } from './photo.js';
import { makeSwipe, nextWeek } from './swipe.js';
import { wokiState, reminderLine } from '../shared/woki-state.js';

const scrypt = promisify(crypto.scrypt);

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg, status = 400) => { throw new HttpError(status, msg); };

// ---------- Hilfen ----------
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + (await scrypt(pw, salt, 32)).toString('hex');
}
async function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const h = await scrypt(pw, Buffer.from(salt, 'hex'), 32);
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
}
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const inviteCode = () => Array.from(crypto.randomBytes(8), b => CODE_CHARS[b % CODE_CHARS.length]).join('');
const text = (v, max, min = 0) => {
  const s = typeof v === 'string' ? v.trim().slice(0, max) : '';
  if (s.length < min) bad('Eingabe fehlt oder ist zu kurz.');
  return s;
};
const int = v => (Number.isInteger(Number(v)) ? Number(v) : bad('Ungültige Kennung.'));
function cents(v) {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/\s|€/g, '').replace(',', '.'));
  const c = Math.round(n * 100);
  if (!(c > 0 && c <= 1e7)) bad('Bitte einen Betrag größer 0 angeben.');
  return c;
}
const date = v => (L.isIso(v) ? v : bad('Ungültiges Datum.'));
const MEAL_SLOTS = [...SLOTS, 'extra'];
const MAX_PHOTOS = 300; // je Haushalt, höchstens rund 160 MB
// Gemeinsam gegessen (und für andere ausgewählt) wird nur das warme Gericht – und sein Rest am Folgetag.
// Frühstück, Mittag, Snack und Extras plant jede Person nur für sich.
const SOLO_MSG = 'Zusammen esst ihr nur das warme Gericht. Frühstück, Mittag, Snack und Extras plant jede Person für sich.';
const isShared = m => m.slot === 'dinner' || !!m.leftover_of;

const publicUser = u => ({ id: u.id, name: u.name, display: u.display });
const membersOf = (db, hhId) => db.all('SELECT * FROM users WHERE household_id = ? ORDER BY id', hhId);

function createHousehold(db, name) {
  return db.insert('INSERT INTO households (name, invite, settings, created) VALUES (?, ?, ?, ?)', name, inviteCode(), '{}', Date.now());
}

// Nutzer aus allen künftigen Mahlzeiten eines Haushalts nehmen; Mahlzeiten ohne Esser verschwinden.
function removeFromFutureMeals(db, userId, hhId, today) {
  db.run('DELETE FROM meal_eaters WHERE user_id = ? AND meal_id IN (SELECT id FROM meals WHERE household_id = ? AND date >= ?)', userId, hhId, today);
  db.run('UPDATE meals SET cook_id = NULL WHERE cook_id = ? AND household_id = ? AND date >= ?', userId, hhId, today);
  db.run('DELETE FROM meals WHERE household_id = ? AND date >= ? AND id NOT IN (SELECT meal_id FROM meal_eaters)', hhId, today);
}
// Haushaltswechsel. War man allein, zieht der eigene Plan mit um und der leere Haushalt wird gelöscht.
function moveUser(db, user, targetHhId, today) {
  const old = user.household_id;
  // Selbst hochgeladene Fotos kommen mit, die der anderen nie. Was der Zielhaushalt schon hat, behält Vorrang.
  db.run(`INSERT OR IGNORE INTO dish_photos (household_id, dish_id, rev, by_id, created, thumb, full)
          SELECT ?, p.dish_id, p.rev, p.by_id, p.created, p.thumb, p.full FROM dish_photos p JOIN dishes d ON d.id = p.dish_id
          WHERE p.household_id = ? AND p.by_id = ? AND d.deleted = 0 AND (d.key IS NOT NULL OR d.owner_id = ?)`, targetHhId, old, user.id, user.id);
  db.run('UPDATE users SET household_id = ? WHERE id = ?', targetHhId, user.id);
  const left = db.get('SELECT COUNT(*) AS n FROM users WHERE household_id = ?', old).n;
  if (left === 0) {
    db.run('UPDATE meals SET household_id = ? WHERE household_id = ?', targetHhId, old);
    db.run('DELETE FROM households WHERE id = ?', old);
    // Der mitgebrachte Vorschlagsplan darf kein zweites warmes Gericht neben dem des Haushalts aufmachen
    L.mergeAutoDinners(db, targetHhId, today);
  } else {
    removeFromFutureMeals(db, user.id, old, today);
    db.run('UPDATE trips SET shopper_id = NULL WHERE shopper_id = ? AND household_id = ? AND done_at IS NULL', user.id, old);
  }
}

export function createApi(db, cfg = {}) {
  let vapid = db.kv.get('vapid');
  if (!vapid) db.kv.set('vapid', (vapid = generateVapidKeys()));
  const subject = cfg.vapidSubject || 'mailto:admin@example.com';
  const pushFetch = cfg.pushFetch || fetch;
  // Darf viewer den Fortschritt von target sehen? Stufen: niemand, Haushalt, Haushalt und Freunde, alle.
  const canSee = (viewer, target) => {
    if (viewer.id === target.id) return true;
    const share = L.userSettings(target).share;
    if (share === 'all') return true;
    if (share === 'none') return false;
    if (viewer.household_id === target.household_id) return true;
    return share === 'friends' && L.areFriends(db, viewer.id, target.id);
  };
  const auto = makeAuto(db);
  const swipe = makeSwipe(db, auto);

  // Push an alle Geräte einer Person, ohne darauf zu warten. Abgelaufene Abos fliegen raus.
  function pushTo(userId, payload) {
    const subs = db.all('SELECT * FROM push_subs WHERE user_id = ?', userId);
    const jobs = subs.map(async s => {
      const r = await sendPush(s, payload, vapid, subject, pushFetch);
      if (r === 'gone') db.run('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
      return r;
    });
    const all = Promise.all(jobs).catch(() => []);
    if (cfg.onPush) cfg.onPush(all);
    return all;
  }
  // Benachrichtigung speichern (Neuigkeiten unter „Leute“) und als Push verschicken.
  function notify(userId, fromId, kind, msg, title) {
    db.run('INSERT INTO notifications (user_id, from_id, kind, text, created) VALUES (?, ?, ?, ?, ?)', userId, fromId, kind, msg, Date.now());
    db.run('DELETE FROM notifications WHERE user_id = ? AND id NOT IN (SELECT id FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 100)', userId, userId);
    return pushTo(userId, { title: title || 'SlopWok', body: msg, tag: kind, url: kind === 'nudge' ? '/#today' : '/#people' });
  }

  // ---------- Woki ----------
  // Wokis Verfassung aus den letzten 7 Tagen (shared/woki-state.js). null, wenn die Person das abgeschaltet hat;
  // force: trotzdem berechnen (für die Erinnerung).
  function wokiOf(user, today, force = false) {
    const s = L.userSettings(user);
    if (!s.woki && !force) return null;
    const pr = L.progress(db, user, L.addDays(today, -7), today);
    // Tag der Anmeldung in der Zeitzone der Person, nicht in UTC (sonst zählt nach Mitternacht der Vortag als verpasst)
    return wokiState({ days: pr.days, pGoal: pr.pGoal, kGoal: pr.kGoal, goal: s.profile?.goal, since: localNow(new Date(user.created), s.tz).date, today });
  }
  // Datum und Minute des Tages in der Zeitzone der Person (vom Gerät gemeldet, sonst die des Servers)
  function localNow(now, tz) {
    let f;
    try { f = new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
    catch { f = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
    const p = Object.fromEntries(f.formatToParts(now).map(x => [x.type, x.value]));
    return { date: p.year + '-' + p.month + '-' + p.day, minutes: +p.hour * 60 + +p.minute };
  }
  // Tägliche Erinnerung, läuft jede Minute (server/index.js). Höchstens eine pro Person und Tag, ab der gewählten
  // Uhrzeit bis drei Stunden danach (nach einem Ausfall wird nichts nachts nachgeholt). Woki meldet sich nur,
  // wenn es etwas zu sagen gibt. Erinnerungen landen nicht unter Neuigkeiten.
  const REMIND_WINDOW = 180;
  function remind(now = new Date()) {
    const jobs = [];
    for (const u of db.all('SELECT * FROM users WHERE id IN (SELECT user_id FROM push_subs)')) {
      const s = L.userSettings(u);
      if (!s.remind) continue;
      const { date: day, minutes } = localNow(now, s.tz);
      const [h, m] = s.remind.split(':').map(Number);
      if (minutes < h * 60 + m || minutes > h * 60 + m + REMIND_WINDOW) continue;
      if (db.get('SELECT 1 FROM woki_reminders WHERE user_id = ? AND date = ?', u.id, day)) continue;
      db.run('INSERT INTO woki_reminders (user_id, date) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET date = excluded.date', u.id, day);
      const msg = reminderLine(wokiOf(u, day, true), L.streak(db, u, day));
      if (msg) jobs.push(pushTo(u.id, { title: 'Woki', body: msg, tag: 'woki', url: '/#today' }).then(r => ({ userId: u.id, msg, r })));
    }
    return Promise.all(jobs);
  }

  function mePayload(user, today) {
    const hh = db.get('SELECT * FROM households WHERE id = ?', user.household_id);
    return {
      user: { ...publicUser(user), settings: L.userSettings(user) },
      household: { id: hh.id, name: hh.name, invite: hh.invite, settings: L.hhSettings(hh), members: membersOf(db, hh.id).map(m => ({ ...publicUser(m), portion: L.userSettings(m).portion })) },
      swipeWeek: db.get('SELECT MAX(week) AS w FROM swipes WHERE user_id = ?', user.id).w, // zuletzt geswipete Woche
      unread: db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0', user.id).n,
      // jüngster ungelesener Anstupser der letzten 24 Stunden, für Woki auf „Heute"
      nudge: db.get("SELECT text, created FROM notifications WHERE user_id = ? AND kind = 'nudge' AND read = 0 AND created > ? ORDER BY id DESC LIMIT 1", user.id, Date.now() - 864e5) || null,
      woki: wokiOf(user, today),
      invites: openInvites(user.id, today || L.isoOf(Date.now())).length, // offene Einladungen zum Essen
      vapidKey: vapid.publicKey,
      template: db.kv.get('template')?.name || null
    };
  }
  function startSession(user) {
    const token = crypto.randomBytes(32).toString('base64url');
    db.run('INSERT INTO sessions (token, user_id, created) VALUES (?, ?, ?)', sha(token), user.id, Date.now());
    return token;
  }

  const routes = [];
  const route = (method, path, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler, open: !!opts.open });
  };

  // ---------- Konto ----------
  route('POST', '/api/register', async c => {
    if (cfg.registrationCode && c.body.code !== cfg.registrationCode) bad('Der Registrierungscode stimmt nicht.', 403);
    const name = text(c.body.name, 24).toLowerCase();
    if (!/^[a-z0-9_.-]{3,24}$/.test(name)) bad('Benutzername: 3–24 Zeichen, nur Buchstaben, Ziffern, Punkt, Strich und Unterstrich.');
    const display = text(c.body.display, 40) || name;
    if (typeof c.body.password !== 'string' || c.body.password.length < 8) bad('Das Passwort braucht mindestens 8 Zeichen.');
    if (c.body.password.length > 200) bad('Das Passwort ist zu lang.');
    let target = null;
    const invite = text(c.body.invite, 16).toUpperCase();
    if (invite) target = db.get('SELECT * FROM households WHERE invite = ?', invite) || bad('Diesen Einladungscode gibt es nicht.');
    if (db.get('SELECT 1 FROM users WHERE name = ?', name)) bad('Der Benutzername ist schon vergeben.', 409);
    const pass = await hashPassword(c.body.password);
    const id = db.tx(() => {
      if (db.get('SELECT 1 FROM users WHERE name = ?', name)) bad('Der Benutzername ist schon vergeben.', 409);
      const hhId = target ? target.id : createHousehold(db, 'Haushalt von ' + display);
      return db.insert('INSERT INTO users (name, display, pass, settings, household_id, created) VALUES (?, ?, ?, ?, ?, ?)', name, display, pass, '{}', hhId, Date.now());
    });
    const user = db.get('SELECT * FROM users WHERE id = ?', id);
    if (target) for (const m of membersOf(db, target.id)) if (m.id !== id) notify(m.id, id, 'household', display + ' ist eurem Haushalt beigetreten.');
    return { ...mePayload(user, c.today), _session: startSession(user) };
  }, { open: true });

  route('POST', '/api/login', async c => {
    const user = db.get('SELECT * FROM users WHERE name = ?', text(c.body.name, 24));
    const ok = user && typeof c.body.password === 'string' && await checkPassword(c.body.password.slice(0, 200), user.pass);
    if (!ok) bad('Benutzername oder Passwort stimmt nicht.', 401);
    return { ...mePayload(user, c.today), _session: startSession(user) };
  }, { open: true });

  route('POST', '/api/logout', c => {
    if (c.token) db.run('DELETE FROM sessions WHERE token = ?', sha(c.token));
    return { _session: '' };
  }, { open: true });

  route('GET', '/api/config', () => ({ registrationCode: !!cfg.registrationCode }), { open: true });
  route('GET', '/api/me', c => mePayload(c.user, c.today));
  route('GET', '/api/woki', c => ({ woki: wokiOf(c.user, c.today) }));

  route('PATCH', '/api/me', async c => {
    const b = c.body, s = L.userSettings(c.user);
    if (b.display != null) db.run('UPDATE users SET display = ? WHERE id = ?', text(b.display, 40, 1), c.user.id);
    if (b.settings && typeof b.settings === 'object') {
      const n = b.settings;
      if (n.pGoal != null) s.pGoal = Math.min(400, Math.max(20, Math.round(+n.pGoal) || s.pGoal));
      if (n.kGoal != null) s.kGoal = Math.min(8000, Math.max(800, Math.round(+n.kGoal) || s.kGoal));
      if (n.portion != null && +n.portion >= 0.5 && +n.portion <= 4) s.portion = Math.round(+n.portion * 4) / 4;
      if (['none', 'household', 'friends', 'all'].includes(n.share)) s.share = n.share;
      if (typeof n.nudge === 'boolean') s.nudge = n.nudge;
      if (['manual', 'auto'].includes(n.mode)) s.mode = n.mode;
      if (Array.isArray(n.autoSlots)) s.autoSlots = SLOTS.filter(x => n.autoSlots.includes(x));
      if (typeof n.autoLeftover === 'boolean') s.autoLeftover = n.autoLeftover;
      if (typeof n.photos === 'boolean') s.photos = n.photos;
      if (typeof n.woki === 'boolean') s.woki = n.woki;
      if (n.remind === null || (typeof n.remind === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(n.remind))) s.remind = n.remind;
      if (typeof n.tz === 'string' && n.tz.length <= 64) { try { new Intl.DateTimeFormat('en', { timeZone: n.tz }); s.tz = n.tz; } catch {} }
      if (n.profile === null) s.profile = null;
      else if (n.profile && typeof n.profile === 'object') {
        const p = n.profile, within = (v, lo, hi) => (Number(v) >= lo && Number(v) <= hi ? Math.round(Number(v) * 10) / 10 : bad('Bitte die Angaben prüfen.'));
        s.profile = {
          weight: within(p.weight, 30, 300), height: within(p.height, 120, 230), age: within(p.age, 14, 99),
          sex: ['m', 'f', 'x'].includes(p.sex) ? p.sex : 'x', activity: within(p.activity, 1, 4),
          goal: ['lose', 'keep', 'gain', 'muscle'].includes(p.goal) ? p.goal : 'keep'
        };
      }
      db.run('UPDATE users SET settings = ? WHERE id = ?', JSON.stringify(s), c.user.id);
    }
    if (b.password != null) {
      if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200) bad('Das neue Passwort braucht mindestens 8 Zeichen.');
      if (typeof b.oldPassword !== 'string' || !(await checkPassword(b.oldPassword, c.user.pass))) bad('Das bisherige Passwort stimmt nicht.', 403);
      db.run('UPDATE users SET pass = ? WHERE id = ?', await hashPassword(b.password), c.user.id);
      db.run('DELETE FROM sessions WHERE user_id = ? AND token != ?', c.user.id, sha(c.token));
    }
    return mePayload(db.get('SELECT * FROM users WHERE id = ?', c.user.id), c.today);
  });

  // ---------- Haushalt ----------
  route('PATCH', '/api/household', c => {
    const s = L.hhSettings(c.hh);
    if (c.body.name != null) db.run('UPDATE households SET name = ? WHERE id = ?', text(c.body.name, 60, 1), c.hh.id);
    const n = c.body.settings;
    if (n && typeof n === 'object') {
      if (Array.isArray(n.shopDays)) {
        const days = [...new Set(n.shopDays.map(Number).filter(d => d >= 0 && d <= 6))].sort();
        if (days.length) s.shopDays = days;
      }
      if (['equal', 'usage'].includes(n.split)) s.split = n.split;
      db.run('UPDATE households SET settings = ? WHERE id = ?', JSON.stringify(s), c.hh.id);
    }
    return mePayload(c.user, c.today);
  });
  route('POST', '/api/household/invite', c => {
    db.run('UPDATE households SET invite = ? WHERE id = ?', inviteCode(), c.hh.id);
    return mePayload(c.user, c.today);
  });
  route('POST', '/api/household/join', c => {
    const target = db.get('SELECT * FROM households WHERE invite = ?', text(c.body.code, 16).toUpperCase()) || bad('Diesen Einladungscode gibt es nicht.', 404);
    if (target.id === c.hh.id) bad('Du bist schon in diesem Haushalt.');
    db.tx(() => {
      moveUser(db, c.user, target.id, c.today);
      for (const hhId of [c.hh.id, target.id]) swipe.replan(hhId, c.today, c.user.id);
    });
    for (const m of membersOf(db, target.id)) if (m.id !== c.user.id) notify(m.id, c.user.id, 'household', c.user.display + ' ist eurem Haushalt beigetreten.');
    return mePayload(db.get('SELECT * FROM users WHERE id = ?', c.user.id), c.today);
  });
  route('POST', '/api/household/leave', c => {
    if (c.members.length < 2) bad('Du bist allein in diesem Haushalt.');
    db.tx(() => {
      const own = createHousehold(db, 'Haushalt von ' + c.user.display);
      moveUser(db, c.user, own, c.today);
      for (const hhId of [c.hh.id, own]) swipe.replan(hhId, c.today, c.user.id);
    });
    return mePayload(db.get('SELECT * FROM users WHERE id = ?', c.user.id), c.today);
  });

  // ---------- Gerichte ----------
  const dishOut = (r, userId) => ({ id: r.id, owner: r.owner_id, ownerName: r.owner_display || null, mine: r.owner_id === userId, builtin: r.owner_id == null && !!r.key, ...JSON.parse(r.data), photo: r.photo_rev });
  const DISH_SQL = `SELECT d.*, u.display AS owner_display, p.rev AS photo_rev FROM dishes d LEFT JOIN users u ON u.id = d.owner_id
    LEFT JOIN dish_photos p ON p.dish_id = d.id AND p.household_id = ?
    WHERE d.deleted = 0 AND (d.key IS NOT NULL OR d.owner_id IN (SELECT id FROM users WHERE household_id = ?))`;
  const visibleDish = (c, id) => db.get(DISH_SQL + ' AND d.id = ?', c.hh.id, c.hh.id, id);

  route('GET', '/api/dishes', c => ({
    dishes: db.all(DISH_SQL + ' ORDER BY d.name COLLATE NOCASE', c.hh.id, c.hh.id)
      .map(r => dishOut(r, c.user.id)),
    basicInfo: db.kv.get('basicInfo') || {}
  }));
  const insertDish = (c, dish) => db.insert('INSERT INTO dishes (owner_id, name, slot, data, created) VALUES (?, ?, ?, ?, ?)', c.user.id, dish.name, dish.slot, JSON.stringify(dish), Date.now());
  route('POST', '/api/dishes', c => {
    const { dish, errors } = validateDish(c.body);
    if (!dish) bad(errors.join(' '));
    return { dish: dishOut(visibleDish(c, insertDish(c, dish)), c.user.id) };
  });
  route('POST', '/api/dishes/import', c => {
    const items = Array.isArray(c.body.items) ? c.body.items : bad('„items" fehlt.');
    if (items.length > 100) bad('Höchstens 100 Gerichte pro Import.');
    const checked = items.map(validateDish);
    const failed = checked.map((r, i) => ({ index: i, name: items[i]?.name || '', errors: r.errors })).filter(r => r.errors.length);
    if (failed.length) return { created: [], failed };
    const ids = db.tx(() => checked.map(r => insertDish(c, r.dish)));
    return { created: ids.map(id => dishOut(visibleDish(c, id), c.user.id)), failed: [] };
  });
  route('PUT', '/api/dishes/:id', c => {
    const row = visibleDish(c, int(c.params.id)) || bad('Gericht nicht gefunden.', 404);
    if (row.owner_id !== c.user.id) bad('Nur wer das Gericht angelegt hat, kann es ändern.', 403);
    const { dish, errors } = validateDish(c.body);
    if (!dish) bad(errors.join(' '));
    db.run('UPDATE dishes SET name = ?, slot = ?, data = ? WHERE id = ?', dish.name, dish.slot, JSON.stringify(dish), row.id);
    return { dish: dishOut(visibleDish(c, row.id), c.user.id) };
  });
  route('DELETE', '/api/dishes/:id', c => {
    const row = visibleDish(c, int(c.params.id)) || bad('Gericht nicht gefunden.', 404);
    if (row.owner_id !== c.user.id) bad('Nur wer das Gericht angelegt hat, kann es löschen.', 403);
    db.tx(() => {
      db.run('UPDATE dishes SET deleted = 1 WHERE id = ?', row.id); // geplante Mahlzeiten behalten ihr Gericht
      // … außer den noch vorläufigen Matches der kommenden Woche
      if (db.get('SELECT 1 FROM swipes WHERE dish_id = ? AND week = ?', row.id, nextWeek(c.today))) swipe.replan(c.hh.id, c.today, c.user.id);
    });
    db.run('DELETE FROM dish_photos WHERE dish_id = ? AND household_id NOT IN (SELECT household_id FROM meals WHERE dish_id = ?)', row.id, row.id); // … und dessen Foto
    return { ok: true };
  });

  // ---------- Fotos zu Gerichten (Opt-in je Konto, ein Foto je Haushalt) ----------
  const photosOnly = c => { if (!L.userSettings(c.user).photos) bad('Fotos sind ausgeschaltet. Du schaltest sie unter Einstellungen › Optionen ein.', 403); };
  route('GET', '/api/dishes/:id/photo/:rev', c => {
    const col = c.query.size === 'thumb' ? 'thumb' : 'full';
    const row = db.get(`SELECT ${col} AS img FROM dish_photos WHERE household_id = ? AND dish_id = ? AND rev = ?`, c.hh.id, int(c.params.id), c.params.rev) || bad('Foto nicht gefunden.', 404);
    return { _jpeg: Buffer.from(row.img) };
  });
  route('PUT', '/api/dishes/:id/photo', c => {
    photosOnly(c);
    const dish = visibleDish(c, int(c.params.id)) || bad('Gericht nicht gefunden.', 404);
    let img;
    if (c.body.copyFrom != null) {
      // Beim Anpassen als eigenes Gericht. by_id bleibt, sonst zöge ein fremdes Foto beim Haushaltswechsel mit um.
      img = db.get('SELECT thumb, full, by_id FROM dish_photos WHERE household_id = ? AND dish_id = ?', c.hh.id, int(c.body.copyFrom)) || bad('Foto nicht gefunden.', 404);
    } else {
      img = { thumb: readPhoto(c.body.thumb, LIMITS.thumb), full: readPhoto(c.body.full, LIMITS.full), by_id: c.user.id };
      if (!img.thumb || !img.full) bad('Das Foto ist kein gültiges JPEG oder zu groß.');
    }
    if (db.get('SELECT COUNT(*) AS n FROM dish_photos WHERE household_id = ? AND dish_id != ?', c.hh.id, dish.id).n >= MAX_PHOTOS) bad('Euer Haushalt hat schon ' + MAX_PHOTOS + ' Fotos. Entfernt erst eins.');
    const rev = crypto.randomBytes(8).toString('hex');
    db.run(`INSERT INTO dish_photos (household_id, dish_id, rev, by_id, created, thumb, full) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (household_id, dish_id) DO UPDATE SET rev = excluded.rev, by_id = excluded.by_id, created = excluded.created, thumb = excluded.thumb, full = excluded.full`,
      c.hh.id, dish.id, rev, img.by_id, Date.now(), img.thumb, img.full);
    return { photo: rev };
  });
  route('DELETE', '/api/dishes/:id/photo', c => {
    photosOnly(c);
    db.run('DELETE FROM dish_photos WHERE household_id = ? AND dish_id = ?', c.hh.id, int(c.params.id));
    return { photo: null };
  });

  // ---------- Mahlzeiten ----------
  const memberIds = c => new Set(c.members.map(m => m.id));
  function eatersIn(c, list, allowEmpty) {
    if (!Array.isArray(list)) bad('„eaters" fehlt.');
    const ids = memberIds(c), seen = new Set(), out = [];
    for (const e of list) {
      const userId = int(e.userId), portions = Math.round(Number(e.portions) * 4) / 4;
      if (!ids.has(userId)) bad('Mitesser gehören nicht zum Haushalt.');
      if (!(portions >= 0.25 && portions <= 10)) bad('Portionen müssen zwischen ¼ und 10 liegen.');
      if (seen.has(userId)) continue;
      seen.add(userId); out.push({ userId, portions });
    }
    if (!out.length && !allowEmpty) bad('Mindestens eine Person muss mitessen.');
    return out;
  }
  const hhMeal = (c, id) => db.get('SELECT * FROM meals WHERE id = ? AND household_id = ?', int(id), c.hh.id) || bad('Mahlzeit nicht gefunden.', 404);
  function setEaters(mealId, eaters) {
    const old = new Map(db.all('SELECT user_id, eaten, actual FROM meal_eaters WHERE meal_id = ?', mealId).map(r => [r.user_id, r]));
    db.run('DELETE FROM meal_eaters WHERE meal_id = ?', mealId);
    for (const e of eaters) db.run('INSERT INTO meal_eaters (meal_id, user_id, portions, eaten, actual) VALUES (?, ?, ?, ?, ?)', mealId, e.userId, e.portions, old.get(e.userId)?.eaten || 0, old.get(e.userId)?.actual || null);
  }
  function setLeftover(c, meal, eaters) {
    db.run('DELETE FROM meals WHERE leftover_of = ?', meal.id);
    // Der Rest wird neu verteilt: weitergegebene Portionen von „anders gegessen“ stecken nicht mehr darin
    for (const e of db.all("SELECT user_id, actual FROM meal_eaters WHERE meal_id = ? AND actual LIKE '%\"kept\"%'", meal.id))
      db.run('UPDATE meal_eaters SET actual = ? WHERE meal_id = ? AND user_id = ?', JSON.stringify({ ...JSON.parse(e.actual), kept: 0 }), meal.id, e.user_id);
    if (!eaters.length) return;
    const id = db.insert('INSERT INTO meals (household_id, date, slot, dish_id, leftover_of, created_by, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      c.hh.id, L.addDays(meal.date, 1), 'lunch', meal.dish_id, meal.id, c.user.id, Date.now());
    setEaters(id, eaters);
  }
  // Was jemand von den Mahlzeiten des Haushalts sehen darf: die eigenen und die gemeinsamen. Das „gegessen“ der
  // anderen gehört zu deren Fortschritt und folgt deren Privatsphäre-Einstellung.
  function forViewer(c, meals) {
    const shows = new Set([c.user.id, ...c.members.filter(u => canSee(c.user, u)).map(u => u.id)]);
    return meals
      .filter(m => isShared({ slot: m.slot, leftover_of: m.leftoverOf }) || m.eaters.some(e => e.userId === c.user.id))
      // Was jemand stattdessen gegessen hat, sieht nur diese Person
      .map(m => ({ ...m, eaters: m.eaters.map(e => ({ ...e, eaten: shows.has(e.userId) && e.eaten, actual: e.userId === c.user.id ? e.actual : null })) }));
  }
  const oneMeal = (c, id) => forViewer(c, L.loadMeals(db, 'm.id = ?', [id]))[0] || null;
  // Eigene Mahlzeit einer anderen Person? Dann darf man sie weder ändern noch löschen.
  function ownOnly(c, m) {
    if (isShared(m)) return;
    if (!db.get('SELECT 1 FROM meal_eaters WHERE meal_id = ? AND user_id = ?', m.id, c.user.id)) bad('Das ist die Mahlzeit von jemand anderem.', 403);
  }
  const soloEaters = (c, eaters) => { if (eaters.length > 1 || (eaters[0] && eaters[0].userId !== c.user.id)) bad(SOLO_MSG); };

  route('GET', '/api/meals', c => {
    const from = date(c.query.from), to = date(c.query.to);
    if (L.diffDays(from, to) < 0 || L.diffDays(from, to) > 62) bad('Zeitraum zu groß.');
    auto.fill(c, to);
    const own = forViewer(c, L.mealsInRange(db, c.hh.id, from, to));
    return { meals: [...own, ...guestMeals(c, from, to)].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id) };
  });

  // ---------- Zum Essen einladen ----------
  // Der Gast sieht die Mahlzeit der Gastgeber nur als seine eigene: Gericht, seine Portion, wer eingeladen hat.
  // Wer sonst mitisst, Kochmenge und Fotos des fremden Haushalts bleiben dort.
  function guestView(c, m, inv) {
    const host = inv.by_id && db.get('SELECT display FROM users WHERE id = ?', inv.by_id);
    return {
      ...m, dish: m.dish ? { ...m.dish, photo: null } : null, eaters: [{ userId: c.user.id, portions: inv.portions, eaten: !!inv.eaten, actual: null }],
      guests: [], guestPortions: 0, cookId: null, cook: 0, leftoverPortions: 0, auto: false, swiped: false, pinned: true,
      guestOf: { name: host ? host.display : 'Freunde' }
    };
  }
  function guestMeals(c, from, to) {
    const inv = db.all(`SELECT i.* FROM meal_invites i JOIN meals m ON m.id = i.meal_id
                        WHERE i.guest_id = ? AND i.status = 'accepted' AND m.date BETWEEN ? AND ? AND m.household_id != ?`, c.user.id, from, to, c.hh.id);
    if (!inv.length) return [];
    const byMeal = new Map(inv.map(i => [i.meal_id, i]));
    return L.loadMeals(db, `m.id IN (${inv.map(() => '?').join(',')})`, [...byMeal.keys()]).map(m => guestView(c, m, byMeal.get(m.id)));
  }
  const dayText = d => ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'][L.wdOf(d)] + ', ' + d.split('-').reverse().slice(0, 2).join('.') + '.';
  const mealName = m => m.dish_id ? db.get('SELECT name FROM dishes WHERE id = ?', m.dish_id)?.name || 'Essen' : m.custom ? JSON.parse(m.custom).name : 'Essen';
  // Gäste über eine Änderung oder Absage informieren
  function tellGuests(m, text, statuses = ['pending', 'accepted']) {
    for (const i of db.all(`SELECT guest_id FROM meal_invites WHERE meal_id = ? AND status IN (${statuses.map(() => '?').join(',')})`, m.id, ...statuses))
      notify(i.guest_id, null, 'invite', text);
  }
  const MAX_GUESTS = 8;
  route('POST', '/api/meals/:id/invite', c => {
    const m = hhMeal(c, c.params.id);
    if (m.slot !== 'dinner' || m.leftover_of) bad('Einladen geht nur zum warmen Gericht.');
    if (m.date < c.today) bad('Dieses Essen ist schon vorbei.');
    if (!db.get('SELECT 1 FROM meal_eaters WHERE meal_id = ? AND user_id = ?', m.id, c.user.id)) bad('Einladen kann nur, wer selbst mitisst.', 403);
    const u = db.get('SELECT * FROM users WHERE id = ?', int(c.body.userId)) || bad('Nicht gefunden.', 404);
    if (u.household_id === c.hh.id) bad('Mitbewohner trägst du direkt als Mitesser ein.');
    if (!L.areFriends(db, c.user.id, u.id)) bad('Einladen kannst du nur Freunde.', 403);
    const had = db.get('SELECT status FROM meal_invites WHERE meal_id = ? AND guest_id = ?', m.id, u.id);
    if (had && had.status !== 'declined') return { meal: oneMeal(c, m.id) };
    if (db.get("SELECT COUNT(*) AS n FROM meal_invites WHERE meal_id = ? AND status != 'declined'", m.id).n >= MAX_GUESTS) bad('Mehr Gäste passen nicht an den Tisch.');
    db.tx(() => {
      db.run(`INSERT INTO meal_invites (meal_id, guest_id, by_id, portions, status, eaten, created) VALUES (?, ?, ?, ?, 'pending', 0, ?)
              ON CONFLICT (meal_id, guest_id) DO UPDATE SET status = 'pending', by_id = excluded.by_id, eaten = 0, created = excluded.created`,
        m.id, u.id, c.user.id, L.userSettings(u).portion || 1, Date.now());
      db.run('UPDATE meals SET pinned = 1 WHERE id = ?', m.id); // Swipen und Vorschläge fassen ein Essen mit Gästen nicht mehr an
    });
    notify(u.id, c.user.id, 'invite', c.user.display + ' lädt dich am ' + dayText(m.date) + ' zum Abendessen ein: ' + mealName(m) + '.', 'Einladung zum Essen');
    return { meal: oneMeal(c, m.id) };
  });
  route('DELETE', '/api/meals/:id/invite/:guest', c => {
    const m = hhMeal(c, c.params.id), g = int(c.params.guest);
    const i = db.get("SELECT * FROM meal_invites WHERE meal_id = ? AND guest_id = ? AND status != 'declined'", m.id, g);
    if (i) {
      db.run('DELETE FROM meal_invites WHERE meal_id = ? AND guest_id = ?', m.id, g);
      if (m.date >= c.today) notify(g, c.user.id, 'invite', c.user.display + ' hat die Einladung am ' + dayText(m.date) + ' zurückgezogen.');
    }
    return { meal: oneMeal(c, m.id) };
  });
  const myInvite = (c, mealId) => db.get('SELECT i.*, m.date, m.household_id, m.dish_id, m.custom FROM meal_invites i JOIN meals m ON m.id = i.meal_id WHERE i.meal_id = ? AND i.guest_id = ?', int(mealId), c.user.id) || bad('Einladung nicht gefunden.', 404);
  // Zusagen: Beim eigenen warmen Gericht an dem Tag wird man ausgetragen (sonst kauft der eigene Haushalt umsonst ein)
  route('POST', '/api/invites/:id/accept', c => {
    const i = myInvite(c, c.params.id);
    if (i.status !== 'pending') bad('Diese Einladung ist nicht mehr offen.');
    if (i.date < c.today) bad('Dieses Essen ist schon vorbei.');
    let left = 0;
    db.tx(() => {
      db.run("UPDATE meal_invites SET status = 'accepted' WHERE meal_id = ? AND guest_id = ?", i.meal_id, c.user.id);
      for (const m of db.all(`SELECT m.* FROM meals m JOIN meal_eaters e ON e.meal_id = m.id WHERE m.household_id = ? AND m.date = ? AND m.slot = 'dinner'
                              AND m.leftover_of IS NULL AND e.user_id = ? AND e.eaten = 0`, c.hh.id, i.date, c.user.id)) {
        db.run('DELETE FROM meal_eaters WHERE meal_id = ? AND user_id = ?', m.id, c.user.id);
        db.run('UPDATE meals SET cook_id = NULL WHERE id = ? AND cook_id = ?', m.id, c.user.id);
        db.run('DELETE FROM meals WHERE id = ? AND id NOT IN (SELECT meal_id FROM meal_eaters)', m.id);
        left++;
      }
      db.run("INSERT OR IGNORE INTO auto_skips (user_id, date, slot) VALUES (?, ?, 'dinner')", c.user.id, i.date);
    });
    if (i.by_id) notify(i.by_id, c.user.id, 'invite', c.user.display + ' kommt am ' + dayText(i.date) + ' zum Essen.', 'Zusage');
    return { ok: true, left };
  });
  route('POST', '/api/invites/:id/decline', c => {
    const i = myInvite(c, c.params.id);
    if (i.eaten) bad('Schon gegessen. Hak es erst ab, wenn du doch nicht dort warst.');
    db.tx(() => {
      db.run("UPDATE meal_invites SET status = 'declined' WHERE meal_id = ? AND guest_id = ?", i.meal_id, c.user.id);
      db.run("DELETE FROM auto_skips WHERE user_id = ? AND date = ? AND slot = 'dinner'", c.user.id, i.date);
    });
    if (i.by_id && i.status !== 'declined' && i.date >= c.today) notify(i.by_id, c.user.id, 'invite', c.user.display + ' kann am ' + dayText(i.date) + ' doch nicht zum Essen.', 'Absage');
    return { ok: true };
  });
  route('POST', '/api/invites/:id/eaten', c => {
    const i = myInvite(c, c.params.id);
    if (i.status !== 'accepted') bad('Sag erst zu.');
    if (c.body.eaten && i.date > c.today) bad('Abhaken geht erst an dem Tag, an dem du isst.');
    db.run('UPDATE meal_invites SET eaten = ? WHERE meal_id = ? AND guest_id = ?', c.body.eaten ? 1 : 0, i.meal_id, c.user.id);
    const m = L.loadMeals(db, 'm.id = ?', [i.meal_id])[0];
    return { meal: guestView(c, m, { ...i, eaten: c.body.eaten ? 1 : 0 }), woki: wokiOf(c.user, c.today) };
  });
  route('POST', '/api/meals', c => {
    const b = c.body, d = date(b.date);
    const slot = MEAL_SLOTS.includes(b.slot) ? b.slot : bad('Ungültige Mahlzeit.');
    let dishId = null, custom = null;
    if (b.custom) {
      const p = Number(b.custom.protein) || 0, k = Number(b.custom.kcal) || 0;
      if (p < 0 || p > 500 || k < 0 || k > 10000) bad('Werte unplausibel.');
      custom = JSON.stringify({ name: text(b.custom.name, 80, 1), protein: Math.round(p), kcal: Math.round(k) });
    } else dishId = (visibleDish(c, int(b.dishId)) || bad('Gericht nicht gefunden.', 404)).id;
    const eaters = eatersIn(c, b.eaters);
    if (slot !== 'dinner') soloEaters(c, eaters);
    const left = b.leftover && !custom && slot === 'dinner' ? eatersIn(c, b.leftover, true) : [];
    const cookId = slot === 'dinner' && b.cookId != null && memberIds(c).has(int(b.cookId)) ? int(b.cookId) : null;
    const id = db.tx(() => {
      const mid = db.insert('INSERT INTO meals (household_id, date, slot, dish_id, custom, cook_id, created_by, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        c.hh.id, d, slot, dishId, custom, cookId, c.user.id, Date.now());
      setEaters(mid, eaters);
      // Nachgetragen: gleich als gegessen abhaken (nur für sich selbst)
      if (b.eaten && d <= c.today) db.run('UPDATE meal_eaters SET eaten = 1 WHERE meal_id = ? AND user_id = ?', mid, c.user.id);
      setLeftover(c, { id: mid, date: d, dish_id: dishId }, left);
      return mid;
    });
    return { meal: oneMeal(c, id) };
  });
  route('PATCH', '/api/meals/:id', c => {
    const m = hhMeal(c, c.params.id), b = c.body, before0 = { ...m };
    const guests0 = db.all("SELECT guest_id FROM meal_invites WHERE meal_id = ? AND status != 'declined'", m.id);
    ownOnly(c, m);
    const slot = !m.leftover_of && b.slot != null && MEAL_SLOTS.includes(b.slot) ? b.slot : m.slot;
    const eaters = b.eaters ? eatersIn(c, b.eaters, true) : null;
    if (slot !== 'dinner' && !m.leftover_of) {
      const after = eaters || db.all('SELECT user_id AS userId FROM meal_eaters WHERE meal_id = ?', m.id);
      soloEaters(c, after);
    }
    db.tx(() => {
      let broke = false;
      const before = { ...m }, had = db.all('SELECT user_id FROM meal_eaters WHERE meal_id = ?', m.id).map(r => r.user_id);
      db.run('UPDATE meals SET pinned = 1 WHERE id = ? OR id = ?', m.id, m.leftover_of);
      if (m.slot === 'dinner' && eaters) {
        const now = eaters.map(e => e.userId), gone = had.filter(id => !now.includes(id));
        // Wer aus einem Match aussteigt, bekommt an dem Tag weder das Gericht noch einen Vorschlag nachgeschoben
        if (m.swiped) for (const id of gone) db.run("INSERT OR IGNORE INTO auto_skips (user_id, date, slot) VALUES (?, ?, 'dinner')", id, m.date);
        swipe.spend(m, gone);
        for (const id of now) if (!had.includes(id) && swipe.release(m, id)) broke = true;
      }
      if (b.dishId != null && !m.custom) {
        if (int(b.dishId) !== m.dish_id) swipe.spend(before, had);
        m.dish_id = (visibleDish(c, int(b.dishId)) || bad('Gericht nicht gefunden.', 404)).id;
        db.run('UPDATE meals SET dish_id = ? WHERE id = ? OR leftover_of = ?', m.dish_id, m.id, m.id);
      }
      if (b.date != null && !m.leftover_of) {
        const shift = L.diffDays(m.date, date(b.date));
        m.date = b.date;
        db.run('UPDATE meals SET date = ? WHERE id = ?', m.date, m.id);
        if (m.date > c.today) db.run('UPDATE meal_eaters SET eaten = 0 WHERE meal_id = ?', m.id); // in die Zukunft verschoben: noch nicht gegessen
        if (shift) for (const k of db.all('SELECT id, date FROM meals WHERE leftover_of = ?', m.id)) db.run('UPDATE meals SET date = ? WHERE id = ?', L.addDays(k.date, shift), k.id);
      }
      if (slot !== m.slot) {
        db.run('UPDATE meals SET slot = ? WHERE id = ?', slot, m.id);
        // Kein warmes Gericht mehr: kein Rest für morgen, niemand kocht
        if (slot !== 'dinner') { db.run('DELETE FROM meals WHERE leftover_of = ?', m.id); db.run('UPDATE meals SET cook_id = NULL WHERE id = ?', m.id); }
      }
      if ('cookId' in b && slot === 'dinner') db.run('UPDATE meals SET cook_id = ? WHERE id = ?', b.cookId != null && memberIds(c).has(int(b.cookId)) ? int(b.cookId) : null, m.id);
      if (eaters) {
        if (!eaters.length) return db.run('DELETE FROM meals WHERE id = ?', m.id);
        setEaters(m.id, eaters);
      }
      if ('leftover' in b && slot === 'dinner' && !m.leftover_of && !m.custom) setLeftover(c, m, b.leftover ? eatersIn(c, b.leftover, true) : []);
      if (broke) swipe.replan(c.hh.id, c.today, c.user.id);
    });
    // Gäste: anderer Tag = neu zusagen, kein warmes Gericht mehr = Einladung fällt weg
    const now = db.get('SELECT * FROM meals WHERE id = ?', m.id);
    if (!now) { if (before0.date >= c.today) for (const g of guests0) notify(g.guest_id, null, 'invite', c.user.display + ' hat das Essen am ' + dayText(before0.date) + ' abgesagt.'); }
    else if (now.slot !== 'dinner') {
      tellGuests(now, c.user.display + ' hat das Essen am ' + dayText(before0.date) + ' abgesagt.');
      db.run('DELETE FROM meal_invites WHERE meal_id = ?', now.id);
    } else if (now.date !== before0.date) {
      tellGuests(now, c.user.display + ' hat das Essen vom ' + dayText(before0.date) + ' auf den ' + dayText(now.date) + ' verschoben. Sag bitte noch mal zu.');
      db.run("UPDATE meal_invites SET status = 'pending', eaten = 0 WHERE meal_id = ? AND status = 'accepted'", now.id);
    }
    return { meal: oneMeal(c, m.id) };
  });
  route('DELETE', '/api/meals/:id', c => {
    const m = hhMeal(c, c.params.id);
    ownOnly(c, m);
    if (m.date >= c.today) tellGuests(m, c.user.display + ' hat das Essen am ' + dayText(m.date) + ' abgesagt.');
    db.tx(() => {
      swipe.spend(m, db.all('SELECT user_id FROM meal_eaters WHERE meal_id = ?', m.id).map(r => r.user_id));
      // Im Vorschlagsmodus soll ein entfernter Vorschlag nicht sofort wiederkommen
      if (m.date >= c.today && MEAL_SLOTS.includes(m.slot))
        for (const e of db.all('SELECT user_id FROM meal_eaters WHERE meal_id = ?', m.id))
          db.run('INSERT OR IGNORE INTO auto_skips (user_id, date, slot) VALUES (?, ?, ?)', e.user_id, m.date, m.slot);
      db.run('DELETE FROM auto_skips WHERE date < ?', L.addDays(c.today, -2));
      db.run('DELETE FROM meals WHERE id = ?', m.id);
    });
    return { ok: true };
  });
  // Anderes Gericht für dieselbe Mahlzeit vorschlagen lassen
  route('POST', '/api/meals/:id/swap', c => {
    const m = hhMeal(c, c.params.id);
    ownOnly(c, m);
    if (!m.dish_id || m.leftover_of || !SLOTS.includes(m.slot)) bad('Diese Mahlzeit lässt sich nicht tauschen.');
    const seen = Array.isArray(c.body.seen) ? c.body.seen.map(Number).slice(0, 30) : [];
    const next = auto.suggest(c, m.slot, m.date, [m.dish_id, ...seen]) || auto.suggest(c, m.slot, m.date, [m.dish_id]) || bad('Kein anderes passendes Gericht im Fundus.');
    db.tx(() => {
      swipe.spend(m, db.all('SELECT user_id FROM meal_eaters WHERE meal_id = ?', m.id).map(r => r.user_id));
      db.run('UPDATE meals SET dish_id = ?, pinned = 1 WHERE id = ? OR leftover_of = ?', next, m.id, m.id);
    });
    return { meal: oneMeal(c, m.id) };
  });
  route('GET', '/api/plan/suggestion', c => {
    const slot = SLOTS.includes(c.query.slot) ? c.query.slot : bad('Ungültige Mahlzeit.');
    const not = String(c.query.not || '').split(',').map(Number).filter(Boolean).slice(0, 30);
    return { dishId: auto.suggest(c, slot, date(c.query.date), not) || auto.suggest(c, slot, date(c.query.date), []) };
  });
  route('POST', '/api/meals/:id/eaten', c => {
    const m = hhMeal(c, c.params.id);
    if (c.body.eaten && m.date > c.today) bad('Abhaken geht erst an dem Tag, an dem du isst.');
    const r = db.tx(() => {
      if (!c.body.eaten) clearActual(m, c.user.id); // nicht gegessen: auch nichts anderes stattdessen
      return db.run('UPDATE meal_eaters SET eaten = ? WHERE meal_id = ? AND user_id = ?', c.body.eaten ? 1 : 0, m.id, c.user.id);
    });
    if (!r.changes) bad('Du isst bei dieser Mahlzeit nicht mit.');
    return { meal: oneMeal(c, m.id), woki: wokiOf(c.user, c.today) };
  });

  // ---------- Anders gegessen ----------
  // Statt der geplanten Mahlzeit etwas anderes gegessen (oder für einen kommenden Tag: vor, anders zu essen),
  // Nährwerte geschätzt. Das gilt nur für die eigene Person: die eigene Portion wird nicht mehr gekocht und nicht
  // eingekauft (außer sie geht an den Rest für morgen), für die anderen bleibt der Plan, wie er ist.
  function clearActual(m, userId) {
    const e = db.get('SELECT actual FROM meal_eaters WHERE meal_id = ? AND user_id = ?', m.id, userId);
    const kept = e?.actual ? JSON.parse(e.actual).kept || 0 : 0;
    if (kept) {
      // Die weitergegebene Portion wieder aus dem Rest nehmen, solange der noch nicht gegessen ist
      const k = db.get('SELECT e.meal_id, e.portions FROM meal_eaters e JOIN meals k ON k.id = e.meal_id WHERE k.leftover_of = ? AND e.user_id = ? AND e.eaten = 0', m.id, userId);
      if (k && k.portions - kept >= 0.25) db.run('UPDATE meal_eaters SET portions = ? WHERE meal_id = ? AND user_id = ?', k.portions - kept, k.meal_id, userId);
      else if (k) {
        db.run('DELETE FROM meal_eaters WHERE meal_id = ? AND user_id = ?', k.meal_id, userId);
        db.run('DELETE FROM meals WHERE id = ? AND id NOT IN (SELECT meal_id FROM meal_eaters)', k.meal_id);
      }
    }
    db.run('UPDATE meal_eaters SET actual = NULL WHERE meal_id = ? AND user_id = ?', m.id, userId);
  }
  route('PUT', '/api/meals/:id/actual', c => {
    const m = hhMeal(c, c.params.id), b = c.body;
    const me = db.get('SELECT portions FROM meal_eaters WHERE meal_id = ? AND user_id = ?', m.id, c.user.id) || bad('Du isst bei dieser Mahlzeit nicht mit.');
    if (m.custom) bad('Das ist schon ein freier Eintrag. Ändere ihn direkt.');
    const p = Number(b.protein), k = Number(b.kcal);
    if (!(p >= 0 && p <= 500 && k >= 0 && k <= 10000)) bad('Werte unplausibel.');
    // Die eigene Portion des warmen Gerichts bleibt übrig und wird morgen Mittag gegessen
    const keep = !!b.keep && m.slot === 'dinner' && !m.leftover_of && !!m.dish_id;
    db.tx(() => {
      clearActual(m, c.user.id);
      let kept = 0;
      if (keep) {
        let kid = db.get('SELECT id FROM meals WHERE leftover_of = ? ORDER BY id LIMIT 1', m.id)?.id;
        if (!kid) kid = db.insert('INSERT INTO meals (household_id, date, slot, dish_id, leftover_of, created_by, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
          c.hh.id, L.addDays(m.date, 1), 'lunch', m.dish_id, m.id, c.user.id, Date.now());
        const had = db.get('SELECT portions FROM meal_eaters WHERE meal_id = ? AND user_id = ?', kid, c.user.id);
        kept = Math.min(me.portions, 10 - (had?.portions || 0));
        if (had) db.run('UPDATE meal_eaters SET portions = ? WHERE meal_id = ? AND user_id = ?', had.portions + kept, kid, c.user.id);
        else db.run('INSERT INTO meal_eaters (meal_id, user_id, portions) VALUES (?, ?, ?)', kid, c.user.id, kept);
      }
      const actual = { name: text(b.name, 80, 1), protein: Math.round(p), kcal: Math.round(k), kept };
      // Im Voraus geplant: abgehakt wird erst am Tag selbst
      db.run('UPDATE meal_eaters SET actual = ?, eaten = ? WHERE meal_id = ? AND user_id = ?', JSON.stringify(actual), m.date <= c.today ? 1 : 0, m.id, c.user.id);
    });
    return { meal: oneMeal(c, m.id) };
  });
  route('DELETE', '/api/meals/:id/actual', c => {
    const m = hhMeal(c, c.params.id);
    db.tx(() => { clearActual(m, c.user.id); db.run('UPDATE meal_eaters SET eaten = 0 WHERE meal_id = ? AND user_id = ?', m.id, c.user.id); });
    return { meal: oneMeal(c, m.id) };
  });

  // Mitgelieferten Monatsplan ab einem Datum eintragen. Schon belegte Mahlzeiten bleiben unangetastet.
  route('POST', '/api/plan/template', c => {
    const tpl = db.kv.get('template') || bad('Keine Vorlage vorhanden.', 404);
    const start = date(c.body.start), weeks = Math.min(8, Math.max(1, Math.round(+c.body.weeks) || 4));
    const ids = memberIds(c);
    const who = (Array.isArray(c.body.eaters) ? c.body.eaters.map(Number) : [c.user.id]).filter(id => ids.has(id));
    if (!who.length) bad('Mindestens eine Person auswählen.');
    const portion = Object.fromEntries(c.members.map(m => [m.id, L.userSettings(m).portion]));
    const dishId = Object.fromEntries(db.all('SELECT id, key FROM dishes WHERE key IS NOT NULL AND deleted = 0').map(r => [r.key, r.id]));
    const end = L.addDays(start, weeks * 7);
    // Belegt: das warme Gericht für den ganzen Haushalt, alles andere je Person
    const taken = new Set();
    for (const r of db.all('SELECT m.date, m.slot, e.user_id FROM meals m LEFT JOIN meal_eaters e ON e.meal_id = m.id WHERE m.household_id = ? AND m.date BETWEEN ? AND ?', c.hh.id, start, end))
      taken.add(r.date + r.slot + (r.slot === 'dinner' ? '' : r.user_id));
    const self = who.includes(c.user.id) ? [{ userId: c.user.id, portions: 1 }] : [];
    let n = 0;
    db.tx(() => {
      const add = (d, slot, key, list, leftoverOf) => {
        const eaters = slot === 'dinner' ? list : list.filter(e => !taken.has(d + slot + e.userId));
        if (!dishId[key] || !eaters.length || (slot === 'dinner' && taken.has(d + slot))) return null;
        if (slot === 'dinner') taken.add(d + slot); else for (const e of eaters) taken.add(d + slot + e.userId);
        const id = db.insert('INSERT INTO meals (household_id, date, slot, dish_id, leftover_of, created_by, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
          c.hh.id, d, slot, dishId[key], leftoverOf || null, c.user.id, Date.now());
        setEaters(id, eaters);
        n++;
        return id;
      };
      for (let i = 0; i < weeks * 7; i++) {
        const d = L.addDays(start, i), wd = L.wdOf(d), one = who.map(userId => ({ userId, portions: 1 }));
        if (c.body.breakfast !== false) add(d, 'breakfast', tpl.breakfast[wd], self);
        if (c.body.snack !== false) add(d, 'snack', tpl.snack[wd], self);
        const key = tpl.dinners[i % tpl.dinners.length];
        const dinner = add(d, 'dinner', key, who.map(userId => ({ userId, portions: portion[userId] || 1 })));
        if (dinner && c.body.leftover !== false) add(L.addDays(d, 1), 'lunch', key, one, dinner);
      }
    });
    return { created: n };
  });
  route('POST', '/api/plan/clear', c => {
    const from = date(c.body.from);
    // Gemeinsames und Eigenes – Frühstück, Mittag, Snack und Extras der anderen bleiben stehen (wie bei DELETE)
    const r = db.run(`DELETE FROM meals WHERE household_id = ? AND date >= ? AND id NOT IN (SELECT meal_id FROM meal_eaters WHERE eaten = 1)
      AND (slot = 'dinner' OR leftover_of IS NOT NULL OR id IN (SELECT meal_id FROM meal_eaters WHERE user_id = ?))`, c.hh.id, from, c.user.id);
    // Geleerte Matches kommen bei der nächsten Stimme nicht zurück
    db.run('UPDATE swipes SET spent = 1 WHERE week >= ? AND user_id IN (SELECT id FROM users WHERE household_id = ?)', L.addDays(from, -6), c.hh.id);
    return { deleted: Number(r.changes) };
  });

  // ---------- Swipen: warme Gerichte für die kommende Woche ----------
  function swipeOut(c) {
    auto.fill(c, L.addDays(nextWeek(c.today), 6)); // zuerst füllen: die Reihenfolge der Karten hängt am Plan davor
    const s = swipe.state(c.hh.id, c.user, c.today);
    return { ...s, meals: forViewer(c, L.mealsInRange(db, c.hh.id, s.week, s.to)).filter(m => m.slot === 'dinner') };
  }
  route('GET', '/api/swipe', swipeOut);
  route('POST', '/api/swipe', c => {
    const week = date(c.body.week), { like } = c.body;
    if (week !== nextWeek(c.today)) bad('Diese Runde ist vorbei. Geswipet wird immer für die kommende Woche.', 409);
    if (like !== null && typeof like !== 'boolean') bad('Ungültige Stimme.');
    const id = int(c.body.dishId);
    if (!swipe.swipeable(c.hh.id).includes(id)) bad('Gericht nicht gefunden.', 404);
    db.tx(() => {
      if (like === null) db.run('DELETE FROM swipes WHERE user_id = ? AND week = ? AND dish_id = ?', c.user.id, week, id);
      else db.run(`INSERT INTO swipes (user_id, week, dish_id, liked) VALUES (?, ?, ?, ?)
                   ON CONFLICT (user_id, week, dish_id) DO UPDATE SET liked = excluded.liked, spent = 0`, c.user.id, week, id, like ? 1 : 0);
      db.run('DELETE FROM swipes WHERE week < ?', L.addDays(c.today, -35));
      swipe.replan(c.hh.id, c.today, c.user.id);
    });
    return swipeOut(c);
  });

  // ---------- Einkauf ----------
  function tripCtx(c, from) {
    date(from);
    const range = L.tripRange(L.hhSettings(c.hh).shopDays, from);
    const row = db.get('SELECT * FROM trips WHERE household_id = ? AND from_date = ?', c.hh.id, from);
    if (!row && range.from !== from) bad('An diesem Tag ist kein Einkauf geplant.');
    return { from, to: row && row.done_at ? row.to_date : range.from === from ? range.to : row.to_date, row };
  }
  function ensureTrip(c, from) {
    const t = tripCtx(c, from);
    if (t.row) {
      if (t.row.to_date !== t.to) db.run('UPDATE trips SET to_date = ? WHERE id = ?', t.to, t.row.id);
      return t.row;
    }
    db.run('INSERT OR IGNORE INTO trips (household_id, from_date, to_date) VALUES (?, ?, ?)', c.hh.id, t.from, t.to);
    return db.get('SELECT * FROM trips WHERE household_id = ? AND from_date = ?', c.hh.id, from);
  }
  function shoppingPayload(c, anyDate) {
    const { from } = L.tripRange(L.hhSettings(c.hh).shopDays, anyDate);
    const t = tripCtx(c, from);
    const meals = L.mealsInRange(db, c.hh.id, t.from, t.to);
    const { items, basics } = L.shoppingItems(meals);
    const checks = new Set(t.row ? db.all('SELECT key FROM trip_checks WHERE trip_id = ?', t.row.id).map(r => r.key) : []);
    const info = db.kv.get('basicInfo') || {};
    const expense = t.row ? db.get("SELECT id, cents, payer_id AS payerId FROM expenses WHERE trip_id = ? AND kind = 'expense'", t.row.id) : null;
    return {
      from: t.from, to: t.to, prev: L.addDays(t.from, -1), next: L.addDays(t.to, 1),
      shopperId: t.row ? t.row.shopper_id : null, doneAt: t.row ? t.row.done_at : null, expense: expense || null,
      suggestion: L.nextShopper(db, c.hh.id, c.members.map(m => m.id), c.today),
      items: items.map(i => ({ ...i, got: checks.has(i.key) })),
      manual: t.row ? db.all('SELECT id, text, got, by_id AS byId FROM trip_items WHERE trip_id = ? ORDER BY id', t.row.id).map(r => ({ ...r, got: !!r.got })) : [],
      basics: basics.map(b => ({ ...b, ...(info[b.name] || {}) })),
      mealCount: meals.filter(m => m.dish && !m.leftoverOf).length
    };
  }
  route('GET', '/api/shopping', c => {
    const d = date(c.query.date || c.today);
    auto.fill(c, L.tripRange(L.hhSettings(c.hh).shopDays, d).to);
    return shoppingPayload(c, d);
  });
  route('POST', '/api/shopping/:from/shopper', c => {
    const trip = ensureTrip(c, c.params.from);
    const id = c.body.userId == null ? null : int(c.body.userId);
    if (id != null && !memberIds(c).has(id)) bad('Diese Person gehört nicht zum Haushalt.');
    db.run('UPDATE trips SET shopper_id = ? WHERE id = ?', id, trip.id);
    if (id != null && id !== c.user.id && id !== trip.shopper_id)
      notify(id, c.user.id, 'shop', c.user.display + ' hat dich für den Einkauf am ' + trip.from_date.split('-').reverse().slice(0, 2).join('.') + '. eingetragen.');
    return shoppingPayload(c, trip.from_date);
  });
  route('POST', '/api/shopping/:from/check', c => {
    const trip = ensureTrip(c, c.params.from), key = text(c.body.key, 120, 1);
    if (c.body.on) db.run('INSERT OR IGNORE INTO trip_checks (trip_id, key) VALUES (?, ?)', trip.id, key);
    else db.run('DELETE FROM trip_checks WHERE trip_id = ? AND key = ?', trip.id, key);
    return { ok: true };
  });
  route('POST', '/api/shopping/:from/items', c => {
    const trip = ensureTrip(c, c.params.from);
    if (db.get('SELECT COUNT(*) AS n FROM trip_items WHERE trip_id = ?', trip.id).n >= 100) bad('Die Liste ist voll.');
    db.run('INSERT INTO trip_items (trip_id, text, by_id) VALUES (?, ?, ?)', trip.id, text(c.body.text, 80, 1), c.user.id);
    return shoppingPayload(c, trip.from_date);
  });
  const tripItem = (c, id) => db.get('SELECT i.*, t.from_date FROM trip_items i JOIN trips t ON t.id = i.trip_id WHERE i.id = ? AND t.household_id = ?', int(id), c.hh.id) || bad('Eintrag nicht gefunden.', 404);
  route('PATCH', '/api/shopping/items/:id', c => {
    db.run('UPDATE trip_items SET got = ? WHERE id = ?', c.body.got ? 1 : 0, tripItem(c, c.params.id).id);
    return { ok: true };
  });
  route('DELETE', '/api/shopping/items/:id', c => {
    const it = tripItem(c, c.params.id);
    db.run('DELETE FROM trip_items WHERE id = ?', it.id);
    return shoppingPayload(c, it.from_date);
  });
  route('POST', '/api/shopping/:from/done', c => {
    const trip = ensureTrip(c, c.params.from);
    if (trip.done_at) bad('Dieser Einkauf ist schon abgeschlossen.');
    const shopper = trip.shopper_id || c.user.id;
    const hasAmount = c.body.amount != null && String(c.body.amount).trim() !== '';
    const amount = hasAmount ? cents(c.body.amount) : 0;
    db.tx(() => {
      db.run('UPDATE trips SET shopper_id = ?, done_at = ? WHERE id = ?', shopper, Date.now(), trip.id);
      if (amount) addExpense(c, { payerId: shopper, amount, note: 'Einkauf', date: trip.from_date, split: c.body.split, range: { from: trip.from_date, to: trip.to_date }, tripId: trip.id });
    });
    return shoppingPayload(c, trip.from_date);
  });
  route('POST', '/api/shopping/:from/reopen', c => {
    const trip = ensureTrip(c, c.params.from);
    db.tx(() => {
      db.run("DELETE FROM expenses WHERE trip_id = ? AND kind = 'expense'", trip.id);
      db.run('UPDATE trips SET done_at = NULL WHERE id = ?', trip.id);
    });
    return shoppingPayload(c, trip.from_date);
  });

  // ---------- Kasse ----------
  function addExpense(c, { payerId, amount, note, date: d, split, range, tripId, participants }) {
    const ids = c.members.map(m => m.id);
    const part = participants && participants.length ? ids.filter(id => participants.includes(id)) : ids;
    if (!part.length) bad('Niemand ausgewählt, auf den verteilt wird.');
    let mode = ['equal', 'usage'].includes(split) ? split : L.hhSettings(c.hh).split;
    let weights = Object.fromEntries(part.map(id => [id, 1]));
    if (mode === 'usage') {
      const r = range || { from: d, to: L.addDays(d, 2) };
      const w = L.kcalWeights(L.mealsInRange(db, c.hh.id, r.from, r.to), part);
      if (Object.values(w).some(x => x > 0)) weights = w; else mode = 'equal';
    }
    const shares = L.splitCents(amount, weights);
    const id = db.insert('INSERT INTO expenses (household_id, payer_id, cents, note, date, kind, split, trip_id, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      c.hh.id, payerId, amount, note, d, 'expense', mode, tripId || null, Date.now());
    for (const [uid, x] of Object.entries(shares)) db.run('INSERT INTO expense_shares (expense_id, user_id, cents) VALUES (?, ?, ?)', id, +uid, x);
    return id;
  }
  route('GET', '/api/money', c => {
    const bal = L.balances(db, c.hh.id);
    for (const m of c.members) bal[m.id] = bal[m.id] || 0;
    const expenses = db.all('SELECT id, payer_id AS payerId, cents, note, date, kind, split FROM expenses WHERE household_id = ? ORDER BY date DESC, id DESC LIMIT 60', c.hh.id);
    for (const e of expenses) e.shares = Object.fromEntries(db.all('SELECT user_id, cents FROM expense_shares WHERE expense_id = ?', e.id).map(r => [r.user_id, r.cents]));
    const since = L.addDays(c.today, -56);
    const trips = Object.fromEntries(c.members.map(m => [m.id, 0]));
    for (const r of db.all('SELECT shopper_id AS id, COUNT(*) AS n FROM trips WHERE household_id = ? AND from_date >= ? AND done_at IS NOT NULL AND shopper_id IS NOT NULL GROUP BY shopper_id', c.hh.id, since))
      if (r.id in trips) trips[r.id] = r.n;
    const known = new Set(c.members.map(m => m.id));
    const others = Object.keys(bal).map(Number).filter(id => !known.has(id) && bal[id] !== 0);
    for (const e of expenses) for (const id of [e.payerId, ...Object.keys(e.shares).map(Number)]) if (!known.has(id) && !others.includes(id)) others.push(id);
    for (const id of Object.keys(bal)) if (bal[id] === 0 && !known.has(+id)) delete bal[id];
    return {
      balances: bal, transfers: L.settle(bal), expenses, trips,
      formerMembers: others.map(id => db.get('SELECT id, name, display FROM users WHERE id = ?', id)).filter(Boolean),
      total: db.get("SELECT COALESCE(SUM(cents), 0) AS c FROM expenses WHERE household_id = ? AND kind = 'expense' AND date >= ?", c.hh.id, L.addDays(c.today, -30)).c
    };
  });
  route('POST', '/api/expenses', c => {
    const b = c.body, ids = memberIds(c);
    const payerId = b.payerId == null ? c.user.id : int(b.payerId);
    if (!ids.has(payerId)) bad('Diese Person gehört nicht zum Haushalt.');
    const id = db.tx(() => addExpense(c, {
      payerId, amount: cents(b.amount), note: text(b.note, 80) || 'Ausgabe', date: b.date ? date(b.date) : c.today, split: b.split,
      participants: Array.isArray(b.participants) ? b.participants.map(Number) : null
    }));
    return { id };
  });
  route('POST', '/api/transfers', c => {
    const from = int(c.body.fromId), to = int(c.body.toId), amount = cents(c.body.amount);
    const bal = L.balances(db, c.hh.id), ids = memberIds(c);
    const ok = id => ids.has(id) || bal[id];
    if (from === to || !ok(from) || !ok(to)) bad('Ungültige Zahlung.');
    db.tx(() => {
      const id = db.insert('INSERT INTO expenses (household_id, payer_id, cents, note, date, kind, split, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        c.hh.id, from, amount, 'Ausgleich', c.today, 'transfer', 'custom', Date.now());
      db.run('INSERT INTO expense_shares (expense_id, user_id, cents) VALUES (?, ?, ?)', id, to, amount);
    });
    if (to !== c.user.id && ids.has(to)) notify(to, c.user.id, 'money', c.user.display + ' hat eine Ausgleichszahlung über ' + (amount / 100).toFixed(2).replace('.', ',') + ' € eingetragen.');
    return { ok: true };
  });
  route('DELETE', '/api/expenses/:id', c => {
    const e = db.get('SELECT * FROM expenses WHERE id = ? AND household_id = ?', int(c.params.id), c.hh.id) || bad('Eintrag nicht gefunden.', 404);
    db.run('DELETE FROM expenses WHERE id = ?', e.id);
    return { ok: true };
  });

  // ---------- Leute, Fortschritt, Anstupsen ----------
  const NUDGE_GAP = 3 * 3600 * 1000;
  const mondayOf = d => L.addDays(d, -L.wdOf(d));
  const hit = (d, pGoal) => d.eatP >= 0.8 * pGoal;
  function personCard(c, u) {
    const visible = canSee(c.user, u), self = u.id === c.user.id;
    const card = { ...publicUser(u), self, sameHousehold: u.household_id === c.user.household_id, visible };
    if (!visible) return card;
    const pr = L.progress(db, u, L.addDays(c.today, -6), c.today);
    const t = pr.days[pr.days.length - 1];
    const last = db.get("SELECT MAX(created) AS t FROM notifications WHERE user_id = ? AND from_id = ? AND kind = 'nudge'", u.id, c.user.id).t || 0;
    // Woki der anderen: Stufe und Form, aber ohne Ziel-Zubehör (das verriete z. B. „abnehmen“)
    const w = wokiOf(u, c.today);
    return {
      ...card, pGoal: pr.pGoal, kGoal: pr.kGoal, today: t, streak: L.streak(db, u, c.today),
      week: pr.days.map(d => ({ date: d.date, hit: d.hit, pct: Math.min(1, d.eatP / pr.pGoal) })),
      woki: w && { key: w.key, title: w.title, stage: w.stage, w: w.w, shape: w.shape, goal: self ? w.goal : 'keep' },
      canNudge: !self && L.userSettings(u).nudge !== false, nudgeWait: Math.max(0, last + NUDGE_GAP - Date.now()),
      highFived: !self && !!db.get('SELECT 1 FROM highfives WHERE from_id = ? AND to_id = ? AND date = ?', c.user.id, u.id, c.today),
      canHighFive: !self && t.hit
    };
  }
  // Wer hat diese Woche (ab Montag) die meisten Tage geschafft? Nur Leute, deren Fortschritt man sehen darf.
  function ranking(c, people) {
    const from = mondayOf(c.today);
    return people.filter(u => canSee(c.user, u)).map(u => {
      const pr = L.progress(db, u, from, c.today);
      return { id: u.id, display: u.display, self: u.id === c.user.id, hits: pr.days.filter(d => hit(d, pr.pGoal)).length, days: pr.days.length, streak: L.streak(db, u, c.today) };
    }).sort((a, b) => b.hits - a.hits || b.streak - a.streak || a.display.localeCompare(b.display, 'de'));
  }
  const friendCode = userId => {
    let r = db.get('SELECT code FROM friend_codes WHERE user_id = ?', userId);
    if (!r) { db.run('INSERT INTO friend_codes (user_id, code) VALUES (?, ?)', userId, inviteCode()); r = db.get('SELECT code FROM friend_codes WHERE user_id = ?', userId); }
    return r.code;
  };
  // Offene Einladungen zum Essen an diese Person (ab heute)
  const openInvites = (userId, today) => db.all(`SELECT i.meal_id AS mealId, i.portions, m.date, COALESCE(d.name, json_extract(m.custom, '$.name')) AS name, h.display AS host
      FROM meal_invites i JOIN meals m ON m.id = i.meal_id LEFT JOIN dishes d ON d.id = m.dish_id LEFT JOIN users h ON h.id = i.by_id
      WHERE i.guest_id = ? AND i.status = 'pending' AND m.date >= ? ORDER BY m.date`, userId, today);

  route('GET', '/api/people', c => {
    const friends = L.friendIds(db, c.user.id).map(id => db.get('SELECT * FROM users WHERE id = ?', id)).filter(u => u && u.household_id !== c.hh.id)
      .sort((a, b) => a.display.localeCompare(b.display, 'de'));
    const pend = db.all('SELECT * FROM friendships WHERE (a_id = ? OR b_id = ?) AND accepted IS NULL ORDER BY created DESC', c.user.id, c.user.id);
    const other = f => publicUser(db.get('SELECT * FROM users WHERE id = ?', f.a_id === c.user.id ? f.b_id : f.a_id));
    return {
      household: c.members.map(u => personCard(c, u)),
      friends: friends.map(u => personCard(c, u)),
      requests: { incoming: pend.filter(f => f.from_id !== c.user.id).map(other), outgoing: pend.filter(f => f.from_id === c.user.id).map(other) },
      invites: openInvites(c.user.id, c.today),
      ranking: ranking(c, [...c.members, ...friends]),
      friendCode: friendCode(c.user.id),
      notifications: db.all(`SELECT n.id, n.kind, n.text, n.read, n.created, n.from_id AS fromId FROM notifications n WHERE n.user_id = ? ORDER BY n.id DESC LIMIT 20`, c.user.id).map(n => ({ ...n, read: !!n.read }))
    };
  });
  route('GET', '/api/friends', c => ({
    friends: L.friendIds(db, c.user.id).map(id => db.get('SELECT * FROM users WHERE id = ?', id)).filter(u => u && u.household_id !== c.hh.id).map(publicUser)
  }));
  route('GET', '/api/progress/:id', c => {
    const u = db.get('SELECT * FROM users WHERE id = ?', int(c.params.id)) || bad('Nicht gefunden.', 404);
    if (!canSee(c.user, u)) bad('Diese Person teilt ihren Fortschritt nicht.', 403);
    const days = Math.min(90, Math.max(7, Math.round(+c.query.days) || 28));
    return { user: publicUser(u), streak: L.streak(db, u, c.today), ...L.progress(db, u, L.addDays(c.today, -(days - 1)), c.today) };
  });
  // Suche: der genaue Benutzername findet jede Person (für Freundschaftsanfragen), Teile davon nur, wer „Alle“ gewählt hat
  route('GET', '/api/users/search', c => {
    const q = text(c.query.q, 24);
    if (q.length < 2) return { users: [] };
    const like = '%' + q.replace(/[\\%_]/g, x => '\\' + x) + '%';
    const state = u => {
      const f = db.get('SELECT * FROM friendships WHERE a_id = ? AND b_id = ?', ...L.pairOf(c.user.id, u.id));
      return !f ? 'none' : f.accepted ? 'friends' : f.from_id === c.user.id ? 'sent' : 'received';
    };
    return {
      users: db.all(`SELECT * FROM users WHERE id != ? AND household_id != ? AND (name LIKE ? ESCAPE '\\' OR display LIKE ? ESCAPE '\\') LIMIT 60`, c.user.id, c.hh.id, like, like)
        .filter(u => u.name === q.toLowerCase() || L.userSettings(u).share === 'all')
        .sort((a, b) => (b.name === q.toLowerCase()) - (a.name === q.toLowerCase())).slice(0, 10).map(u => ({ ...publicUser(u), friend: state(u) }))
    };
  });

  // ---------- Freunde ----------
  const MAX_FRIENDS = 200, MAX_SENT = 30;
  function befriend(c, u, direct) {
    if (u.id === c.user.id) bad('Mit dir selbst bist du schon befreundet.');
    if (u.household_id === c.hh.id) bad('Ihr wohnt schon im selben Haushalt.');
    const [a, b] = L.pairOf(c.user.id, u.id), f = db.get('SELECT * FROM friendships WHERE a_id = ? AND b_id = ?', a, b);
    if (f && f.accepted) return 'friends';
    if (L.friendIds(db, c.user.id).length >= MAX_FRIENDS) bad('Du hast schon sehr viele Freunde.');
    // Gegenanfrage oder Freundes-Link: sofort befreundet
    if (direct || (f && f.from_id !== c.user.id)) {
      if (f) db.run('UPDATE friendships SET accepted = ? WHERE a_id = ? AND b_id = ?', Date.now(), a, b);
      else db.run('INSERT INTO friendships (a_id, b_id, from_id, accepted, created) VALUES (?, ?, ?, ?, ?)', a, b, c.user.id, Date.now(), Date.now());
      notify(u.id, c.user.id, 'friend', c.user.display + ' und du seid jetzt befreundet.', 'Neue Freundschaft');
      return 'friends';
    }
    if (f) return 'sent';
    if (db.get('SELECT COUNT(*) AS n FROM friendships WHERE from_id = ? AND accepted IS NULL', c.user.id).n >= MAX_SENT) bad('Du hast schon viele offene Anfragen.');
    db.run('INSERT INTO friendships (a_id, b_id, from_id, created) VALUES (?, ?, ?, ?)', a, b, c.user.id, Date.now());
    notify(u.id, c.user.id, 'friend', c.user.display + ' möchte mit dir befreundet sein.', 'Freundschaftsanfrage');
    return 'sent';
  }
  route('POST', '/api/friends', c => {
    const u = db.get('SELECT * FROM users WHERE id = ?', int(c.body.userId)) || bad('Nicht gefunden.', 404);
    return { friend: befriend(c, u, false) };
  });
  route('POST', '/api/friends/:id/accept', c => {
    const f = db.get('SELECT * FROM friendships WHERE a_id = ? AND b_id = ?', ...L.pairOf(c.user.id, int(c.params.id)));
    if (!f || f.from_id === c.user.id) bad('Keine offene Anfrage.', 404);
    return { friend: befriend(c, db.get('SELECT * FROM users WHERE id = ?', f.from_id), true) };
  });
  // Anfrage ablehnen oder zurückziehen, Freundschaft beenden
  route('DELETE', '/api/friends/:id', c => {
    db.run('DELETE FROM friendships WHERE a_id = ? AND b_id = ?', ...L.pairOf(c.user.id, int(c.params.id)));
    return { ok: true };
  });
  route('GET', '/api/friends/code/:code', c => {
    const r = db.get('SELECT u.* FROM friend_codes f JOIN users u ON u.id = f.user_id WHERE f.code = ?', text(c.params.code, 16).toUpperCase()) || bad('Diesen Freundes-Link gibt es nicht (mehr).', 404);
    return { user: publicUser(r), self: r.id === c.user.id, sameHousehold: r.household_id === c.hh.id, friends: L.areFriends(db, c.user.id, r.id) };
  });
  route('POST', '/api/friends/code/:code', c => {
    const u = db.get('SELECT u.* FROM friend_codes f JOIN users u ON u.id = f.user_id WHERE f.code = ?', text(c.params.code, 16).toUpperCase()) || bad('Diesen Freundes-Link gibt es nicht (mehr).', 404);
    return { friend: befriend(c, u, true), user: publicUser(u) };
  });
  route('POST', '/api/friends/code', c => {
    db.run('DELETE FROM friend_codes WHERE user_id = ?', c.user.id);
    return { friendCode: friendCode(c.user.id) };
  });

  route('POST', '/api/nudge', c => {
    const u = db.get('SELECT * FROM users WHERE id = ?', int(c.body.userId)) || bad('Nicht gefunden.', 404);
    if (u.id === c.user.id) bad('Dich selbst kannst du nicht anstupsen.');
    if (!canSee(c.user, u) || L.userSettings(u).nudge === false) bad('Diese Person möchte nicht angestupst werden.', 403);
    const last = db.get("SELECT MAX(created) AS t FROM notifications WHERE user_id = ? AND from_id = ? AND kind = 'nudge'", u.id, c.user.id).t || 0;
    if (Date.now() - last < NUDGE_GAP) bad('Du hast ' + u.display + ' gerade erst angestupst. Später wieder.', 429);
    const t = L.progress(db, u, c.today, c.today).days[0];
    const msg = t.meals && t.eaten >= t.meals ? 'feiert dich: alles für heute abgehakt!'
      : t.eaten ? 'stupst dich an: Da fehlt heute noch was auf deinem Teller.'
      : 'stupst dich an: Schon gegessen? Trag deine Mahlzeiten ein!';
    notify(u.id, c.user.id, 'nudge', c.user.display + ' ' + msg, 'Anstupser von ' + c.user.display);
    return { ok: true, nudgeWait: NUDGE_GAP };
  });
  // High Five fürs geschaffte Tagesziel, einmal pro Person und Tag
  route('POST', '/api/highfive', c => {
    const u = db.get('SELECT * FROM users WHERE id = ?', int(c.body.userId)) || bad('Nicht gefunden.', 404);
    if (u.id === c.user.id) bad('Ein High Five für dich selbst? Nett, aber nein.');
    if (!canSee(c.user, u)) bad('Diese Person teilt ihren Fortschritt nicht.', 403);
    if (!L.progress(db, u, c.today, c.today).days[0].hit) bad(u.display + ' hat das Tagesziel heute noch nicht geschafft.');
    if (db.run('INSERT OR IGNORE INTO highfives (from_id, to_id, date) VALUES (?, ?, ?)', c.user.id, u.id, c.today).changes)
      notify(u.id, c.user.id, 'highfive', c.user.display + ' gibt dir ein High Five: Tagesziel geschafft!', 'High Five von ' + c.user.display);
    return { ok: true };
  });
  route('POST', '/api/notifications/read', c => {
    db.run('UPDATE notifications SET read = 1 WHERE user_id = ?', c.user.id);
    return { ok: true };
  });

  // ---------- Push-Abos ----------
  const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)$/;
  route('POST', '/api/push/subscribe', c => {
    const s = c.body || {}, k = s.keys || {};
    let url;
    try { url = new URL(s.endpoint); } catch { bad('Ungültiges Abo.'); }
    if (url.protocol !== 'https:' || !(cfg.pushHosts || PUSH_HOSTS).test(url.hostname)) bad('Dieser Push-Dienst wird nicht unterstützt.');
    if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || Buffer.from(k.p256dh, 'base64url').length !== 65 || Buffer.from(k.auth, 'base64url').length !== 16) bad('Ungültiges Abo.');
    db.run('INSERT INTO push_subs (endpoint, user_id, p256dh, auth, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth',
      url.href, c.user.id, k.p256dh, k.auth, Date.now());
    db.run('DELETE FROM push_subs WHERE user_id = ? AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE user_id = ? ORDER BY created DESC LIMIT 10)', c.user.id, c.user.id);
    return { ok: true };
  });
  route('POST', '/api/push/unsubscribe', c => {
    db.run('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?', String(c.body.endpoint || ''), c.user.id);
    return { ok: true };
  });
  route('POST', '/api/push/test', async c => {
    const r = await notify(c.user.id, null, 'test', 'So sehen Benachrichtigungen von SlopWok aus.', 'Test');
    return { sent: r.filter(x => x === 'ok').length, devices: r.length };
  });

  // ---------- Dispatcher ----------
  const serverToday = () => { const n = new Date(); return L.isoOf(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())); };
  handle.remind = remind;
  return handle;
  async function handle({ method, path, query, body, token }) {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(path);
      if (!m) continue;
      const c = { db, method, query, body: body && typeof body === 'object' ? body : {}, token, params: {} };
      r.keys.forEach((k, i) => { c.params[k] = decodeURIComponent(m[i + 1]); });
      // Der Kalendertag kommt vom Gerät (Zeitzone), darf aber höchstens einen Tag vom Server abweichen.
      const st = serverToday(), claimed = query.today || c.body.today;
      c.today = L.isIso(claimed) && Math.abs(L.diffDays(st, claimed)) <= 1 ? claimed : st;
      if (!r.open) {
        const s = token && db.get('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.created > ?', sha(token), Date.now() - 365 * 864e5);
        if (!s) bad('Bitte melde dich an.', 401);
        c.user = s;
        c.hh = db.get('SELECT * FROM households WHERE id = ?', s.household_id);
        c.members = membersOf(db, c.hh.id);
      }
      return r.handler(c);
    }
    bad('Nicht gefunden.', 404);
  };
}
