// Fachlogik: Mahlzeiten laden, Einkaufsliste, Kostenverteilung, Fortschritt.

const DAY = 86400000;
export const isIso = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
export const parseD = s => Date.parse(s + 'T00:00:00Z');
export const isoOf = t => new Date(t).toISOString().slice(0, 10);
export const addDays = (iso, n) => isoOf(parseD(iso) + n * DAY);
export const wdOf = iso => (new Date(parseD(iso)).getUTCDay() + 6) % 7; // Montag = 0
export const diffDays = (a, b) => Math.round((parseD(b) - parseD(a)) / DAY);
const WD = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

// mode: 'manual' = selbst planen, 'auto' = freie Mahlzeiten werden aus dem Fundus vorgeschlagen
export const DEFAULT_USER = {
  // share: wer den Fortschritt sieht: 'none', 'household', 'friends' (Haushalt und Freunde), 'all'
  pGoal: 130, kGoal: 2800, portion: 1, share: 'friends', nudge: true,
  mode: 'manual', autoSlots: ['breakfast', 'lunch', 'snack', 'dinner'], autoLeftover: true, profile: null,
  photos: false, // Fotos zu Gerichten gibt es nur für die, die sie unter Einstellungen › Optionen einschalten
  // Woki zeigt, wie man isst; remind: Uhrzeit der täglichen Erinnerung (null = aus), tz: Zeitzone des Geräts
  woki: true, remind: '19:00', tz: null
};
export const DEFAULT_HH = { shopDays: [0, 2, 5], split: 'equal' };
export const userSettings = u => ({ ...DEFAULT_USER, ...JSON.parse(u.settings || '{}') });
export const hhSettings = h => ({ ...DEFAULT_HH, ...JSON.parse(h.settings || '{}') });

// ---------- Mahlzeiten ----------
export function loadMeals(db, where, params) {
  const rows = db.all(`SELECT m.*, d.name AS dish_name, d.data AS dish_data, d.owner_id AS dish_owner, p.rev AS photo_rev
                       FROM meals m LEFT JOIN dishes d ON d.id = m.dish_id
                       LEFT JOIN dish_photos p ON p.dish_id = m.dish_id AND p.household_id = m.household_id
                       WHERE ${where} ORDER BY m.date, m.id`, ...params);
  if (!rows.length) return [];
  const byId = new Map();
  const meals = rows.map(r => {
    const dish = r.dish_data ? { id: r.dish_id, ...JSON.parse(r.dish_data), photo: r.photo_rev } : null;
    const custom = r.custom ? JSON.parse(r.custom) : null;
    const m = {
      id: r.id, householdId: r.household_id, date: r.date, slot: r.slot, dishId: r.dish_id, cookId: r.cook_id, leftoverOf: r.leftover_of, auto: !!r.auto, swiped: !!r.swiped, pinned: !!r.pinned,
      name: dish ? dish.name : custom ? custom.name : '?', protein: dish ? dish.protein : custom ? custom.protein : 0,
      kcal: dish ? dish.kcal : custom ? custom.kcal : 0, dish, custom: !!custom, eaters: [], leftoverPortions: 0,
      guests: [], guestPortions: 0 // eingeladene Freunde aus anderen Haushalten (meal_invites)
    };
    byId.set(m.id, m);
    return m;
  });
  const ids = [...byId.keys()];
  const marks = ids.map(() => '?').join(',');
  for (const e of db.all(`SELECT * FROM meal_eaters WHERE meal_id IN (${marks})`, ...ids))
    byId.get(e.meal_id).eaters.push({ userId: e.user_id, portions: e.portions, eaten: !!e.eaten, actual: e.actual ? JSON.parse(e.actual) : null });
  // Reste, die aus diesen Mahlzeiten später gegessen werden, zählen zur Kochmenge der Quelle
  for (const r of db.all(`SELECT m.leftover_of AS src, SUM(e.portions) AS p FROM meals m JOIN meal_eaters e ON e.meal_id = m.id
                          WHERE m.leftover_of IN (${marks}) AND e.actual IS NULL GROUP BY m.leftover_of`, ...ids))
    byId.get(r.src).leftoverPortions = r.p || 0;
  // Gäste, die zugesagt haben, essen mit: Ihre Portion kauft und kocht der Haushalt, der eingeladen hat.
  // An der Kasse und am Fortschritt der Gastgeber ändern sie nichts.
  for (const r of db.all(`SELECT i.meal_id, i.guest_id, i.portions, i.status, u.display FROM meal_invites i JOIN users u ON u.id = i.guest_id
                          WHERE i.meal_id IN (${marks}) AND i.status != 'declined' ORDER BY i.created`, ...ids)) {
    const m = byId.get(r.meal_id);
    m.guests.push({ userId: r.guest_id, display: r.display, portions: r.portions, status: r.status });
    if (r.status === 'accepted') m.guestPortions += r.portions;
  }
  // Gekocht und eingekauft wird nur für die, die wirklich mitessen. Wer anders isst (auswärts, etwas anderes),
  // zählt nicht; eine an den Rest für morgen gegebene Portion zählt über leftoverPortions.
  for (const m of meals) m.cook = m.leftoverOf ? 0 : m.eaters.reduce((a, e) => a + (e.actual ? 0 : e.portions), 0) + m.leftoverPortions + m.guestPortions;
  return meals;
}
export const mealsInRange = (db, hhId, from, to) => loadMeals(db, 'm.household_id = ? AND m.date BETWEEN ? AND ?', [hhId, from, to]);

