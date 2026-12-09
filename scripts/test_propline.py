"""Einmaliger Test der PropLine-API (Quoten-Alternative zu OddsPapi, 12/2026).
Prüft: Tennis-Abdeckung (auch Challenger), Buchmacher (Winamax, Pinnacle), Märkte, Abgleich mit dem Board.
Gibt den Schlüssel nie aus. Kostet wenige Anfragen des Gratis-Tarifs (1.000/Tag)."""
import json, os, sys, unicodedata, collections, urllib.request, urllib.parse

KEY = os.environ.get("PROPLINE_KEY", "").strip()
BASE = "https://api.prop-line.com/v1"
if not KEY:
    sys.exit("PROPLINE_KEY fehlt (GitHub-Secret)")


def get(pfad, **q):
    url = f"{BASE}{pfad}?" + urllib.parse.urlencode(q)
    req = urllib.request.Request(url, headers={"X-API-Key": KEY, "Accept": "application/json", "User-Agent": "TennisValueApp/1.0 (private use)"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            rest = r.headers.get("X-Daily-Remaining")
            return json.loads(r.read().decode("utf-8")), rest
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code} bei {pfad} {q}: {e.read()[:300]!r}")
        return None, None


def norm(s):
    s = unicodedata.normalize("NFKD", str(s or "")).encode("ascii", "ignore").decode().lower()
    return " ".join(s.replace("-", " ").replace(".", " ").split())


sports, rest = get("/sports")
if sports is not None:
    tennis = [s for s in (sports if isinstance(sports, list) else sports.get("data", [])) if "tennis" in json.dumps(s).lower()]
    print("Sportarten mit Tennis:", json.dumps(tennis)[:800], "| Rest heute:", rest)

ev, rest = get("/sports/tennis/odds", markets="h2h")
if ev is None:
    sys.exit(1)
ev = ev if isinstance(ev, list) else ev.get("data", [])
print(f"\nTennis-Events mit Sieger-Quoten: {len(ev)} | Rest heute: {rest}")
if ev:
    print("Beispiel-Felder:", sorted(ev[0].keys()))
    print("Beispiel:", json.dumps({k: v for k, v in ev[0].items() if k != "bookmakers"}, ensure_ascii=False)[:500])
bm = collections.Counter(b.get("key") for e in ev for b in e.get("bookmakers", []))
print("\nBuchmacher (Anzahl Events):", bm.most_common(60))
titel = collections.Counter(str(e.get("sport_title") or e.get("league") or e.get("tournament") or "?") for e in ev)
print("\nTurniere/Ligen:", titel.most_common(60))

# Abgleich mit dem Board (OddsPapi-Stand)
try:
    board = json.load(open("../docs/data/matches.json"))["partien"]
except Exception:
    board = []
idx = {}
for e in ev:
    k = frozenset([norm(e.get("home_team")).split()[-1] if e.get("home_team") else "", norm(e.get("away_team")).split()[-1] if e.get("away_team") else ""])
    idx.setdefault(k, []).append(e)
treffer, winamax, pinnacle, diffs = 0, 0, 0, []
for m in board:
    k = frozenset([norm(m["a"]).split()[-1], norm(m["b"]).split()[-1]])
    hit = idx.get(k)
    print(f"  {'OK ' if hit else '-- '}{m['start'][:16]} {m['turnier'][:28]:28} {m['a']} – {m['b']}", end="")
    if not hit:
        print(); continue
    treffer += 1
    e = hit[0]
    books = {b["key"]: b for b in e.get("bookmakers", [])}
    def preise(key):
        b = books.get(key)
        if not b: return None
        for mk in b.get("markets", []):
            if mk.get("key") == "h2h":
                d = {norm(o["name"]).split()[-1]: o["price"] for o in mk.get("outcomes", [])}
                return d.get(norm(m["a"]).split()[-1]), d.get(norm(m["b"]).split()[-1])
    wk = next((k for k in books if "winamax" in k), None)
    w = preise(wk) if wk else None
    p = preise(next((k for k in books if "pinnacle" in k), "x"))
    winamax += bool(w); pinnacle += bool(p)
    alt = (m.get("quoten") or {}).get("winamax")
    print(f" | {wk or 'kein Winamax'} {w} | Pinnacle {p} | OddsPapi-Winamax {alt}")
    if w and alt and None not in w:
        diffs.append(max(abs(w[0] - alt[0]), abs(w[1] - alt[1])))
print(f"\nBoard-Partien: {len(board)}, bei PropLine gefunden: {treffer}, mit Winamax: {winamax}, mit Pinnacle: {pinnacle}")
if diffs:
    print(f"Abweichung Winamax PropLine vs. OddsPapi: Ø {sum(diffs)/len(diffs):.3f}, max {max(diffs):.2f} (Stände zu verschiedenen Zeiten)")

# Zusatzmärkte an einem Event prüfen (je 1 Anfrage)
if ev:
    eid = ev[0].get("id")
    for mk, extra in (("total_sets", {}), ("total_tiebreaks", {}), ("h2h", {"period": "s1"}), ("spreads", {}), ("totals", {})):
        d, rest = get(f"/sports/tennis/events/{eid}/odds", markets=mk, **extra)
        if d is None: continue
        d = d[0] if isinstance(d, list) and d else d
        bs = (d or {}).get("bookmakers", []) if isinstance(d, dict) else []
        print(f"Markt {mk} {extra or ''}: {len(bs)} Buchmacher, z. B. {[b.get('key') for b in bs[:8]]} | Rest heute: {rest}")
