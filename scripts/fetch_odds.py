"""Holt Spielplan + Siegwetten-Quoten (ATP & Challenger) von OddsPapi -> docs/data/matches.json

Benötigt die Umgebungsvariable ODDSPAPI_KEY.
Anfragen pro Lauf: 1 (Spielplan); Quoten kostenlos über historical-odds (Winamax + Pinnacle, 5 s je Partie).
Rückfall/alt (quoten_quelle != "historisch"): 1 je 5 Turniere und Buchmacher. Einmalig zusätzlich: sports, bookmakers, markets.
Vor jedem Lauf wird das Kontingent über /v4/account geprüft (kostenlos).
"""
import os, re, sys, json, time, math, datetime, urllib.request, urllib.parse
from common import load, save, config, norm, NameMatcher, detect_surface, ist_platzhalter, flip

BASE = os.environ.get("ODDSPAPI_BASE", "https://api.oddspapi.io/v4")
KEY = os.environ.get("ODDSPAPI_KEY", "")
_last_call = [0.0]
calls = []


def api(path, **params):
    wait = 1.15 - (time.time() - _last_call[0])  # Cooldown 1000 ms je Endpunkt
    if wait > 0:
        time.sleep(wait)
    params["apiKey"] = KEY
    url = f"{BASE}/{path}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "TennisValueApp"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        msg = e.read().decode("utf-8", "replace")[:500]
        raise SystemExit(f"OddsPapi {path}: HTTP {e.code} – {msg}")
    except (urllib.error.URLError, ConnectionError, TimeoutError, OSError) as e:
        raise SystemExit(f"OddsPapi {path}: Verbindungsfehler – {e}")
    finally:
        _last_call[0] = time.time()
    if path not in ("account", "historical-odds"):     # historical-odds zählt laut OddsPapi nicht aufs Kontingent
        calls.append(path)
    return json.loads(body)


def konto(acc, cfg):
    """Verbrauch/Limit aus /account – Feldnamen tolerant lesen."""
    flat = {}
    def walk(x, pre=""):
        if isinstance(x, dict):
            for k, v in x.items():
                walk(v, k.lower())
        elif isinstance(x, (int, float)):
            flat[pre] = x
    walk(acc)
    used = next((flat[k] for k in flat if ("count" in k or "used" in k) and "limit" not in k), None)
    limit = next((flat[k] for k in flat if "limit" in k), None) or cfg["anfragen_limit_monat"]
    if used is None:
        # nur Feldnamen mit Zahlenwerten ausgeben – keine Kontodaten (Protokoll ist öffentlich)
        print("  /account: Zahlenfelder", sorted(flat))
    return used, limit


def now_utc():
    return datetime.datetime.now(datetime.timezone.utc)


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