// ---------- Einkauf ----------
// Der Einkauf an einem Einkaufstag deckt alle Tage bis zum Tag vor dem nächsten Einkaufstag ab.
export function tripRange(shopDays, date) {
  const days = shopDays && shopDays.length ? shopDays : DEFAULT_HH.shopDays;
  let from = date;
  for (let i = 0; i < 7 && !days.includes(wdOf(from)); i++) from = addDays(from, -1);
  let next = addDays(from, 1);
  for (let i = 0; i < 7 && !days.includes(wdOf(next)); i++) next = addDays(next, 1);
  return { from, to: addDays(next, -1) };
}

const slug = s => s.toLowerCase().replace(/\s+/g, ' ').trim();
export function shoppingItems(meals) {
  const items = new Map(), basics = new Map();
  for (const m of meals) {
    if (!m.dish || m.leftoverOf || !(m.cook > 0)) continue;
    const label = m.dish.name.split(/ mit | vom /)[0] + ' (' + WD[wdOf(m.date)] + ')';
    for (const ing of m.dish.ingredients || []) {
      const key = slug(ing.name) + '|' + ing.unit;
      let it = items.get(key);
      if (!it) items.set(key, (it = { key, name: ing.name, unit: ing.unit, category: ing.category, store: ing.store || '', pack: ing.pack || null, need: 0, why: [] }));
      if (!it.pack && ing.pack) it.pack = ing.pack;
      if (!it.store && ing.store) it.store = ing.store;
      it.need += ing.amount * m.cook;
      if (!it.why.includes(label)) it.why.push(label);
    }
    for (const b of m.dish.basics || []) {
      const e = basics.get(slug(b)) || { name: b, why: [] };
      const short = m.dish.name.split(/ mit | vom /)[0];
      if (!e.why.includes(short)) e.why.push(short);
      basics.set(slug(b), e);
    }
  }
  const list = [...items.values()].map(it => {
    it.need = Math.round(it.need * 100) / 100;
    if (it.pack && it.pack.size > 0) it.packs = Math.max(1, Math.ceil(it.need / it.pack.size - 1e-6));
    return it;
  });
  return { items: list, basics: [...basics.values()].sort((a, b) => a.name.localeCompare(b.name, 'de')) };
}

// ---------- Geld ----------
// Verteilt total (Cent) nach Gewichten; Rundungsreste gehen an die größten Nachkommaanteile.
export function splitCents(total, weights) {
  const ids = Object.keys(weights).filter(id => weights[id] > 0);
  const sum = ids.reduce((a, id) => a + weights[id], 0);
  if (!ids.length || !(sum > 0)) return {};
  const exact = ids.map(id => ({ id, x: total * weights[id] / sum }));
  const out = {};
  let rest = total;
  for (const e of exact) { out[e.id] = Math.floor(e.x); rest -= out[e.id]; }
  exact.sort((a, b) => (b.x - Math.floor(b.x)) - (a.x - Math.floor(a.x)) || a.id - b.id);
  for (let i = 0; rest > 0; i = (i + 1) % exact.length, rest--) out[exact[i].id]++;
  return out;
}

