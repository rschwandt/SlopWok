// Ansicht „Leute": Einladungen und Anfragen, Neuigkeiten, Wochenrangliste, Haushalt und Freunde mit Fortschritt,
// Woki, High Five und Anstupsen, Freunde finden (Freundes-Link, Suche), Haushalt verwalten.
import { S, get, post, patch, del, esc, ico, nf, head, avatar, settingsBtn, toast, copyText, ago, loadDishes, WD, wdOf, dateLabel, openSheet, closeSheet } from './core.js';
import { woki, wokiLive } from './woki.js';
import { openInviteFriendSheet } from './invite.js';

let data = null, results = null, query = '';

async function load() {
  data = await get('/api/people');
  S.me.invites = data.invites.length;
  if (data.notifications.some(n => !n.read)) { post('/api/notifications/read').catch(() => {}); S.me.unread = 0; }
}

const friendLink = () => location.origin + '/#friend=' + data.friendCode;
const dayLabel = d => WD[wdOf(d)] + ', ' + dateLabel(d);
const NOTIF_ICON = { nudge: () => woki('nudge'), highfive: () => woki('happy'), friend: () => woki('happy'), invite: () => ico.plate };

function personCard(p) {
  let h = '<article class="card person"><div class="person-top">' + (p.visible && p.woki ? wokiLive(p.woki, { cls: 'woki live mini', label: 'Woki: ' + esc(p.woki.title) }) : avatar(p, 'big')) +
    '<div><span class="nm">' + esc(p.display) + (p.self ? ' <span class="muted">(du)</span>' : '') + '</span>' +
    '<span class="why muted">@' + esc(p.name) + (p.visible && p.woki ? ' · Woki ' + esc(p.woki.title) : '') + '</span></div>' +
    (p.visible && p.streak ? '<span class="streak" title="Tage in Folge mit mindestens 80 % des Proteinziels">' + ico.flame + p.streak + (p.streak === 1 ? ' Tag' : ' Tage') + '</span>' : '') + '</div>';
  const acts = [];
  if (!p.visible) {
    h += '<p class="note">Teilt den eigenen Fortschritt nicht mit dir.</p>';
  } else {
    const t = p.today, pct = Math.min(100, t.eatP / p.pGoal * 100);
    h += '<div><div class="split"><span><b class="num">' + nf(t.eatP) + '</b> <span class="muted">/ ' + p.pGoal + ' g Protein heute</span></span><span class="muted num">' + t.eaten + ' / ' + t.meals + ' Mahlzeiten</span></div>' +
      '<div class="bar" role="img" aria-label="' + Math.round(pct) + ' Prozent des Proteinziels"><i class="eaten" style="width:' + pct.toFixed(1) + '%"></i></div></div>';
    h += '<div class="dots">' + p.week.map(d => '<span class="dot-day' + (d.hit ? ' hit' : '') + '" title="' + dateLabel(d.date) + ': ' + Math.round(d.pct * 100) + ' %"><i style="--p:' + Math.round(d.pct * 100) + '"></i>' + WD[wdOf(d.date)] + '</span>').join('') + '</div>';
    if (!p.self) {
      if (p.canHighFive) acts.push(p.highFived ? '<button class="linkbtn" disabled>' + ico.hand + 'High Five gegeben</button>' : '<button class="linkbtn hi5" data-act="highfive" data-id="' + p.id + '">' + ico.hand + 'High Five</button>');
      else if (p.canNudge) acts.push(p.nudgeWait > 0 ? '<button class="linkbtn" disabled>' + ico.hand + 'Angestupst</button>' : '<button class="linkbtn" data-act="nudge" data-id="' + p.id + '">' + ico.hand + 'Anstupsen</button>');
    }
    acts.push('<button class="linkbtn" data-act="history" data-id="' + p.id + '">Verlauf</button>');
  }
  if (!p.self && !p.sameHousehold) {
    acts.push('<button class="linkbtn" data-act="inviteFriend" data-id="' + p.id + '">' + ico.plate + 'Zum Essen einladen</button>');
    acts.push('<button class="linkbtn" data-act="unfriend" data-id="' + p.id + '">Entfernen</button>');
  }
  return h + (acts.length ? '<div class="actions">' + acts.join('') + '</div>' : '') + '</article>';
}