# ------------------------------------------------------------- Einmalige Metadaten
def ensure_meta(cfg, meta):
    if not meta.get("sportId"):
        sports = api("sports")
        tennis = [s for s in sports if str(s.get("sportName", "")).lower() == "tennis" or s.get("slug") == "tennis"]
        if not tennis:
            raise SystemExit("Sportart Tennis bei OddsPapi nicht gefunden")
        meta["sportId"] = tennis[0]["sportId"]
        print("Tennis sportId:", meta["sportId"])

    wanted = cfg["buchmacher"]
    if set(meta.get("buchmacher_wunsch", [])) != set(wanted) or not meta.get("buchmacher"):
        books = api("bookmakers")
        if isinstance(books, dict):
            books = books.get("data") or list(books.values())
        key = lambda x: re.sub(r"[^a-z0-9]", "", str(x).lower())  # Ziffern behalten (bet365 != 18bet)
        found, missing = {}, []
        for w in wanted:
            kw = key(w)
            hit = [b for b in books if key(b.get("slug", "")) == kw or key(b.get("bookmakerName", "")) == kw]
            # Länder-Varianten (z. B. 'bwin.de', 'winamax.de'): nur Slugs, die mit dem Namen BEGINNEN, .de bevorzugt
            hit = hit or sorted([b for b in books if key(b.get("slug", "")).startswith(kw)],
                                key=lambda b: (0 if b.get("slug", "").lower().endswith(("de", ".de", "-de")) else 1, len(b.get("slug", ""))))
            if hit:
                found[w] = hit[0]["slug"]
            else:
                missing.append(w)
                print(f"  '{w}' nicht gefunden. Ähnliche Slugs:", [b.get("slug") for b in books if kw[:4] in key(b.get("slug", ""))][:10])
        meta["buchmacher"] = found
        meta["buchmacher_wunsch"] = wanted
        meta["buchmacher_fehlen"] = missing
        print("Buchmacher:", found, "fehlen:", missing)

    if not meta.get("markets_geprueft"):
        markets = api("markets")
        if isinstance(markets, dict):
            markets = markets.get("data") or list(markets.values())
        sid = str(meta["sportId"])
        tennis = [m for m in markets if str(m.get("sportId")) == sid]
        print(f"Märkte gesamt: {len(markets)}, davon Tennis: {len(tennis)}")
        if markets and not tennis:
            print("  Beispiel-Markt (Felder):", json.dumps(markets[0], ensure_ascii=False)[:400])
        for m in [m for m in tennis if "total" not in str(m.get("marketType", "")).lower()][:8]:
            print("  Tennis-Markt:", m.get("marketId"), "|", m.get("marketName"), "|", m.get("marketType"), "|",
                  m.get("period"), "| hc", m.get("handicap"), "| n", m.get("marketLength") or len(m.get("outcomes") or []),
                  "|", [o.get("outcomeName") for o in (m.get("outcomes") or [])])
        def n_out(m):
            return m.get("marketLength") or len(m.get("outcomes") or [])
        def is_winner(m):
            n = f"{m.get('marketName', '')} {m.get('marketType', '')}".lower()
            bad = any(w in n for w in ("handicap", "total", "over", "under", "set ", "game", "exact", "correct", "odd", "even", "tie"))
            good = any(w in n for w in ("winner", "moneyline", "match result", "to win", "12", "head to head", "1x2", "full time result"))
            return good and not bad and n_out(m) == 2 and not m.get("playerProp") and not m.get("handicap")
        cands = [m for m in tennis if is_winner(m)]
        meta["siegermarkt_ids"] = [m["marketId"] for m in cands]
        if cands:
            mk = cands[0]
            outs = mk.get("outcomes") or []
            o1 = next((o for o in outs if str(o.get("outcomeName")).lower() in ("1", "home")), outs[0] if outs else {})
            o2 = next((o for o in outs if o is not o1), outs[-1] if outs else {})
            meta.update(marketId=mk["marketId"], marketName=mk.get("marketName"),
                        outcome1=o1.get("outcomeId"), outcome2=o2.get("outcomeId"))
            print(f"Siegermarkt: {mk['marketId']} {mk.get('marketName')} ({o1.get('outcomeName')}/{o2.get('outcomeName')})")
        else:
            print("Kein Siegermarkt in /markets erkannt – Erkennung erfolgt direkt aus den Quoten.")
        meta["markets_geprueft"] = True
    return meta


# ------------------------------------------------------------- Quoten auslesen
PAUSIERT = [False]  # wird von extract() gesetzt, wenn nur pausierte/inaktive Preise vorliegen


def price(outcome):
    """Aktiver Preis bevorzugt; sonst letzter bekannter (pausierter) Preis, markiert über PAUSIERT."""
    players = (outcome or {}).get("players") or {}
    if isinstance(players, list):
        players = dict(enumerate(players))
    fallback = None
    for p in players.values():
        if not isinstance(p, dict) or not p.get("price"):
            continue
        if p.get("active", True) is not False:
            return float(p["price"])
        fallback = fallback or float(p["price"])
    if fallback:
        PAUSIERT[0] = True
    return fallback


GEFUNDEN = {}   # welche Markt-IDs als Siegermarkt verwendet wurden (fürs Protokoll)
BEISPIEL = []


