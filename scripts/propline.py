"""Pinnacle-Quoten über PropLine (seit 09.12.2026).

Hintergrund: OddsPapi liefert im Gratistarif seit 25.11.2026 keine kostenlosen Quoten vor Spielbeginn mehr
(historical-odds nur für beendete Partien). Winamax kommt weiter über das OddsPapi-Kontingent (fetch_odds.py),
Pinnacle als scharfe Referenz jetzt aus PropLine: 1 Abruf liefert alle Tennis-Partien (Gratis-Tarif 1.000/Tag).

Schreibt in docs/data/matches.json je Board-Partie "pinnacle": [Quote A, Quote B] (dezimal) und "pinQuelle": "propline".
Stand und Verbrauch in docs/data/propline.json. Läuft nach fetch_odds.py, vor quoten_verlauf.py und log_tips.js.
Nur private Nutzung."""
import datetime, json, os, re, sys, urllib.error, urllib.parse, urllib.request
from common import load, save, norm

KEY = os.environ.get("PROPLINE_KEY", "").strip()
URL = "https://api.prop-line.com/v1/sports/tennis/odds"
BUCH = "pinnacle"


def dezimal(p):
    """PropLine liefert amerikanische Quoten (+327 / -394) – in Dezimalquoten umrechnen."""
    if p is None:
        return None
    p = float(p)
    if p >= 100:
        return round(1 + p / 100, 3)
    if p <= -100:
        return round(1 + 100 / -p, 3)
    return round(p, 3) if p > 1 else None          # schon dezimal


def schluessel(name):
    """Nachname + erster Buchstabe des Vornamens (robust gegen Schreibweisen wie „Fa Rodriguez Taverna“)."""
    t = norm(name).replace("-", " ").split()
    return (t[-1], t[0][:1]) if t else ("", "")


def main():
    if not KEY:
        print("PROPLINE_KEY fehlt – Pinnacle über PropLine übersprungen")
        return 0
    req = urllib.request.Request(URL + "?" + urllib.parse.urlencode({"markets": "h2h", "bookmakers": BUCH}),
                                 headers={"X-API-Key": KEY, "Accept": "application/json", "User-Agent": "TennisValueApp/1.0 (private use)"})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            rest = r.headers.get("X-Daily-Remaining")
            ev = json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        print("PropLine nicht erreichbar:", str(e)[:200])
        return 0
    ev = ev if isinstance(ev, list) else ev.get("data", [])
    # nur Herren-Einzel auf ATP-/Challenger-Ebene (Doppel haben „/“ im Namen oder „Doubles“ im Turnier)
    ev = [e for e in ev if not e.get("live") and "/" not in str(e.get("home_team")) + str(e.get("away_team"))
          and not re.search(r"doubles|women|wta|\bitf\b|utr", str(e.get("tournament") or ""), re.I)]
    idx = {}
    for e in ev:
        b = next((b for b in e.get("bookmakers", []) if b.get("key") == BUCH), None)
        mk = next((m for m in (b or {}).get("markets", []) if m.get("key") == "h2h"), None)
        if not mk:
            continue
        q = {schluessel(o.get("name")): dezimal(o.get("price")) for o in mk.get("outcomes", [])}
        ka, kb = schluessel(e.get("home_team")), schluessel(e.get("away_team"))
        if q.get(ka) and q.get(kb):
            try:
                t = datetime.datetime.fromisoformat(str(e.get("commence_time")).replace("Z", "+00:00"))
            except ValueError:
                t = None
            idx.setdefault(frozenset([ka, kb]), []).append((t, {ka: q[ka], kb: q[kb]}))
    mj = load("matches.json", {}) or {}
    n, treffer = 0, 0
    jetzt = datetime.datetime.now(datetime.timezone.utc)
    for m in mj.get("partien", []):
        try:
            st = datetime.datetime.fromisoformat(str(m.get("start")).replace("Z", "+00:00"))
        except ValueError:
            continue
        if st <= jetzt:                     # nach Spielbeginn nichts mehr ändern (letzte Quote vor Start bleibt)
            continue
        n += 1
        ka, kb = schluessel(m["a"]), schluessel(m["b"])
        kand = [x for x in idx.get(frozenset([ka, kb]), []) if x[0] is None or abs((x[0] - st).total_seconds()) < 20 * 3600]
        if not kand:
            continue
        q = kand[0][1]
        m["pinnacle"], m["pinQuelle"] = [q[ka], q[kb]], "propline"
        treffer += 1
    save("matches.json", mj)
    stand = load("propline.json", {}) or {}
    stand.update({"stand": jetzt.strftime("%Y-%m-%dT%H:%MZ"), "rest_heute": rest, "events_pinnacle": len(idx),
                  "board_offen": n, "board_mit_pinnacle": treffer})
    save("propline.json", stand, indent=1)
    print(f"PropLine: {len(idx)} Herren-Partien mit Pinnacle, Board {treffer}/{n} offene Partien zugeordnet, Rest heute {rest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