function renderInbox() {
  let h = '';
  if (data.invites.length) h += '<div class="card invite-card"><h2>Einladungen zum Essen</h2><div class="rows">' + data.invites.map(i =>
    '<div class="invite-row"><span class="why">' + esc(i.host || 'Jemand') + ' lädt dich ein · ' + dayLabel(i.date) + '</span><span class="nm">' + esc(i.name || 'Abendessen') + '</span>' +
    '<div class="actions"><button class="btn sm" data-act="acceptInvite" data-id="' + i.mealId + '">Zusagen</button><button class="linkbtn" data-act="declineInvite" data-id="' + i.mealId + '">Absagen</button></div></div>').join('') +
    '</div><p class="note">Sagst du zu, wirst du an dem Tag bei eurem eigenen Abendessen ausgetragen. Für dich kauft dann der Haushalt ein, der eingeladen hat.</p></div>';
  if (data.requests.incoming.length) h += '<div class="card"><h2>Freundschaftsanfragen</h2><div class="rows">' + data.requests.incoming.map(u =>
    '<div class="row">' + avatar(u) + '<span class="grow"><span class="nm">' + esc(u.display) + '</span><span class="why">@' + esc(u.name) + '</span></span>' +
    '<button class="btn sm" data-act="acceptFriend" data-id="' + u.id + '">Annehmen</button><button class="linkbtn" data-act="declineFriend" data-id="' + u.id + '">Ablehnen</button></div>').join('') + '</div></div>';
  return h;
}

function renderRanking() {
  if (data.ranking.length < 2) return '';
  return '<div class="card"><div class="split"><h2>Diese Woche</h2><span class="note">Tage mit Proteinziel</span></div><ol class="rank">' + data.ranking.map((r, i) =>
    '<li' + (r.self ? ' class="me"' : '') + '><span class="pos">' + (i + 1) + '</span><span class="grow">' + esc(r.self ? 'Du' : r.display) + '</span>' +
    (r.streak ? '<span class="streak">' + ico.flame + r.streak + '</span>' : '') + '<b class="num">' + r.hits + '<small> / ' + r.days + '</small></b></li>').join('') + '</ol></div>';
}

function renderFind() {
  const state = u => u.friend === 'friends' ? '<span class="pill">befreundet</span>'
    : u.friend === 'sent' ? '<span class="pill t">angefragt</span>'
    : u.friend === 'received' ? '<button class="linkbtn" data-act="acceptFriend" data-id="' + u.id + '">Annehmen</button>'
    : '<button class="linkbtn" data-act="requestFriend" data-id="' + u.id + '">' + ico.plus + 'Anfragen</button>';
  return '<div class="card"><h2>Freunde finden</h2>' +
    '<div class="field"><span class="lbl">Dein Freundes-Link</span><span class="note">Wer ihn öffnet, ist sofort mit dir befreundet, auch neue Leute nach der Anmeldung. Ihr teilt keinen Einkauf und keine Kasse.</span>' +
    '<div class="actions"><button class="btn" data-act="copyFriend">' + ico.copy + 'Link kopieren</button>' + (navigator.share ? '<button class="linkbtn" data-act="shareFriend">Teilen</button>' : '') +
    '<button class="linkbtn" data-act="newFriendCode">Neuen Link erzeugen</button></div></div>' +
    '<form class="inline" data-form="search"><input class="input" name="q" minlength="2" maxlength="24" required placeholder="Benutzername" value="' + esc(query) + '" autocapitalize="none" aria-label="Benutzername suchen"><button class="btn">Suchen</button></form>' +
    (results ? (results.length ? '<div class="rows">' + results.map(u => '<div class="row">' + avatar(u) + '<span class="grow"><span class="nm">' + esc(u.display) + '</span><span class="why">@' + esc(u.name) + '</span></span>' + state(u) + '</div>').join('') + '</div>'
      : '<p class="note">Niemand gefunden. Gib den genauen Benutzernamen ein. Teile davon finden nur Leute, die „Alle“ gewählt haben.</p>') : '') +
    (data.requests.outgoing.length ? '<div class="field"><span class="lbl">Noch nicht angenommen</span><div class="rows">' + data.requests.outgoing.map(u =>
      '<div class="row">' + avatar(u) + '<span class="grow"><span class="nm">' + esc(u.display) + '</span></span><button class="linkbtn" data-act="declineFriend" data-id="' + u.id + '">Zurückziehen</button></div>').join('') + '</div></div>' : '') + '</div>';
}