def extract(bm_odds, meta):
    """Liefert (Quote Spieler 1, Quote Spieler 2) aus dem Siegermarkt eines Buchmachers."""
    markets = bm_odds.get("markets") or {}
    if isinstance(markets, list):
        markets = {str(m.get("marketId")): m for m in markets}
    mid = str(meta.get("marketId")) if meta.get("marketId") is not None else None
    if mid and mid in markets and meta.get("outcome1") is not None:
        outs = markets[mid].get("outcomes") or {}
        qa, qb = price(outs.get(str(meta["outcome1"]))), price(outs.get(str(meta["outcome2"])))
        if qa and qb:
            GEFUNDEN[mid] = GEFUNDEN.get(mid, 0) + 1
            return qa, qb
    # Fallback: Markt mit genau 2 Ausgängen, der nach Siegwette aussieht
    bekannte = {str(x) for x in meta.get("siegermarkt_ids", [])}
    best = None
    for k, mk in markets.items():
        outs = mk.get("outcomes") or {}
        if len(outs) != 2:
            continue
        bid = str(mk.get("bookmakerMarketId", "")).lower()
        if any(w in bid for w in ("total", "handicap", "spread", "over", "under", "set", "game", "point")):
            continue
        boid = {}
        for oid, o in outs.items():
            for pl in (o.get("players") or {}).values():
                boid[oid] = str(pl.get("bookmakerOutcomeId", "")).lower()
                break
        score = (3 if k in bekannte else 0) + (2 if any(w in bid for w in ("moneyline", "winner", "match", "ml", "12")) else 0) \
            + (2 if set(boid.values()) & {"home", "away", "1", "2"} else 0)
        if score >= 2 and (best is None or score > best[0]):
            best = (score, k, outs, boid)
    if best:
        _, k, outs, boid = best
        ids = sorted(outs.keys())
        home = next((i for i, v in boid.items() if v in ("home", "1")), ids[0])
        away = next((i for i in ids if i != home), ids[-1])
        qa, qb = price(outs[home]), price(outs[away])
        if qa and qb:
            GEFUNDEN[k] = GEFUNDEN.get(k, 0) + 1
            return qa, qb
    if len(BEISPIEL) < 2 and markets:
        BEISPIEL.append({k: {"bookmakerMarketId": v.get("bookmakerMarketId"), "outcomes": len(v.get("outcomes") or {})}
                         for k, v in list(markets.items())[:15]})
    return None, None


def letzter_preis(outcome):
    """Letzter Eintrag eines Ausgangs aus historical-odds: (Preis, aktiv)."""
    ein = []
    for es in ((outcome or {}).get("players") or {}).values():
        ein.extend(es if isinstance(es, list) else [es])
    ein = [e for e in ein if isinstance(e, dict) and e.get("price")]
    if not ein:
        return None, True
    e = max(ein, key=lambda x: str(x.get("createdAt", "")))
    return float(e["price"]), e.get("active", True) is not False


HIST_FEHLER = []
ZUSATZ = {}                 # {fixtureId: {slug: {markt: quote}}}
# OddsPapi-Markt-IDs (Tennis) -> {Ausgangs-ID: Schlüssel}; P1 = Spieler A, P2 = Spieler B
ZUSATZ_MAERKTE = {
    "12239": {"12239": "glattA", "12240": "mind1B"},        # Satz-Handicap −1,5 / +1,5
    "12241": {"12241": "mind1A", "12242": "glattB"},        # Satz-Handicap +1,5 / −1,5
    "12231": {"12231": "dreiSaetze", "12232": "zweiSaetze"},  # Anzahl Sätze über/unter 2,5
    "12249": {"12249": "tb1Ja", "12250": "tb1Nein"},        # Tiebreak im 1. Satz
    "12251": {"12251": "tbJa", "12252": "tbNein"},          # Tiebreaks im Match über/unter 0,5
    "123": {"123": "satz1A", "124": "satz1B"},              # Sieger 1. Satz
}
# Best-of-5 (Grand Slams der Herren): ±1,5 und 2,5 Sätze bedeuten dort etwas anderes -> eigene Zuordnung
# (IDs aus dem OddsPapi-Marktkatalog vom 04.11.2026; 12243/12244 = Handicap +2,5 nach dem Muster 12241/12242, im Januar prüfen)
ZUSATZ_MAERKTE_BO5 = {
    "12237": {"12237": "glattA", "12238": "mind1B"},        # Satz-Handicap −2,5 / +2,5 (3:0 bzw. Gegner mind. 1 Satz)
    "12243": {"12243": "mind1A", "12244": "glattB"},        # Satz-Handicap +2,5 / −2,5
    "12233": {"12233": "ueber35", "12234": "unter35"},      # Anzahl Sätze über/unter 3,5
    "12235": {"12235": "ueber45", "12236": "unter45"},      # Anzahl Sätze über/unter 4,5
    "12249": {"12249": "tb1Ja", "12250": "tb1Nein"},
    "12251": {"12251": "tbJa", "12252": "tbNein"},
    "123": {"123": "satz1A", "124": "satz1B"},
}
GRAND_SLAM = re.compile(r"australian open|roland garros|french open|wimbledon|us open", re.I)


