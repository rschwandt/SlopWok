# SlopWok

Essensplan, Einkauf und Kasse für mehrere Leute – als Web-App fürs Handy. Entstanden aus einer Einzelnutzer-App für
einen veganen High-Protein-Monatsplan; dessen 41 Gerichte sind als Startbibliothek dabei, dazu 17 weitere (`tools/seed-extra.json`).

- **Haushalt:** Per Einladungscode beitreten. Gemeinsam gegessen wird nur das warme Gericht am Abend: wer isst wie viele
  Portionen mit, wer kocht, wer nimmt den Rest am nächsten Tag als Mittag. Frühstück, Mittag, Snack und Extras plant
  jede Person nur für sich, die anderen sehen und ändern sie nicht.
- **Einkauf:** Die Liste rechnet aus dem Plan die Mengen für alle Esser, rundet auf Packungen und sortiert nach Regal.
  Die App schlägt vor, wer dran ist (wer zuletzt am seltensten einkaufen war).
- **Kasse:** Wer einkauft, trägt den Betrag ein. Aufgeteilt wird gleichmäßig oder nach Verbrauch (geplante Kalorien in
  den Einkaufstagen). Salden und Ausgleichszahlungen inklusive.
- **Ziele:** Aus Gewicht, Größe, Alter, Aktivität und Ziel (abnehmen, halten, zunehmen, Muskelaufbau) berechnet die App
  Mindestwerte für Kalorien und Protein (Mifflin-St Jeor). Eigene Werte gehen weiterhin.
- **Vorschläge oder selbst planen:** Im Vorschlagsmodus füllt die App freie Mahlzeiten aus dem Fundus – abwechslungsreich
  und passend zum Proteinziel, mit „Tauschen" pro Mahlzeit. Wer lieber selbst plant, schaltet das ab.
- **Swipen:** Unter Plan swipet jede Person durch die warmen Gerichte für die kommende Woche. Zuerst landet im Plan,
  was alle mögen, danach kocht jeweils die größte Teilmenge zusammen, die dasselbe mag. Ein Match braucht zwei Personen
  (außer man wohnt allein). Gemochtes, das nicht gekocht wird, kommt in der nächsten Runde nach vorne. Wer kein Match hat,
  bekommt wie gewohnt einen Vorschlag. Selbst Geplantes und schon Eingekauftes bleibt stehen. Ab Montag steht die Woche
  fest und die Runde für die nächste beginnt.
- **Anders gegessen:** Wer nicht nach Plan gegessen hat, schätzt statt Zutaten zu suchen: eine vegane Vorlage
  (Döner, Pizza, Curry, Mensa …), eines der eigenen Gerichte oder „wie geplant“, dazu ein Regler für die Größe. Die
  Zahlen lassen sich danach noch ändern. Das gilt nur für die eigene Person, der Plan der anderen bleibt. Die eigene
  Portion vom warmen Gericht kann als Rest am nächsten Mittag stehen. Über „Extra eintragen“ geht dasselbe für
  Ungeplantes, wahlweise als Extra oder als noch freie Mahlzeit. Richtwerte: `shared/estimates.js`.
- **Fortschritt:** Protein- und Kalorienziel pro Tag, Wochenübersicht, Serie. Sichtbar für niemanden, den Haushalt,
  Haushalt und Freunde (Standard) oder alle – jede Person entscheidet selbst. Wer sichtbar ist, kann angestupst werden
  (In-App und per Push) und bekommt für ein geschafftes Tagesziel ein High Five.
- **Freunde:** Leute aus anderen Haushalten, gegenseitig per Anfrage oder über den persönlichen Freundes-Link (wer ihn
  öffnet, auch nach einer neuen Anmeldung, ist sofort befreundet). Freunde sehen Fortschritt, Serie und Woki (ohne
  Ziel-Zubehör), stehen in der Wochenrangliste und lassen sich zum warmen Gericht einladen. Bei einer Zusage isst der Gast
  mit: Die Portion kocht und kauft der einladende Haushalt, die Kasse bleibt unberührt, beim Gast zählt das Essen für
  den Fortschritt, und beim eigenen Abendessen an dem Tag wird der Gast ausgetragen.
- **Woki als Begleiter:** Woki zeigt auf „Heute“, wie man in den letzten 7 Tagen gegessen hat: eingetragen, Proteinziel,
  Kalorien im Rahmen (neuere Tage zählen mehr). Fünf Stufen von „In Topform“ (sieht aus wie das eigene Ziel: Stirnband,
  Bizeps …) bis „Am Ende“ (raucht, Bierdose und Pommes, Rostflecken). Wer oft zu wenig isst, macht ihn dünn, wer oft zu viel isst, breit. Beim
  Abhaken hüpft er, beim Aufstieg gibt es eine kleine Feier. Dazu eine tägliche Erinnerung per Push zur gewählten Uhrzeit,
  nur wenn es etwas zu sagen gibt. Beides unter Einstellungen › Optionen abschaltbar. Logik: `shared/woki-state.js`.
- **Gerichte:** Von Hand anlegen oder als JSON importieren, das ein KI-Assistent ausfüllt:
  [docs/gerichte-format.md](docs/gerichte-format.md). Importierte Gerichte verlinken auf ihre Originalseite, wenn die Quelle
  bekannt ist (für Bilder und Details).