// Geplante Kalorien pro Person im Zeitraum – Maß für „wer isst wie viel mit". Zählt nur, was eingekauft wird:
// Gerichte, die man wirklich mitisst, keine freien Einträge (z. B. auswärts) und nichts, wofür man anders isst.
export function kcalWeights(meals, memberIds) {
  const w = Object.fromEntries(memberIds.map(id => [id, 0]));
  for (const m of meals) if (m.dish) for (const e of m.eaters) if (e.userId in w && !e.actual) w[e.userId] += m.kcal * e.portions;
  return w;
}

// Saldo je Person: ausgelegt minus eigener Anteil. Positiv = bekommt Geld zurück.
export function balances(db, hhId) {
  const bal = {};
  for (const r of db.all('SELECT payer_id AS id, SUM(cents) AS c FROM expenses WHERE household_id = ? GROUP BY payer_id', hhId))
    bal[r.id] = (bal[r.id] || 0) + r.c;
  for (const r of db.all(`SELECT s.user_id AS id, SUM(s.cents) AS c FROM expense_shares s JOIN expenses e ON e.id = s.expense_id
                          WHERE e.household_id = ? GROUP BY s.user_id`, hhId))
    bal[r.id] = (bal[r.id] || 0) - r.c;
  return bal;
}

// Möglichst wenige Überweisungen, die alle Salden ausgleichen.
export function settle(bal) {
  const debt = [], cred = [];
  for (const [id, c] of Object.entries(bal)) { if (c < 0) debt.push({ id: +id, c: -c }); else if (c > 0) cred.push({ id: +id, c }); }
  debt.sort((a, b) => b.c - a.c); cred.sort((a, b) => b.c - a.c);
  const out = [];
  let i = 0, j = 0;
  while (i < debt.length && j < cred.length) {
    const x = Math.min(debt[i].c, cred[j].c);
    if (x > 0) out.push({ from: debt[i].id, to: cred[j].id, cents: x });
    debt[i].c -= x; cred[j].c -= x;
    if (!debt[i].c) i++;
    if (!cred[j].c) j++;
  }
  return out;
}

// Wer ist als Nächstes mit Einkaufen dran: wenigste Einkäufe in den letzten 8 Wochen, bei Gleichstand niedrigster Saldo.
export function nextShopper(db, hhId, memberIds, today) {
  if (memberIds.length < 2) return memberIds[0] ?? null;
  const since = addDays(today, -56);
  const count = Object.fromEntries(memberIds.map(id => [id, 0]));
  for (const r of db.all('SELECT shopper_id AS id, COUNT(*) AS n FROM trips WHERE household_id = ? AND from_date >= ? AND shopper_id IS NOT NULL AND done_at IS NOT NULL GROUP BY shopper_id', hhId, since))
    if (r.id in count) count[r.id] = r.n;
  const bal = balances(db, hhId);
  return [...memberIds].sort((a, b) => count[a] - count[b] || (bal[a] || 0) - (bal[b] || 0) || a - b)[0];
}

// ---------- Fortschritt ----------
export function progress(db, user, from, to) {
  const s = userSettings(user);
  const days = {};
  for (let d = from; d <= to; d = addDays(d, 1)) days[d] = { date: d, planP: 0, planK: 0, eatP: 0, eatK: 0, meals: 0, eaten: 0 };
  const rows = db.all(`SELECT m.date, m.custom, d.data, e.portions, e.eaten, e.actual FROM meal_eaters e JOIN meals m ON m.id = e.meal_id
                       LEFT JOIN dishes d ON d.id = m.dish_id WHERE e.user_id = ? AND m.date BETWEEN ? AND ?
                       UNION ALL
                       SELECT m.date, m.custom, d.data, i.portions, i.eaten, NULL FROM meal_invites i JOIN meals m ON m.id = i.meal_id
                       LEFT JOIN dishes d ON d.id = m.dish_id WHERE i.guest_id = ? AND i.status = 'accepted' AND m.date BETWEEN ? AND ?`, user.id, from, to, user.id, from, to);
  for (const r of rows) {
    // Stattdessen gegessen: die Schätzung gilt für die ganze Mahlzeit, unabhängig von den geplanten Portionen
    const act = r.actual ? JSON.parse(r.actual) : null;
    const src = act ? act : r.data ? JSON.parse(r.data) : r.custom ? JSON.parse(r.custom) : { protein: 0, kcal: 0 };
    const mult = act ? 1 : r.portions, day = days[r.date], p = src.protein * mult, k = src.kcal * mult;
    day.planP += p; day.planK += k; day.meals++;
    if (r.eaten) { day.eatP += p; day.eatK += k; day.eaten++; }
  }
  const list = Object.values(days).map(d => ({
    ...d, planP: Math.round(d.planP), planK: Math.round(d.planK), eatP: Math.round(d.eatP), eatK: Math.round(d.eatK),
    hit: d.eatP >= 0.8 * s.pGoal
  }));
  return { pGoal: s.pGoal, kGoal: s.kGoal, days: list };
}