def quoten_historisch(fixtures, slugs, meta, cfg, diag):
    """Quoten je Partie über /historical-odds (zählt laut OddsPapi nicht aufs Monatskontingent, Cooldown 5 s).
    Holt die Buchmacher aus config.json plus Pinnacle (scharfe Referenz) in einem Abruf (max. 3 Buchmacher).
    Liefert ({fixtureId: {slug: [qa, qb]}}, {fixtureId: [pausierte slugs]}, {fixtureId: [pin_a, pin_b]})."""
    import time as _t
    scharf = cfg.get("scharf_buchmacher", "pinnacle")
    books = (slugs + ([scharf] if scharf and scharf not in slugs else []))[:3]
    max_n, max_s = cfg.get("historisch_max_partien", 160), cfg.get("historisch_max_sekunden", 900)
    reihe = sorted(fixtures, key=lambda fx: ("challenger" in norm(f"{fx.get('categoryName', '')} {fx.get('tournamentName', '')}"), fx.get("startTime", "")))
    odds, pausiert, pin, fehler, t0 = {}, {}, {}, 0, _t.time()
    mid, o1, o2 = str(meta.get("marketId")), str(meta.get("outcome1")), str(meta.get("outcome2"))
    for i, fx in enumerate(reihe):
        if i >= max_n or _t.time() - t0 > max_s:
            print(f"historical-odds: Zeit-/Mengengrenze erreicht nach {i} von {len(reihe)} Partien")
            break
        _t.sleep(max(0, 5.2 - (_t.time() - _last_call[0])))
        try:
            res = api("historical-odds", fixtureId=fx["fixtureId"], bookmakers=",".join(books))
        except SystemExit as e:
            fehler += 1
            HIST_FEHLER.append(str(e)[:160])
            print(f"  historical-odds {fx['fixtureId']}: {e}")
            if "429" in str(e):
                _t.sleep(8)
            if fehler >= 5 and not odds:
                raise
            continue
        for slug, bo in (res.get("bookmakers") or {}).items():
            # Zusatzmärkte (Satz, Tiebreak, 1. Satz) – im selben kostenlosen Abruf enthalten
            zus = {}
            bo5 = bool(GRAND_SLAM.search(f"{fx.get('tournamentName', '')}")) and not re.search(r"women|wta|qualif|mixed|doubles", f"{fx.get('categoryName', '')} {fx.get('tournamentName', '')}", re.I)
            for mk_id, felder in (ZUSATZ_MAERKTE_BO5 if bo5 else ZUSATZ_MAERKTE).items():
                outs = ((bo.get("markets") or {}).get(mk_id) or {}).get("outcomes") or {}
                for oid, key in felder.items():
                    q, aktiv = letzter_preis(outs.get(oid))
                    if q and aktiv:
                        zus[key] = q
            if zus:
                ZUSATZ.setdefault(fx["fixtureId"], {})[slug] = zus
            mk = (bo.get("markets") or {}).get(mid) or {}
            (qa, aa), (qb, ab) = letzter_preis((mk.get("outcomes") or {}).get(o1)), letzter_preis((mk.get("outcomes") or {}).get(o2))
            if not (qa and qb):
                continue
            if slug == scharf and slug not in slugs:
                pin[fx["fixtureId"]] = [qa, qb]
                continue
            d = diag.setdefault(slug, {"partien": 0, "geliefert": 0, "mit_quote": 0, "pausiert": 0, "ohne_siegermarkt": 0, "beispiele": []})
            d["mit_quote"] += 1
            odds.setdefault(fx["fixtureId"], {})[slug] = [qa, qb]
            if not (aa and ab):
                d["pausiert"] += 1
                pausiert.setdefault(fx["fixtureId"], []).append(slug)
        for slug in slugs:
            d = diag.setdefault(slug, {"partien": 0, "geliefert": 0, "mit_quote": 0, "pausiert": 0, "ohne_siegermarkt": 0, "beispiele": []})
            d["partien"] += 1
    print(f"historical-odds: {len(odds)} Partien mit Buchmacher-Quote, {len(pin)} mit {scharf}, {fehler} Fehler, "
          f"{round(_t.time() - t0)} s")
    return odds, pausiert, pin