function render() {
  const hh = S.me.household;
  let h = head(data && data.friends.length ? data.friends.length + (data.friends.length === 1 ? ' Freund' : ' Freunde') + ' · ' + hh.members.length + ' im Haushalt' : 'Gemeinsam dranbleiben', 'Leute', settingsBtn());
  if (!data) return h;
  h += renderInbox();
  if (data.notifications.length) {
    h += '<div class="card"><h2>Neuigkeiten</h2><div>' + data.notifications.slice(0, 6).map(n =>
      '<div class="notif' + (n.read ? '' : ' unread') + '">' + (NOTIF_ICON[n.kind] ? NOTIF_ICON[n.kind]() : '') + '<span>' + esc(n.text) + '</span><time>' + ago(n.created) + '</time></div>').join('') + '</div></div>';
  }
  h += renderRanking();
  h += '<div class="split"><h2>' + esc(hh.name) + '</h2></div>' + data.household.map(personCard).join('');
  if (hh.members.length < 2) h += '<div class="hint">' + ico.info + '<span>Du wohnst allein? Unten findest du den Link für Mitbewohner. Freunde aus anderen Haushalten lädst du mit deinem Freundes-Link ein.</span></div>';
  h += '<div class="split"><h2>Freunde</h2></div>' + (data.friends.length ? data.friends.map(personCard).join('')
    : '<p class="note">Freunde wohnen woanders: Ihr seht euren Fortschritt, gebt euch High Fives und ladet euch zum Essen ein, ohne gemeinsamen Einkauf.</p>');
  h += renderFind();

  const link = location.origin + '/#join=' + hh.invite;
  h += '<div class="card"><h2>Haushalt</h2><form class="inline" data-form="hhName"><input class="input" name="name" maxlength="60" required value="' + esc(hh.name) + '" aria-label="Name des Haushalts"><button class="linkbtn">Umbenennen</button></form>' +
    '<div class="field"><span class="lbl">Einladungscode für Mitbewohner</span><div class="actions"><span class="code">' + esc(hh.invite) + '</span><button class="linkbtn" data-act="copyInvite" data-link="' + esc(link) + '">' + ico.copy + 'Link kopieren</button>' +
    (navigator.share ? '<button class="linkbtn" data-act="shareInvite" data-link="' + esc(link) + '">Teilen</button>' : '') + '</div>' +
    '<span class="note">Wer den Code kennt, kann beitreten und sieht Plan, Einkauf und Kasse. <button class="linkbtn" data-act="newInvite" style="margin-top:6px">Neuen Code erzeugen</button></span></div>' +
    '<form class="field" data-form="join"><label for="j-code">Einem anderen Haushalt beitreten</label><div class="inline"><input class="input" id="j-code" name="code" maxlength="16" required placeholder="Code" autocapitalize="characters" autocomplete="off"><button class="linkbtn">Beitreten</button></div></form>' +
    (hh.members.length > 1 ? '<div class="actions"><button class="linkbtn danger" data-act="leave">Haushalt verlassen</button></div>' : '') + '</div>';
  return h;
}

async function openHistory(id) {
  const r = await get('/api/progress/' + id + '?days=28');
  const hits = r.days.filter(d => d.hit).length;
  openSheet({
    title: 'Verlauf: ' + r.user.display,
    render: () => '<div class="meters"><div class="meter"><span class="eyebrow">In Folge</span><div class="big num">' + r.streak + ' <small>' + (r.streak === 1 ? 'Tag' : 'Tage') + '</small></div></div>' +
      '<div class="meter"><span class="eyebrow">4 Wochen</span><div class="big num">' + hits + ' <small>/ 28 Tage geschafft</small></div></div></div>' +
      '<div class="card"><span class="note">Geschafft heißt: mindestens 80 % von ' + r.pGoal + ' g Protein gegessen und abgehakt.</span>' +
      [0, 1, 2, 3].map(w => '<div class="dots">' + r.days.slice(w * 7, w * 7 + 7).map(d => '<span class="dot-day' + (d.hit ? ' hit' : '') + '"><i style="--p:' + Math.round(Math.min(1, d.eatP / r.pGoal) * 100) + '"></i>' + new Date(d.date + 'T00:00:00Z').getUTCDate() + '.</span>').join('') + '</div>').join('') + '</div>' +
      '<div class="card"><div class="rows">' + r.days.slice(-7).reverse().map(d => '<div class="row"><span class="grow"><span class="nm">' + WD[wdOf(d.date)] + ', ' + dateLabel(d.date) + '</span><span class="why">' + d.eaten + ' von ' + d.meals + ' Mahlzeiten</span></span>' +
        '<span class="pill">' + nf(d.eatP) + ' g</span><span class="pill k">' + nf(d.eatK) + ' kcal</span></div>').join('') + '</div></div>'
  });
}