- **Fotos (Opt-in):** Standardmäßig ausgeschaltet. Wer sie unter Einstellungen › Optionen einschaltet, kann jedem Gericht ein Foto
  geben, auch den mitgelieferten. Je Haushalt gibt es ein Foto pro Gericht, sichtbar nur dort. Der Browser verkleinert,
  der Server entfernt Metadaten wie den Standort.

## Starten

Braucht nur Node.js ab 22.13 – keine Abhängigkeiten, kein Build-Schritt.

```sh
npm start          # http://localhost:8787
npm test
```

Die Daten liegen in `data/slopwok.db` (SQLite; eine ältere `data/kochrunde.db` wird weiterbenutzt). Fotos stehen mit darin. Backup = `VACUUM INTO 'backup.db'` (die Datei allein zu kopieren verliert, was noch in der `-wal`-Datei steht).

| Variable | Bedeutung |
| --- | --- |
| `PORT`, `HOST` | Standard `8787` / `0.0.0.0` |
| `DATA_DIR` | Ordner für die Datenbank, Standard `./data` |
| `REGISTRATION_CODE` | Wenn gesetzt, braucht man diesen Code zum Registrieren. Für öffentlich erreichbare Server empfohlen. |
| `TRUST_PROXY=1` | Hinter einem Reverse Proxy setzen (wertet `X-Forwarded-Proto`/`-For` aus) |
| `VAPID_SUBJECT` | Kontakt für die Push-Dienste, z. B. `mailto:du@example.org`. Apple lehnt Platzhalter ab. |

## Im Netz betreiben

Push-Benachrichtigungen und „Zum Home-Bildschirm" brauchen **HTTPS**. Am einfachsten: Node auf einem kleinen Server
laufen lassen und einen Reverse Proxy davor, z. B. Caddy:

```
slopwok.example.org {
    reverse_proxy localhost:8787
}
```

dazu `TRUST_PROXY=1 REGISTRATION_CODE=… VAPID_SUBJECT=mailto:… npm start`.

Auf dem iPhone funktionieren Push-Benachrichtigungen erst, wenn die App über Safari auf dem Home-Bildschirm liegt
(iOS 16.4 oder neuer). Anstupser erscheinen unabhängig davon unter „Leute".

## Aufbau

```
server/index.js    HTTP-Server, statische Dateien, Cookies, Schutz vor fremden Ursprüngen
server/api.js      alle /api-Routen
server/auto.js     Vorschlagsmodus: Gerichtauswahl und automatisches Füllen
server/swipe.js    Swipen: verteilt die Stimmen auf die kommende Woche
server/logic.js    Einkaufsliste, Kostenverteilung, Fortschritt, Serie
server/db.js       SQLite-Schema, spielt server/seed.json ein
server/photo.js    Fotos prüfen und von Metadaten befreien (JPEG, ohne Fremdbibliothek)
server/push.js     Web Push (VAPID + aes128gcm) ohne Fremdbibliothek
shared/dish.js     Gerichteformat: Prüfung, Import, LLM-Prompt (läuft in Browser und Server)
shared/estimates.js Richtwerte für „Anders gegessen“
shared/woki-state.js Wokis Verfassung: Wertung, Stufe, Form, Sprüche und Erinnerungstexte
public/            die Web-App (ES-Module, kein Framework)
public/js/estimate.js Nährwerte schätzen (Anders gegessen, Extras)
public/js/photo.js Fotos anzeigen, verkleinern, hochladen
public/js/woki.js  Woki, das Maskottchen (SVG): drei feste Stimmungen (Quelle für die App-Icons) und wokiLive mit Verfassung
public/js/invite.js Freunde zum warmen Gericht einladen
public/js/wokiui.js Woki-Karte auf „Heute“, Blatt mit den letzten Tagen, Hüpfen und Zusammensacken
tools/build-seed.mjs  erzeugt server/seed.json aus der ursprünglichen Einzelnutzer-App
tools/build-icons.mjs erzeugt public/icons/ aus woki.js (braucht rsvg-convert)
```

## Was bewusst (noch) fehlt

- Kein Offline-Modus: Die App braucht Verbindung zum Server.
- Die Vorratsrechnung der alten App (angebrochene Packungen und Haltbarkeit über mehrere Einkäufe hinweg) ist nicht
  übernommen. Jeder Einkauf rechnet seine Tage für sich und rundet auf ganze Packungen.
- Kein „Passwort vergessen" (es gibt keine E-Mail-Adressen). Zurücksetzen geht nur direkt in der Datenbank.
- Ein Konto gehört immer zu genau einem Haushalt.

## Aussehen

Woki's Teahouse: Pfirsichblüten-Papier, Seladon-Glasur, Porzellanblau und ein Zinnober-Siegel. Woki, der Wok mit
Gesicht, ist Logo und App-Icon und meldet sich in drei Stimmungen: fröhlich (Kopf, Anmeldung), angestupst
(Anstupser auf „Heute", in „Neuigkeiten" und als Push-Symbol) und müde (alles gegessen, oder abends nichts mehr
geplant). Mit eingeschalteter Verfassung ersetzt die Woki-Karte auf „Heute“ die beiden letzten. Farben stehen als Variablen oben in `public/app.css`; Textfarben haben eigene `*-ink`-Varianten mit
ausreichend Kontrast.

Schriften: Zen Old Mincho und Zen Maru Gothic, lokal ausgeliefert (nur der lateinische Zeichensatz). Das Siegel
镬 stammt aus Ma Shan Zheng und ist als Pfad in `woki.js` eingebettet. Alle drei: SIL Open Font License.