def relevant(fx, cfg):
    t = norm(f"{fx.get('categoryName', '')} {fx.get('tournamentName', '')}")
    f = cfg["turnier_filter"]
    if any(norm(x) in t.split() or norm(x) in t for x in f["ausschliessen"]):
        return False
    if not any(norm(x) in t for x in f["einschliessen"]):
        return False
    p1, p2 = fx.get("participant1Name") or "", fx.get("participant2Name") or ""
    if "/" in p1 or "/" in p2:                       # Doppel aussortieren
        return False
    # Unbesetzte Paarungen (nächste Runde schon angelegt, Spieler noch offen) aussortieren
    return not (ist_platzhalter(p1) or ist_platzhalter(p2))


def display_name(fx):
    """'Shanghai, China Men Singles' + 'ATP' -> 'ATP Shanghai'; Challenger -> 'Olbia Challenger'"""
    import re
    cat, tn = fx.get("categoryName") or "", fx.get("tournamentName") or ""
    tn = re.sub(r"(?i)\b(men'?s?|singles?)\b", "", tn)
    quali = bool(re.search(r"(?i)qualif|quali", tn))
    tn = re.sub(r"(?i)[,-]?\s*qualif\w*|quali\w*", "", tn)
    tn = tn.split(",")[0].strip(" -")
    if "challenger" in norm(cat) or "challenger" in norm(tn):
        tn = re.sub(r"(?i)\s*(atp\s*)?challenger\s*", " ", tn).strip()
        name = f"{tn} Challenger"
    elif any(s in norm(tn) for s in ("australian open", "french open", "roland garros", "wimbledon", "us open")):
        name = tn
    else:
        name = tn if norm(cat) in norm(tn) else f"{cat} {tn}".strip()
    return name + (" Q" if quali else "")


def main():
    if not KEY:
        raise SystemExit("ODDSPAPI_KEY fehlt (GitHub: Settings → Secrets → Actions)")
    cfg = config()
    meta = load("oddspapi.json", {})
    state = load("meta.json", {})

    acc = api("account")
    used_api, limit = konto(acc, cfg)
    monat = now_utc().strftime("%Y-%m")
    eigen = meta.setdefault("verbrauch", {}).get(monat, 0)   # eigener Zähler je Kalendermonat
    used = max(used_api or 0, eigen)
    import calendar
    heute = now_utc()
    if cfg.get("quoten_quelle", "historisch") == "kontingent_takt":
        # Seit 02.12.2026 (OddsPapi-Gratistarif: historical-odds nur noch für beendete Partien): Quoten nur noch über das
        # Monatskontingent. „Takt“: bis zu diesem Zeitpunkt des Monats darf anteilig verbraucht sein, was dem vergangenen
        # Monatsanteil entspricht. Läufe, die nichts holen, sparen so für spätere – die Anfragen verteilen sich von selbst
        # auf die Tage, und kein Lauf verbraucht im Voraus das Kontingent der folgenden Tage.
        tage = calendar.monthrange(heute.year, heute.month)[1]
        anteil = ((heute.day - 1) + (heute.hour + heute.minute / 60) / 24 + cfg.get("takt_vorlauf_tage", 0.5)) / tage
        erlaubt = int((limit - cfg.get("anfragen_reserve", 0)) * min(1.0, anteil))
        budget = min(erlaubt - used, cfg.get("max_anfragen_pro_lauf", 4))
        print(f"Takt: bis jetzt erlaubt {erlaubt}, verbraucht {used} -> dieser Lauf bis zu {max(0, budget)} Anfragen")
    else:
        # Budget gleichmäßig auf die restlichen Läufe im Monat verteilen
        tage_rest = calendar.monthrange(heute.year, heute.month)[1] - heute.day + 1
        laeufe_rest = max(1, tage_rest * cfg.get("laeufe_pro_tag", 1))
        budget = (limit - cfg.get("anfragen_reserve", 0) - used) // laeufe_rest
    budget -= 0 if meta.get("markets_geprueft") else 3
    n_books = max(0, budget - 1)  # Anfragen für Quoten (1 geht an den Spielplan)
    print(f"Kontingent: {used}/{limit} verbraucht (API: {used_api}, eigener Zähler: {eigen}), "
          f"Budget dieses Laufs: 1 Spielplan + bis zu {n_books} Quoten-Anfragen")
    if cfg.get("quoten_quelle", "historisch") == "historisch" and budget >= 1:
        n_books = max(n_books, 0)
        print("Quoten über historical-odds (ohne Kontingent) – nur der Spielplan zählt")
    elif n_books == 0:
        state["quoten_hinweis"] = (f"Quoten in diesem Lauf nicht abgerufen (Kontingent {used}/{limit}, Takt) – es gelten die zuletzt geholten Quoten"
                                   if cfg.get("quoten_quelle") == "kontingent_takt" else f"Kontingent fast aufgebraucht ({used}/{limit}) – Update übersprungen")
        save("meta.json", state)
        print(state["quoten_hinweis"])
        return 0
    try:
        return run(cfg, meta, state, n_books)
    finally:
        meta["verbrauch"][monat] = eigen + len(calls)
        meta["verbrauch"] = {k: v for k, v in meta["verbrauch"].items() if k >= monat}
        save("oddspapi.json", meta)