const person = id => data.friends.find(p => p.id === +id) || data.household.find(p => p.id === +id);
const actions = {
  nudge: async el => { await post('/api/nudge', { userId: +el.dataset.id }); toast('Angestupst'); await S.refresh(); },
  highfive: async el => { await post('/api/highfive', { userId: +el.dataset.id }); toast('High Five!'); await S.refresh(); },
  history: el => openHistory(+el.dataset.id),
  inviteFriend: el => openInviteFriendSheet(person(el.dataset.id)),
  requestFriend: async el => {
    const r = await post('/api/friends', { userId: +el.dataset.id });
    toast(r.friend === 'friends' ? 'Ihr seid jetzt befreundet' : 'Anfrage geschickt');
    results = null; query = ''; await S.refresh();
  },
  acceptFriend: async el => { await post('/api/friends/' + el.dataset.id + '/accept'); toast('Ihr seid jetzt befreundet'); results = null; await S.refresh(); },
  declineFriend: async el => { await del('/api/friends/' + el.dataset.id); await S.refresh(); },
  unfriend: el => {
    const p = person(el.dataset.id);
    openSheet({
      title: 'Freundschaft beenden?',
      render: () => '<p>Du und ' + esc(p.display) + ' seht dann euren Fortschritt nicht mehr (außer jemand teilt mit allen). Einladungen, die schon stehen, bleiben.</p>' +
        '<div class="actions"><button class="linkbtn danger" data-act="yes">Ja, beenden</button><button class="linkbtn" data-act="closeSheet">Abbrechen</button></div>',
      actions: { yes: async () => { await del('/api/friends/' + p.id); closeSheet(); await S.refresh(); } }
    });
  },
  acceptInvite: async el => {
    const r = await post('/api/invites/' + el.dataset.id + '/accept');
    toast(r.left ? 'Zugesagt. Bei eurem eigenen Abendessen bist du ausgetragen.' : 'Zugesagt');
    await S.refresh();
  },
  declineInvite: async el => { await post('/api/invites/' + el.dataset.id + '/decline'); toast('Abgesagt'); await S.refresh(); },
  copyFriend: () => copyText(friendLink(), 'Freundes-Link kopiert'),
  shareFriend: () => navigator.share({ title: 'SlopWok', text: 'Lass uns bei SlopWok gegenseitig dranbleiben:', url: friendLink() }).catch(() => {}),
  newFriendCode: async () => { data.friendCode = (await post('/api/friends/code')).friendCode; toast('Neuer Link. Der alte gilt nicht mehr.'); S.render(); },
  copyInvite: el => copyText(el.dataset.link, 'Einladungslink kopiert'),
  shareInvite: el => navigator.share({ title: 'SlopWok', text: 'Komm in unseren Haushalt bei SlopWok:', url: el.dataset.link }).catch(() => {}),
  newInvite: async () => { S.me = await post('/api/household/invite'); toast('Neuer Code. Der alte gilt nicht mehr.'); S.render(); },
  leave: () => {
    openSheet({
      title: 'Haushalt verlassen?',
      render: () => '<p>Du planst danach wieder allein. Aus künftigen gemeinsamen Mahlzeiten wirst du ausgetragen. Offene Beträge in der Kasse bleiben für die anderen sichtbar.</p>' +
        '<div class="actions"><button class="linkbtn danger" data-act="yes">Ja, verlassen</button><button class="linkbtn" data-act="closeSheet">Abbrechen</button></div>',
      actions: { yes: async () => { S.me = await post('/api/household/leave'); closeSheet(); await loadDishes(); await S.refresh(); } }
    });
  }
};
const submit = {
  search: async d => { query = d.q; results = (await get('/api/users/search?q=' + encodeURIComponent(d.q))).users; S.render(); },
  hhName: async d => { S.me = await patch('/api/household', { name: d.name }); toast('Umbenannt'); S.render(); },
  join: async d => { S.me = await post('/api/household/join', { code: d.code }); await loadDishes(); toast('Willkommen im Haushalt „' + S.me.household.name + '“'); await S.refresh(); }
};
export default { load, render, actions, submit, enter: () => { results = null; query = ''; } };
