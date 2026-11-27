// Freunde zum warmen Gericht einladen: vom Essen aus (welche Freunde?) und von einer Person aus (welches Essen?).
// Eingeladen wird nur, wer befreundet ist und nicht im eigenen Haushalt wohnt. Zusagen kann der Gast unter „Leute“.
import { S, get, post, del, esc, ico, toast, todayISO, addDays, WD, wdOf, dateLabel, openSheet, drawSheet, avatar } from './core.js';

const GUEST_STATE = { pending: 'eingeladen', accepted: 'kommt' };
const myId = () => S.me.user.id;
// Wer eingeladen werden kann: eigene warme Gerichte ab heute, keine Reste, nicht selbst Gast
export const canInvite = m => m.slot === 'dinner' && !m.leftoverOf && !m.guestOf && m.date >= todayISO() && m.eaters.some(e => e.userId === myId());

// Vom Essen aus: Liste der Freunde mit Einladen / Zurückziehen
export async function openGuestsSheet(meal, done) {
  const { friends } = await get('/api/friends');
  const st = { meal };
  const set = m => { st.meal = m; drawSheet(); done && done(m); };
  openSheet({
    title: 'Freunde einladen',
    render: () => {
      const m = st.meal;
      let h = '<p class="note">' + WD[wdOf(m.date)] + ', ' + dateLabel(m.date) + ': <b>' + esc(m.name) + '</b>. Wer zusagt, isst mit. Seine Portion kommt auf euren Einkaufszettel, nicht in eure Kasse.</p>';
      if (!friends.length) return h + '<p class="note">Du hast noch keine Freunde außerhalb deines Haushalts. Unter <b>Leute</b> findest du deinen Freundes-Link.</p>';
      return h + '<div class="card"><div class="rows">' + friends.map(f => {
        const g = m.guests.find(x => x.userId === f.id);
        return '<div class="row">' + avatar(f) + '<span class="grow"><span class="nm">' + esc(f.display) + '</span>' + (g ? '<span class="why">' + GUEST_STATE[g.status] + '</span>' : '') + '</span>' +
          (g ? '<button class="linkbtn" data-act="uninvite" data-id="' + f.id + '">Zurückziehen</button>' : '<button class="linkbtn" data-act="invite" data-id="' + f.id + '">' + ico.plus + 'Einladen</button>') + '</div>';
      }).join('') + '</div></div>';
    },
    actions: {
      invite: async el => { set((await post('/api/meals/' + st.meal.id + '/invite', { userId: +el.dataset.id })).meal); toast('Eingeladen'); },
      uninvite: async el => { set((await del('/api/meals/' + st.meal.id + '/invite/' + el.dataset.id)).meal); }
    }
  });
}

// Von einer Person aus: eigene warme Gerichte der nächsten zwei Wochen
export async function openInviteFriendSheet(friend, done) {
  const from = todayISO();
  const st = { meals: (await get('/api/meals?from=' + from + '&to=' + addDays(from, 13))).meals.filter(canInvite) };
  openSheet({
    title: friend.display + ' zum Essen einladen', // drawSheet escapt den Titel
    render: () => {
      if (!st.meals.length) return '<p class="note">In den nächsten zwei Wochen ist kein warmes Gericht geplant, bei dem du mitisst. Plane eins unter <b>Heute</b> oder <b>Plan</b> und lade dann ein.</p>';
      return '<div class="card"><div class="rows">' + st.meals.map(m => {
        const g = m.guests.find(x => x.userId === friend.id);
        return '<div class="row"><span class="grow"><span class="nm">' + esc(m.name) + '</span><span class="why">' + WD[wdOf(m.date)] + ', ' + dateLabel(m.date) +
          (m.guests.length ? ' · Gäste: ' + m.guests.map(x => esc(x.display)).join(', ') : '') + '</span></span>' +
          (g ? '<span class="pill">' + GUEST_STATE[g.status] + '</span>' : '<button class="linkbtn" data-act="inviteTo" data-id="' + m.id + '">Einladen</button>') + '</div>';
      }).join('') + '</div></div><p class="note">Wer zusagt, isst mit. Die Portion kommt auf euren Einkaufszettel, nicht in eure Kasse.</p>';
    },
    actions: {
      inviteTo: async el => {
        const r = await post('/api/meals/' + el.dataset.id + '/invite', { userId: friend.id });
        st.meals = st.meals.map(m => (m.id === r.meal.id ? r.meal : m));
        drawSheet(); toast('Eingeladen'); done && done();
      }
    }
  });
}