// Befreundet heißt: Anfrage angenommen (friendships speichert jedes Paar einmal, kleinere ID zuerst)
export const pairOf = (x, y) => (x < y ? [x, y] : [y, x]);
export const areFriends = (db, x, y) => !!db.get('SELECT 1 FROM friendships WHERE a_id = ? AND b_id = ? AND accepted IS NOT NULL', ...pairOf(x, y));
export const friendIds = (db, id) => db.all('SELECT CASE WHEN a_id = ? THEN b_id ELSE a_id END AS id FROM friendships WHERE (a_id = ? OR b_id = ?) AND accepted IS NOT NULL', id, id, id).map(r => r.id);

// Tage in Folge mit mindestens 80 % des Proteinziels. Der heutige Tag zählt mit, sobald er geschafft ist.
export function streak(db, user, today) {
  const { days } = progress(db, user, addDays(today, -89), today);
  let n = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].hit) n++;
    else if (i !== days.length - 1) break;
  }
  return n;
}

// Pro Tag höchstens ein vorgeschlagenes warmes Gericht im Haushalt. Entsteht z. B., wenn jemand mit eigenem
// Vorschlagsplan einem Haushalt beitritt. Weitere Vorschläge (noch nicht gegessen, niemand kocht) gehen im
// ältesten auf: ihre Esser essen dort mit, ihr Rest für morgen wandert mit. Gibt die Zahl der aufgelösten zurück.
export function mergeAutoDinners(db, hhId, from) {
  const byDate = new Map();
  for (const m of db.all("SELECT * FROM meals WHERE household_id = ? AND date >= ? AND slot = 'dinner' AND auto = 1 AND leftover_of IS NULL ORDER BY date, id", hhId, from))
    (byDate.get(m.date) || byDate.set(m.date, []).get(m.date)).push(m);
  let n = 0;
  for (const [keep, ...others] of byDate.values()) {
    for (const o of others) {
      if (o.cook_id || db.get('SELECT 1 FROM meal_eaters WHERE meal_id = ? AND eaten = 1', o.id) || db.get('SELECT 1 FROM meal_invites WHERE meal_id = ?', o.id)) continue;
      for (const e of db.all('SELECT user_id, portions FROM meal_eaters WHERE meal_id = ?', o.id))
        db.run('INSERT OR IGNORE INTO meal_eaters (meal_id, user_id, portions) VALUES (?, ?, ?)', keep.id, e.user_id, e.portions);
      for (const kid of db.all('SELECT id FROM meals WHERE leftover_of = ?', o.id)) {
        const target = db.get('SELECT id FROM meals WHERE leftover_of = ? ORDER BY id LIMIT 1', keep.id);
        if (!target) { db.run('UPDATE meals SET leftover_of = ?, dish_id = ? WHERE id = ?', keep.id, keep.dish_id, kid.id); continue; }
        for (const e of db.all('SELECT user_id, portions, eaten FROM meal_eaters WHERE meal_id = ?', kid.id))
          db.run('INSERT OR IGNORE INTO meal_eaters (meal_id, user_id, portions, eaten) VALUES (?, ?, ?, ?)', target.id, e.user_id, e.portions, e.eaten);
      }
      db.run('DELETE FROM meals WHERE id = ?', o.id); // übrige Reste hängen per ON DELETE CASCADE dran
      n++;
    }
  }
  return n;
}