def run(cfg, meta, state, n_books):

    meta = ensure_meta(cfg, meta)
    save("oddspapi.json", meta)

    # 1) Spielplan der nächsten Tage (max. 10 Tage laut API)
    # Zeitfenster: ab jetzt bis Ende des Folgetages (deutsche Zeit), bei tage=2 also heute + morgen
    from zoneinfo import ZoneInfo
    berlin = ZoneInfo("Europe/Berlin")
    start = now_utc()
    heute = start.astimezone(berlin).replace(hour=0, minute=0, second=0, microsecond=0)
    end = (heute + datetime.timedelta(days=min(9, cfg.get("tage", 2)))).astimezone(datetime.timezone.utc)
    fixtures = api("fixtures", sportId=meta["sportId"], **{"from": iso(start), "to": iso(end)})
    if isinstance(fixtures, dict):
        fixtures = fixtures.get("data") or fixtures.get("fixtures") or []
    roh_alle = list(fixtures)
    fixtures = [fx for fx in fixtures if relevant(fx, cfg) and iso(start)[:16] <= str(fx.get("startTime", ""))[:16] < iso(end)[:16]
                and fx.get("statusId") in (None, 0)]
    tids = sorted({fx["tournamentId"] for fx in fixtures})
    print(f"{len(fixtures)} relevante Partien in {len(tids)} Turnieren")

    # 2) Quoten. Gratis-Tarif: 1 Buchmacher und max. 5 Turniere je Anfrage.
    #    Turniere in 5er-Gruppen: ATP zuerst, dann Challenger nach Anzahl Partien.
    #    Budget: Gruppe für Gruppe, je Gruppe Buchmacher in der Reihenfolge aus config.json.
    slugs = [meta["buchmacher"][b] for b in cfg["buchmacher"] if b in meta["buchmacher"]]
    anz, ist_ch = {}, {}
    for fx in fixtures:
        t = fx["tournamentId"]
        anz[t] = anz.get(t, 0) + 1
        ist_ch[t] = "challenger" in norm(f"{fx.get('categoryName', '')} {fx.get('tournamentName', '')}")
    tids = sorted(tids, key=lambda t: (ist_ch[t], -anz[t]))
    gruppen = [tids[i:i + cfg.get("turniere_pro_anfrage", 5)] for i in range(0, len(tids), cfg.get("turniere_pro_anfrage", 5))]
    auftraege = [] if cfg.get("quoten_quelle", "historisch") == "historisch" else [(g, s) for g in gruppen for s in slugs][:n_books]
    if auftraege and len(auftraege) < len(gruppen) * len(slugs):
        print(f"Budget reicht für {len(auftraege)} von {len(gruppen) * len(slugs)} Quoten-Anfragen "
              f"({len(gruppen)} Turniergruppen × {len(slugs)} Buchmacher) – hintere Challenger/Buchmacher fehlen heute")
    odds, pausiert = {}, {}
    relevant_ids = {fx["fixtureId"] for fx in fixtures}
    diag = {}   # Abdeckung je Buchmacher (fürs Protokoll und die Website)
    for gruppe, slug in auftraege:
        try:
            res = api("odds-by-tournaments", tournamentIds=",".join(map(str, gruppe)), bookmaker=slug)
        except SystemExit as e:
            print(f"  {slug}: Abruf fehlgeschlagen – {e}")
            continue
        if isinstance(res, dict):
            res = res.get("data") or list(res.values())
        d = diag.setdefault(slug, {"partien": 0, "geliefert": 0, "mit_quote": 0, "pausiert": 0,
                                    "ohne_siegermarkt": 0, "beispiele": []})
        d["partien"] += sum(1 for fx in fixtures if fx["tournamentId"] in gruppe)
        for fx in res:
            if fx.get("fixtureId") not in relevant_ids:
                continue
            for s_, bo in (fx.get("bookmakerOdds") or {}).items():
                d["geliefert"] += 1
                PAUSIERT[0] = bool(bo.get("bookmakerIsActive") is False or bo.get("suspended"))
                qa, qb = extract(bo, meta)
                if qa and qb:
                    odds.setdefault(fx["fixtureId"], {})[s_] = [qa, qb]
                    d["mit_quote"] += 1
                    if PAUSIERT[0]:
                        d["pausiert"] += 1
                        if s_ not in pausiert.setdefault(fx["fixtureId"], []):
                            pausiert[fx["fixtureId"]].append(s_)
                else:
                    d["ohne_siegermarkt"] += 1
                    if len(d["beispiele"]) < 3:
                        mk = bo.get("markets") or {}
                        if isinstance(mk, list):
                            mk = {str(m.get("marketId")): m for m in mk}
                        d["beispiele"].append({"fixture": f"{fx.get('participant1Id')}-{fx.get('participant2Id')}",
                                               "maerkte": {k: str(v.get("bookmakerMarketId", ""))[:40] for k, v in list(mk.items())[:8]}})
    pin = {}
    if cfg.get("quoten_quelle", "historisch") == "historisch":
        try:
            odds, pausiert, pin = quoten_historisch(fixtures, slugs, meta, cfg, diag)
        except SystemExit as e:   # Notfall: klassischer Abruf über das Kontingent
            print("historical-odds nicht nutzbar – Rückfall auf odds-by-tournaments:", e)
            for gruppe, slug in [(g, s) for g in gruppen for s in slugs][:n_books]:
                try:
                    res = api("odds-by-tournaments", tournamentIds=",".join(map(str, gruppe)), bookmaker=slug)
                except SystemExit as e2:
                    print(f"  {slug}: Abruf fehlgeschlagen – {e2}"); continue
                if isinstance(res, dict):
                    res = res.get("data") or list(res.values())
                for fx in res:
                    if fx.get("fixtureId") not in relevant_ids:
                        continue
                    for s_, bo in (fx.get("bookmakerOdds") or {}).items():
                        qa, qb = extract(bo, meta)
                        if qa and qb:
                            odds.setdefault(fx["fixtureId"], {})[s_] = [qa, qb]
    for slug_, d in diag.items():
        print(f"Abdeckung {slug_}: {d['partien']} Partien angefragt, {d['geliefert']} geliefert, {d['mit_quote']} mit Siegquote "
              f"(davon {d['pausiert']} pausiert), {d['ohne_siegermarkt']} ohne Siegermarkt")
        for b_ in d["beispiele"]:
            print("   ohne Siegermarkt, vorhandene Märkte:", json.dumps(b_["maerkte"], ensure_ascii=False))

    # 3) Zusammenbauen
    players = load("players.json")
    matcher = NameMatcher(players.keys(), load("name_map.json", {}))
    turniere = load("turniere.json", {}).get("turniere", {})
    history = load("turnier_belag.json", None) or load("history.json", [])
    kalender = load("kalender.json", [])
    slug2name = {v: k for k, v in meta["buchmacher"].items()}
    out, unbekannt = [], set()
    for fx in sorted(fixtures, key=lambda x: x.get("startTime", "")):
        o = odds.get(fx["fixtureId"], {})  # auch Partien ohne Quoten: Modell rechnet trotzdem
        ra, rb = fx.get("participant1Name"), fx.get("participant2Name")
        a, b = matcher.match(ra), matcher.match(rb)
        for raw, hit in ((ra, a), (rb, b)):
            if not hit:
                unbekannt.add(raw)
        tn = display_name(fx)
        belag, quelle = detect_surface(tn, turniere, history, kalender, fx.get("startTime"))
        out.append({
            "id": fx["fixtureId"], "start": fx.get("startTime"), "turnier": tn,
            "kategorie": fx.get("categoryName"), "belag": belag, "belagQuelle": quelle,
            "a": a or " ".join(flip(ra).split()), "b": b or " ".join(flip(rb).split()), "aRoh": ra, "bRoh": rb,   # Unbekannte: "Purcell, Max" -> "Max Purcell"
            "aInDb": bool(a), "bInDb": bool(b), "hatQuoten": bool(o),
            "quoten": {slug2name.get(s, s): q for s, q in o.items()},
            "pausiert": [slug2name.get(s, s) for s in pausiert.get(fx["fixtureId"], [])],
            "pinnacle": pin.get(fx["fixtureId"]),
            "maerkte": {slug2name.get(k, k): v for k, v in ZUSATZ.get(fx["fixtureId"], {}).items()} or None,
            "tid": fx.get("tournamentId"), "p1Id": fx.get("participant1Id"), "p2Id": fx.get("participant2Id"),
        })

    save("matches.json", {"stand": iso(now_utc()), "partien": out})

    # Gesehene Partien sammeln (Basis für das Nachtragen der Ergebnisse: wer in der nächsten
    # Runde wieder auftaucht, hat gewonnen). Behalten: 21 Tage.
    seen = load("fixtures_seen.json", {})
    for m in out:
        seen[m["id"]] = {k: m.get(k) for k in ("start", "turnier", "tid", "p1Id", "p2Id", "a", "b")}
    for fx in roh_alle:
        if fx.get("fixtureId") in seen and fx.get("statusId") is not None:
            seen[fx["fixtureId"]]["status"] = fx.get("statusId")
    grenze = iso(now_utc() - datetime.timedelta(days=21))
    seen = {k: v for k, v in seen.items() if str(v.get("start", "")) >= grenze}
    save("fixtures_seen.json", seen, indent=0)
    acc = api("account")
    v, l = konto(acc, cfg)
    monat = now_utc().strftime("%Y-%m")
    v = max(v or 0, meta.get("verbrauch", {}).get(monat, 0) + len(calls))
    state.update(quoten_update=iso(now_utc()), quoten_hinweis=None,
                 kontingent={"verbraucht": v, "limit": l},
                 unbekannte_namen=sorted(unbekannt), buchmacher_fehlen=meta.get("buchmacher_fehlen", []),
                 historisch={"partien": len(fixtures), "mit_quote": len(odds), "mit_pinnacle": len(pin), "fehler": len(HIST_FEHLER),
                             "fehler_beispiele": sorted(set(HIST_FEHLER))[:3]},
                 abdeckung={slug2name.get(k, k): {x: v[x] for x in ("partien", "mit_quote", "pausiert", "ohne_siegermarkt")}
                            for k, v in diag.items()})
    save("meta.json", state)
    print("Verwendete Siegermärkte (Markt-ID: Anzahl):", GEFUNDEN or "keine")
    if not GEFUNDEN and BEISPIEL:
        print("Beispiel-Märkte eines Buchmachers:", json.dumps(BEISPIEL, ensure_ascii=False)[:1500])
    print(f"{len(out)} Partien gespeichert ({sum(1 for x in out if x['hatQuoten'])} mit Quoten), {len(unbekannt)} unbekannte Namen, Anfragen: {calls}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
