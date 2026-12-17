// Rechnet alle Partien aus matches.json mit dem Modell durch und protokolliert Value-Signale
// in docs/data/tips_log.json (erste + letzte gesehene Quote je Buchmacher -> Basis für CLV).
const fs = require("fs"), path = require("path");
const M = require("../docs/model.js");
const dir = path.join(__dirname, "..", "docs", "data");
const rd = (f, d) => (fs.existsSync(path.join(dir, f)) ? JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) : d);

const P = rd("params.json");
const D = { params: P.params, csi: P.csi, tempo: (rd("tempo.json", {}) || {}).turniere || [], turnierStats: (rd("turnier_stats.json", {}) || {}).turniere || {}, hbTA: (rd("h2h_ta.json", {}) || {}).hb || {}, handTA: (rd("h2h_ta.json", {}) || {}).haende || {}, haende: (rd("haende.json", {}) || {}).spieler || {}, players: rd("players.json"), h2h: rd("h2h.json"), playerStats: rd("player_stats.json"), blacklist: rd("blacklist.json", []), statsAvg: rd("stats_avg.json", null), h2hWeb: (rd("h2h_web.json", {}) || {}).paare || {}, h2hApi: (rd("h2h_api.json", {}) || {}).paare || {},
  playerStatsWeb: (rd("player_stats_web.json", {}) || {}).spieler || {}, serveLive: (rd("serve_live.json", {}) || {}).spieler || {} };
D.tempoTA = (rd("h2h_ta.json", {}) || {}).tempo || {};
D.holdStats = rd("hold_stats.json", null);
D.taStats = (rd("ta_stats.json", {}) || {}).spieler || {};   // Aufschlagwerte von Tennis Abstract (Test-Variante R)
// 1U auf Sieg je Spieler aus dem Ergebnis-Archiv: Partien, Siege, Summe der fairen Markt-Siegchancen -> spieler_markt.json
{
  const arc = {}, out = {};
  for (const f of fs.existsSync(path.join(dir, "archiv")) ? fs.readdirSync(path.join(dir, "archiv")) : [])
    if (/^\d{4}-\d{2}\.json$/.test(f)) Object.assign(arc, rd("archiv/" + f, {}));
  for (const x of Object.values(arc)) {
    if (!(x.qa > 1 && x.qb > 1) || !["A", "B"].includes(x.sieger)) continue;
    const pa = (1 / x.qa) / (1 / x.qa + 1 / x.qb);
    for (const [nm, p_, w] of [[x.a, pa, x.sieger === "A"], [x.b, 1 - pa, x.sieger === "B"]]) {
      const o = out[nm] || (out[nm] = { n: 0, w: 0, ps: 0, u: 0 });
      o.n++; o.w += w ? 1 : 0; o.ps += p_; o.u += w ? (x.sieger === "A" ? x.qa : x.qb) - 1 : -1;
    }
  }
  for (const o of Object.values(out)) { o.ps = +o.ps.toFixed(3); o.u = +o.u.toFixed(2); }
  fs.writeFileSync(path.join(dir, "spieler_markt.json"), JSON.stringify({ stand: new Date().toISOString().slice(0, 10), spieler: out }));
  D.arcStats = out;
}
const PROG0 = rd("prognosen.json", {});   // erste Pinnacle-Quote je Partie (Variante Q: Quotenbewegung)
const mj = rd("matches.json", { partien: [] });
if (mj.demo) { console.log("Demo-Daten – nichts protokolliert"); process.exit(0); }
const matches = mj.partien;
// Von Hand nachgetragene Quoten (Website „✎ Quoten nachtragen“, manuelle_quoten.json mit manuell: true): füllen Partien,
// für die der automatische Abruf keine Quote dieses Buchmachers hat – nur vor Spielbeginn eingetragen. Kommt später eine
// automatische Quote, gilt diese. Tipps daraus tragen quoteManuell: true.
{
  const manQ = rd("manuelle_quoten.json", {});
  let n = 0;
  for (const m of matches) {
    const q = manQ[m.id];
    if (!q || !q.manuell || !(q.qa > 1 && q.qb > 1) || !q.bm) continue;
    if (m.start && String(q.zeit || "") >= String(m.start)) continue;
    m.quoten = m.quoten || {};
    if (m.quoten[q.bm]) continue;
    m.quoten[q.bm] = [q.qa, q.qb]; m.quoteManuell = { bm: q.bm, zeit: q.zeit }; n++;
  }
  if (n) console.log(`Von Hand nachgetragene Quoten: ${n} Partien`);
}
const log = rd("tips_log.json", {});
// Warnhinweise je Seite: aus dem Spielplan (Aufgabe, Pause, Belagwechsel) + schwacher Favorit (Spieler-Check)
function warnTypen(m, r, seite, qa, qb) {
  const t = (m.warnungen || []).filter((w) => w.seite === seite).map((w) => w.typ);
  const f = r.favCheck, minN = P.params.AUSSENSEITER_MIN_N || 7, max = P.params.FAV_WARN_MAX || 0.6;
  const favSeite = qa < qb ? "A" : qb < qa ? "B" : null;
  if (f && f.pct != null && f.n >= minN && f.pct < max && favSeite === seite) t.push("favschwach");
  // langes Match am Vortag (ab 150 Min. bzw. 33 Games, letztes Spiel höchstens 1 Tag vor dieser Partie)
  const fo = m.form && m.form[seite === "A" ? "a" : "b"];
  if (fo && fo.letztes && m.start && (new Date(m.start) - new Date(fo.letztes)) / 864e5 <= 1.5
      && ((fo.letztesMin && fo.letztesMin >= 150) || (!fo.letztesMin && fo.letztesGames >= 33))) t.push("langesmatch");
  return t;
}
const now = new Date().toISOString().slice(0, 16) + "Z";
const r3 = (x) => (typeof x === "number" && isFinite(x) ? Math.round(x * 1000) / 1000 : null);
let neu = 0;

for (const m of matches) {
  // Nur vor Spielbeginn tippen – ein Tipp nach Anpfiff wäre für die Bilanz wertlos
  if (!m.start || new Date(m.start) <= new Date()) continue;
  // Geschätzte Spieler (Elo aus Marktquoten) erst nach MIN_ERG Ergebnissen in die Bilanz – vorher spiegelt ihr Elo nur den Markt
  const MIN_ERG = 5, unsicher = (n) => D.players[n] && D.players[n].geschaetzt && (D.players[n].n_erg || 0) < MIN_ERG;
  if (unsicher(m.a) || unsicher(m.b)) continue;
  for (const [bm, [qa, qb]] of Object.entries(m.quoten || {})) {
    if ((m.pausiert || []).includes(bm)) continue;   // pausierte Quote: aktuell nicht spielbar
    const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
    if (!r.ok || !r.wette) continue;
    const key = `${m.id}|${bm}`;
    const q = r.wette === "A" ? qa : qb;
    // Erste Sichtung wird eingefroren (Tippquote, Edge, Kelly) – spätere Läufe ändern nur "letzte*"
    const e = log[key] || { id: m.id, start: m.start, turnier: m.turnier, belag: m.belag, a: m.a, b: m.b,
      tid: m.tid, p1Id: m.p1Id, p2Id: m.p2Id, kategorie: m.kategorie,
      buchmacher: bm, wette: r.wette, erstQuote: q, erstP: r.pFinal, edge: r.wette === "A" ? r.edgeA : r.edgeB,
      kelly: r.kelly, erstGesehen: now, ...(m.quoteManuell && m.quoteManuell.bm === bm ? { quoteManuell: true } : {}),
      warn: warnTypen(m, r, r.wette, qa, qb) };   // Warnhinweise beim Tipp (für die Auswertung)
    if (!log[key]) neu++;
    e.start = m.start;  // Ansetzung kann sich verschieben
    Object.assign(e, { letzteQuote: q, letzteP: r.pFinal, zuletztGesehen: now });
    log[key] = e;
  }
}
// Korrekturen vor Spielbeginn: Spielerwerte von Hand korrigiert (manuelle_werte.json) oder Quote angepasst
// (manuelle_quoten.json, von der Website gespeichert). Offene Tipps dieser Partien werden mit den korrigierten Daten
// neu gerechnet: kein Value mehr -> "storniert" (zählt nicht in der Bilanz), sonst bleibt der Tipp (bei angepasster
// Quote mit dieser Quote). Wird die Korrektur zurückgenommen, gilt der Tipp wieder wie protokolliert.
{
  const manQ = rd("manuelle_quoten.json", {}), manW = rd("manuelle_werte.json", {}), qv = rd("quoten_verlauf.json", {});
  const z16 = (x) => String(x || "").slice(0, 16);
  const byId = Object.fromEntries(matches.map((m) => [m.id, m]));
  let storno = 0;
  for (const t of Object.values(log)) {
    if (t.ergebnis || !t.start || new Date(t.start) <= new Date()) continue;
    const m = byId[t.id]; if (!m) continue;
    const q = manQ[t.id], qOk = q && q.bm === t.buchmacher && z16(q.zeit) > z16(t.erstGesehen) && z16(q.zeit) < z16(t.start);
    const wOk = [m.a, m.b].some((n) => manW[n] && z16(manW[n]._zeit) > z16(t.erstGesehen) && z16(manW[n]._zeit) < z16(t.start));
    if (!qOk && !wOk) {
      if (t.storniert) { delete t.storniert; delete t.stornoInfo; }
      if (t.erstQuoteOrig) { t.erstQuote = t.erstQuoteOrig; delete t.erstQuoteOrig; }
      continue;
    }
    // Nur Spielerwerte korrigiert: mit den Quoten zum Tipp-Zeitpunkt rechnen (sonst würde eine Marktbewegung storniert)
    let qa, qb;
    if (qOk) [qa, qb] = [q.qa, q.qb];
    else {
      const reihe = ((qv[t.id] || {}).bm || {})[t.buchmacher] || [];
      const vor = reihe.filter((x) => z16(x[0]) <= z16(t.erstGesehen)), e0 = vor[vor.length - 1] || reihe[0];
      [qa, qb] = e0 ? [e0[1], e0[2]] : ((m.quoten || {})[t.buchmacher] || []);
      if (t.wette === "A") qa = t.erstQuote; else qb = t.erstQuote;
    }
    if (!(qa > 1 && qb > 1)) continue;
    const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
    if (!r.ok) continue;
    const pS = t.wette === "A" ? r.pFinal : 1 - r.pFinal, qS = t.wette === "A" ? qa : qb;
    if (r.wette !== t.wette) {
      if (!t.storniert) storno++;
      t.storniert = wOk ? "werte" : "quote";
      t.stornoInfo = `Modell ${Math.round(pS * 1000) / 10} % (fair ${(1 / pS).toFixed(2)}) bei Quote ${qS.toFixed(2)} – kein Value`;
    } else {
      delete t.storniert; delete t.stornoInfo;
      if (qOk && Math.abs(qS - t.erstQuote) > 1e-9) { t.erstQuoteOrig = t.erstQuoteOrig || t.erstQuote; t.erstQuote = qS; }
    }
  }
  if (storno) console.log(`Tipps storniert (Daten korrigiert, kein Value mehr): ${storno}`);
}
// Verschobene Partien (z. B. Regen): neue Startzeit in offene Tipps und Signale übernehmen
{
  const startVon = Object.fromEntries(matches.map((m) => [m.id, m.start]));
  for (const t of Object.values(log)) if (!t.ergebnis && startVon[t.id] && startVon[t.id] !== t.start) t.start = startVon[t.id];
}
fs.writeFileSync(path.join(dir, "tips_log.json"), JSON.stringify(log, null, 0));

// Test-Varianten B und C (Hintergrund, Auswertung zum Jahresende): eigene Tipps mit derselben Value-Regel.
// Erste Sichtung wird eingefroren, letzte Quote vor Spielbeginn dient als Schlussquote (CLV).
const vlog = rd("varianten_tips.json", {});
let neuV = 0;
for (const m of matches) {
  if (!m.start || new Date(m.start) <= new Date()) continue;
  const MIN_ERG = 5, unsicher = (n) => D.players[n] && D.players[n].geschaetzt && (D.players[n].n_erg || 0) < MIN_ERG;
  if (unsicher(m.a) || unsicher(m.b)) continue;
  for (const [bm, [qa, qb]] of Object.entries(m.quoten || {})) {
    if ((m.pausiert || []).includes(bm)) continue;
    const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
    if (!r.ok || !r.varianten) continue;
    for (const [v, x] of Object.entries(r.varianten)) {
      const key = `${v}|${m.id}|${bm}`;
      if (vlog[key]) {                       // schon getippt: nur letzte Quote nachführen
        const e = vlog[key]; e.letzteQuote = e.wette === "A" ? qa : qb; e.zuletztGesehen = now; e.start = m.start; continue;
      }
      if (!x.wette) continue;
      const q = x.wette === "A" ? qa : qb;
      vlog[key] = { variante: v, id: m.id, start: m.start, turnier: m.turnier, kategorie: m.kategorie, belag: m.belag,
        a: m.a, b: m.b, buchmacher: bm, wette: x.wette, erstQuote: q, letzteQuote: q, erstP: r3(x.p), edge: r3(x.edge),
        kelly: x.kelly, erstGesehen: now, zuletztGesehen: now,
        warn: warnTypen(m, r, x.wette, qa, qb) };
      neuV++;
    }
  }
}
fs.writeFileSync(path.join(dir, "varianten_tips.json"), JSON.stringify(vlog));

// Weitere Signale (Test, Auswertung zum Jahresende) -> signale_log.json, flach 1 U je Signal (Tagesziel: Einsatz für 1 U Gewinn):
//  sturz     – Quote eines Spielers seit erster Sichtung um mind. 10 % (und 0,10) gefallen: Tipp auf diesen Spieler
//  comeback  – Spieler gewinnt auffällig oft nach verlorenem 1. Satz (Archiv, mind. 2 von 3, >= 50 %): Tipp auf Sieg
// Außerdem in tips_log.json: valueWeg (Value-Tipp ist vor Spielbeginn mit der aktuellen Quote kein Value mehr)
{
  const slog = rd("signale_log.json", {}), qv = rd("quoten_verlauf.json", {}), manMarkt = rd("manuelle_markt.json", {});
  // Archiv der letzten 12 Monate für die Comeback-Auswertung
  const adir = path.join(dir, "archiv"), arch = [];
  if (fs.existsSync(adir)) for (const f of fs.readdirSync(adir).filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort().slice(-12))
    arch.push(...Object.values(JSON.parse(fs.readFileSync(path.join(adir, f), "utf8"))));
  const cbCache = {};
  const comeback = (name) => {
    if (cbCache[name]) return cbCache[name];
    let rueck = 0, cb = 0;
    for (const x of arch) {
      const seite = x.a === name ? "A" : x.b === name ? "B" : null;
      if (!seite || !(x.sieger === "A" || x.sieger === "B") || x.aufgabe) continue;
      const st = (x.satz || []).filter((t) => Array.isArray(t) && t[0] !== t[1]);
      if (st.length < 2) continue;
      if (seite === "A" ? st[0][0] < st[0][1] : st[0][0] > st[0][1]) { rueck++; if (x.sieger === seite) cb++; }
    }
    return (cbCache[name] = { rueck, cb });
  };
  let neuS = 0;
  const neuSignal = (key, obj) => { if (slog[key]) return; slog[key] = Object.assign({ erstGesehen: now, zuletztGesehen: now }, obj); neuS++; };
  for (const m of matches) {
    if (!m.start || new Date(m.start) <= new Date()) continue;
    for (const [bm, [qa, qb]] of Object.entries(m.quoten || {})) {
      if ((m.pausiert || []).includes(bm)) continue;
      const basis = { id: m.id, start: m.start, turnier: m.turnier, kategorie: m.kategorie, belag: m.belag, a: m.a, b: m.b, buchmacher: bm };
      // laufende Signale: letzte Quote mitschreiben (CLV)
      // Satz-/Tiebreak-Märkte (Test seit 02.11.2026): letzte Quote nachführen
      for (const [k, e] of Object.entries(slog)) if (e.typ === "markt" && e.id === m.id && e.buchmacher === bm && !e.ergebnis) {
        const q = ((m.maerkte || {})[bm] || {})[e.markt]; if (q) { e.letzteQuote = q; e.zuletztGesehen = now; e.start = m.start; } }
      for (const typ of ["sturz", "comeback", "tagesziel", "pinnacle", "aussenOhne"]) {
        const e = slog[`${typ}|${m.id}|${bm}`];
        if (e) { e.letzteQuote = e.wette === "A" ? qa : qb; e.zuletztGesehen = now; e.start = m.start;
          if (m.pinnacle) e.pinLetzt = e.wette === "A" ? m.pinnacle[0] : m.pinnacle[1]; }
      }
      // Pinnacle-Value (seit 29.10.2026): Buchmacher-Quote liegt mind. PIN_MIN_EDGE über der fairen Pinnacle-Quote (ohne Marge)
      if (m.pinnacle && m.pinnacle[0] > 1 && m.pinnacle[1] > 1) {
        const [pa, pb] = m.pinnacle, pA = (1 / pa) / (1 / pa + 1 / pb);
        const minE = P.params.PIN_MIN_EDGE ?? 0.02, maxQ = P.params.PIN_MAX_QUOTE ?? 5;
        for (const seite of ["A", "B"]) {
          const q = seite === "A" ? qa : qb, pp = seite === "A" ? pA : 1 - pA, edge = q * pp - 1;
          if (q > 1 && q <= maxQ && edge >= minE)
            neuSignal(`pinnacle|${m.id}|${bm}`, Object.assign({ typ: "pinnacle", wette: seite, erstQuote: q, letzteQuote: q,
              pinQuote: seite === "A" ? pa : pb, pinFair: r3(1 / pp), pPin: r3(pp), edge: r3(edge), pinLetzt: seite === "A" ? pa : pb }, basis));
        }
      }
      const reihe = ((qv[m.id] || {}).bm || {})[bm] || [];
      if (reihe.length >= 2) for (const [seite, i] of [["A", 1], ["B", 2]]) {
        const erst = reihe[0][i], jetzt = seite === "A" ? qa : qb;
        if (erst > 1 && jetzt > 1 && 1 - jetzt / erst >= 0.10 && erst - jetzt >= 0.10)
          neuSignal(`sturz|${m.id}|${bm}`, Object.assign({ typ: "sturz", wette: seite, erstQuote: jetzt, letzteQuote: jetzt, anfangsQuote: erst,
            fall: r3(1 - jetzt / erst) }, basis));
      }
      for (const seite of ["A", "B"]) {
        const z = comeback(seite === "A" ? m.a : m.b);
        if (z.rueck >= 3 && z.cb >= 2 && z.cb / z.rueck >= 0.5) {
          const q = seite === "A" ? qa : qb;
          neuSignal(`comeback|${m.id}|${bm}`, Object.assign({ typ: "comeback", wette: seite, erstQuote: q, letzteQuote: q, rueck: z.rueck, cb: z.cb }, basis));
        }
      }
      // Tagesziel (Reiter „Tagesziel“, Standard-Einstellung): Siegchance (Mittel Modell/Markt) >= 70 % und
      // Einsatz für 1 U Gewinn <= 3 U. Getrackt mit dem Einsatz für 1 U Gewinn (= 1 / (Quote − 1)).
      {
        const rr = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
        // Außenseiter-Signal OHNE Modell-Bedingung (Test seit 31.10.2026): nur die Spieler-Bilanzen
        // (Favorit als Favorit < 65 %, Außenseiter als Außenseiter > 40 %, je mind. 7 Spiele) – egal, wie das Modell den Außenseiter sieht
        if (rr.ok && rr.favCheck && rr.ausCheck && qa !== qb) {
          const fc = rr.favCheck, ac = rr.ausCheck, minN = P.params.AUSSENSEITER_MIN_N || 7;
          if (fc.n >= minN && fc.pct != null && fc.pct < (P.params.AUSSENSEITER_FAV_MAX || 0.65) &&
              ac.n >= minN && ac.pct != null && ac.pct > (P.params.AUSSENSEITER_AUS_MIN || 0.4)) {
            const seite = qa > qb ? "A" : "B", q = seite === "A" ? qa : qb;
            const pm = rr.pMarkt != null ? (seite === "A" ? rr.pMarkt : 1 - rr.pMarkt) : null, pmod = seite === "A" ? rr.pFinal : 1 - rr.pFinal;
            neuSignal(`aussenOhne|${m.id}|${bm}`, Object.assign({ typ: "aussenOhne", wette: seite, erstQuote: q, letzteQuote: q,
              favPct: r3(fc.pct), favN: fc.n, ausPct: r3(ac.pct), ausN: ac.n, pModell: r3(pmod), pMarkt: pm != null ? r3(pm) : null,
              modellDafuer: pm != null && pmod > pm }, basis));
          }
        }
        // Satz-/Tiebreak-Märkte: Buchmacher-Quote mind. MARKT_MIN_EDGE über der fairen Modell-Quote (nicht bei geschätzter Elo)
        // Feed-Quoten + von Hand im Partie-Detail eingetragene Quoten (manuelle_markt.json, nur vor Spielbeginn)
        const hand = {}; for (const [k, x] of Object.entries(manMarkt[m.id] || {})) if (x && x.q > 1 && (x.bm || "winamax") === bm && String(x.zeit) < String(m.start)) hand[k] = x;
        const mq = Object.assign({}, Object.fromEntries(Object.entries(hand).map(([k, x]) => [k, x.q])), (m.maerkte || {})[bm] || {});
        const istCh = /challenger/i.test(String(m.turnier || "") + " " + String(m.kategorie || ""));   // Challenger: keine Satz-/TB-Signale
        if (!istCh && rr.ok && rr.maerkte && Object.keys(mq).length && !(rr.eloGeschaetztA || rr.eloGeschaetztB)) {
          const mk = rr.maerkte, bo5 = rr.modus === 5;
          const pM = { tb1Ja: mk.tb1, tb1Nein: 1 - mk.tb1, tbJa: mk.tbMatch, tbNein: 1 - mk.tbMatch, satz1A: mk.satz1A, satz1B: 1 - mk.satz1A };
          if (bo5) Object.assign(pM, { glattA: mk.glattA, glattB: mk.glattB, mind1A: 1 - mk.glattB, mind1B: 1 - mk.glattA, dreiEinsA: mk.dreiEinsA, dreiEinsB: mk.dreiEinsB,
            dreiZweiA: mk.dreiZweiA, dreiZweiB: mk.dreiZweiB, ueber35: mk.ueber35, unter35: 1 - mk.ueber35, ueber45: mk.ueber45, unter45: 1 - mk.ueber45 });
          if (!bo5) Object.assign(pM, { glattA: mk.glattA, glattB: mk.glattB, mind1A: 1 - mk.glattB, mind1B: 1 - mk.glattA, dreiSaetze: mk.volleDistanz, zweiSaetze: 1 - mk.volleDistanz,
            zweiEinsA: rr.saetze && rr.saetze.scores ? rr.saetze.scores["2-1"] : null, zweiEinsB: rr.saetze && rr.saetze.scores ? rr.saetze.scores["1-2"] : null });
          for (const [k, p] of Object.entries(pM)) {
            const q = mq[k]; if (!(q > 1) || !(p > 0) || q > (P.params.MARKT_MAX_QUOTE || 6)) continue;
            const minK = /^tb/.test(k) ? (P.params.TB_MIN_EDGE ?? 0) : (P.params.MARKT_MIN_EDGE ?? 0.05);   // Tiebreak: jede positive Edge
            const edge = q * p - 1; if (edge < minK || edge <= 0) continue;
            const h = hand[k] && !((m.maerkte || {})[bm] || {})[k] ? hand[k] : null;
            neuSignal(`markt|${m.id}|${bm}|${k}`, Object.assign({ typ: "markt", markt: k, wette: /A$/.test(k) ? "A" : /B$/.test(k) ? "B" : null,
              erstQuote: q, letzteQuote: q, pModell: r3(p), edge: r3(edge) }, h ? { manuell: true, erstGesehen: h.zeit } : {}, basis));
          }
        }
        if (rr.ok && rr.pMarkt != null && rr.pFinal != null) for (const seite of ["A", "B"]) {
          const q = seite === "A" ? qa : qb, pz = seite === "A" ? (rr.pFinal + rr.pMarkt) / 2 : 1 - (rr.pFinal + rr.pMarkt) / 2;
          if (q > 1 && pz >= 0.7 && 1 / (q - 1) <= 3)
            neuSignal(`tagesziel|${m.id}|${bm}`, Object.assign({ typ: "tagesziel", wette: seite, erstQuote: q, letzteQuote: q, pz: r3(pz),
              einsatzU: r3(1 / (q - 1)) }, basis));
        }
      }
      // Value-Tipp weg? (Tipp protokolliert, mit der aktuellen Quote kein Value mehr)
      const t = log[`${m.id}|${bm}`];
      if (t && !t.ergebnis) {
        const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
        // "Value weg" nur durch Marktbewegung: Quote auf den getippten Spieler gefallen und jetzt kein Value mehr
        const qT = t.wette === "A" ? qa : qb, gefallen = qT < t.erstQuote - 1e-9;
        if (r.ok && r.wette !== t.wette && gefallen && !t.valueWeg) { t.valueWeg = now; t.valueWegQuote = qT; }
        else if (t.valueWeg && (!gefallen || (r.ok && r.wette === t.wette))) { delete t.valueWeg; delete t.valueWegQuote; }
      }
    }
  }
  fs.writeFileSync(path.join(dir, "signale_log.json"), JSON.stringify(slog));
  fs.writeFileSync(path.join(dir, "tips_log.json"), JSON.stringify(log, null, 0));
  console.log(`Weitere Signale (Quotensturz/Comeback): ${neuS} neu, insgesamt ${Object.keys(slog).length}`);
}

// Außenseiter-Signale: separat tracken (Tipp auf den Markt-Außenseiter, flacher Einsatz)
const alog = rd("aussenseiter_tips.json", {});
let neuA = 0;
for (const m of matches) {
  if (!m.start || new Date(m.start) <= new Date()) continue;
  for (const [bm, [qa, qb]] of Object.entries(m.quoten || {})) {
    if ((m.pausiert || []).includes(bm)) continue;
    const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
    const key = `${m.id}|${bm}`;
    if (alog[key]) { const e = alog[key]; e.letzteQuote = e.wette === "A" ? qa : qb; e.zuletztGesehen = now; e.start = m.start; continue; }
    const x = r.ok && r.aussenseiter;
    if (!x) continue;
    alog[key] = { id: m.id, start: m.start, turnier: m.turnier, kategorie: m.kategorie, belag: m.belag, a: m.a, b: m.b,
      buchmacher: bm, wette: x.seite, erstQuote: x.quote, letzteQuote: x.quote, pModell: r3(x.pModell), pMarkt: r3(x.pMarkt),
      favPct: r3(x.favPct), favN: x.favN, ausPct: r3(x.ausPct), ausN: x.ausN, valueTipp: r.wette === x.seite,
      erstGesehen: now, zuletztGesehen: now };
    neuA++;
  }
}
fs.writeFileSync(path.join(dir, "aussenseiter_tips.json"), JSON.stringify(alog));

// Bilanz-Signale (Test): Siegquote im Quotenbereich spricht für den Spieler, ohne Modell-Value. Separat getrackt.
const blog = rd("bilanz_tips.json", {});
let neuB = 0;
for (const m of matches) {
  if (!m.start || new Date(m.start) <= new Date()) continue;
  for (const [bm, [qa, qb]] of Object.entries(m.quoten || {})) {
    if ((m.pausiert || []).includes(bm)) continue;
    const key = `${m.id}|${bm}`;
    if (blog[key]) { const e = blog[key]; e.letzteQuote = e.wette === "A" ? qa : qb; e.zuletztGesehen = now; e.start = m.start; continue; }
    const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
    const x = r.ok && r.bilanzSignal;
    if (!x) continue;
    blog[key] = { id: m.id, start: m.start, turnier: m.turnier, kategorie: m.kategorie, belag: m.belag, a: m.a, b: m.b,
      buchmacher: bm, wette: x.seite, erstQuote: x.quote, letzteQuote: x.quote, band: x.band, siege: x.siege, n: x.n,
      pBand: r3(x.pBand), pEst: r3(x.pEst), pMarkt: r3(x.pMarkt), edge: r3(x.edge), kellyEur: x.kellyEur,
      erstGesehen: now, zuletztGesehen: now };
    neuB++;
  }
}
fs.writeFileSync(path.join(dir, "bilanz_tips.json"), JSON.stringify(blog));
console.log(`Bilanz-Signale (Test): ${neuB} neu, insgesamt ${Object.keys(blog).length}`);
console.log(`Außenseiter-Signale: ${neuA} neu, insgesamt ${Object.keys(alog).length}`);
console.log(`Varianten-Protokoll: ${neuV} neue Tipps (B–F), insgesamt ${Object.keys(vlog).length}`);

// Prognose-Protokoll: für JEDE Partie (nicht nur Tipps) die Einzelteile des Modells vor Spielbeginn einfrieren.
// Grundlage, um später Gewichte (Elo vs. Statistik je Belag, H2H, Kalibrierung, Markt-Anteil) aus echten
// Ergebnissen zu schätzen – ohne Rückschau-Verzerrung. Ergebnisse kommen aus ergebnisse.json.
// Merkmale je Partie für die Jahresend-Suche nach Mustern (was wir noch nicht gezielt tracken):
// Halle/draußen, Runde, Quali, Uhrzeit, Länder (Heimspiel), Form/Belastung, Warnhinweise, Signale. Wird bis Spielbeginn aktualisiert.
const r0 = (m) => { const q = Object.values(m.quoten || {})[0] || []; return M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa: q[0], qb: q[1], pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D); };
function merkmale(m, r, qs) {
  const fo = (f) => f ? { sp: f.spiele7 || 0, s: f.siege7 || 0, saetze: f.saetze7 || 0, games: f.games7 || 0, min: f.min7 || null,
    letztes: f.letztes || null, lMin: f.letztesMin || null, lGames: f.letztesGames || null, quali: !!f.quali } : null;
  const qa = qs && qs.length ? qs[0][0] : null, qb = qs && qs.length ? qs[0][1] : null;
  const std = m.start ? parseInt(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: "Europe/Berlin" }).format(new Date(m.start)), 10) : null;
  return {
    handA: (D.haende[m.a] || {}).h || null, handB: (D.haende[m.b] || {}).h || null,
    gt: m.gt || null, halle: m.gt ? /indoor/i.test(m.gt) : null, tempo: r && r.ok ? (r.tempo ?? null) : null, runde: m.runde || null, quali: !!m.quali, stunde: std,
    landA: m.landA || null, landB: m.landB || null, formA: fo(m.form && m.form.a), formB: fo(m.form && m.form.b),
    warnA: r && r.ok && qa ? warnTypen(m, r, "A", qa, qb) : [], warnB: r && r.ok && qa ? warnTypen(m, r, "B", qa, qb) : [],
    aussenseiter: !!(r && r.aussenseiter), bilanzSignal: r && r.bilanzSignal ? r.bilanzSignal.seite : null,
    favCheck: r && r.favCheck ? { name: r.favCheck.name, pct: r3(r.favCheck.pct), n: r.favCheck.n } : null,
    ausCheck: r && r.ausCheck ? { name: r.ausCheck.name, pct: r3(r.ausCheck.pct), n: r.ausCheck.n } : null,
    h2h: r && r.h2h ? [r.h2h.a, r.h2h.b] : null, nurElo: !!(r && r.nurElo), geschaetzt: !!(r && (r.eloGeschaetztA || r.eloGeschaetztB)) };
}
const prog = rd("prognosen.json", {});
let neuProg = 0;
for (const m of matches) {
  if (!m.start || new Date(m.start) <= new Date()) continue;
  const qs = Object.values(m.quoten || {}).filter((q) => q[0] > 1 && q[1] > 1);
  if (prog[m.id]) {
    // Prognose bleibt eingefroren, die Quoten werden bis Spielbeginn aktualisiert (letzte Quote vor Start).
    // So fehlen keine Quoten mehr, wenn die Partie schon vor dem Quotenstart des Buchmachers erfasst wurde.
    if (qs.length) {
      const e = prog[m.id];
      e.qa = Math.max(...qs.map((q) => q[0])); e.qb = Math.max(...qs.map((q) => q[1]));
      e.qaM = r3(qs.reduce((x, q) => x + q[0], 0) / qs.length); e.qbM = r3(qs.reduce((x, q) => x + q[1], 0) / qs.length);
      e.pMarkt = r3(qs.reduce((s, q) => s + (1 / q[0]) / (1 / q[0] + 1 / q[1]), 0) / qs.length);
      e.quoteStand = now;
      if (!e.qaErst) { e.qaErst = e.qaM; e.qbErst = e.qbM; e.quoteErstZeit = now; }   // Eröffnungsquote (erste gesehene)
      const rNow = r0(m);
      e.merkmale = merkmale(m, rNow, qs);
      if (m.pinnacle) { e.pin = m.pinnacle; if (!e.pinErst) e.pinErst = m.pinnacle; e.pPin = r3((1 / m.pinnacle[0]) / (1 / m.pinnacle[0] + 1 / m.pinnacle[1])); }
      if (e.pD == null && rNow.ok && rNow.varianten && rNow.varianten.D) e.pD = r3(rNow.varianten.D.p);   // Variante D (ab 27.10.) nachtragen
      if (e.pE == null && rNow.ok && rNow.varianten && rNow.varianten.E) e.pE = r3(rNow.varianten.E.p);   // Variante E = alte Gewichte
      if (e.pF == null && rNow.ok && rNow.varianten && rNow.varianten.F) e.pF = r3(rNow.varianten.F.p);   // Variante F = Tempo-Gewicht Hart
      if (e.pG == null && rNow.ok && rNow.varianten && rNow.varianten.G) e.pG = r3(rNow.varianten.G.p);   // Variante G = C + F (ab 29.10.)
      if (e.pH == null && rNow.ok && rNow.varianten && rNow.varianten.H) e.pH = r3(rNow.varianten.H.p);   // Variante H = Gesamtschätzung (ab 02.11.)
      if (e.pI == null && rNow.ok && rNow.varianten && rNow.varianten.I) e.pI = r3(rNow.varianten.I.p);   // Variante I = nur Modell (ab 02.11.)
      if (e.pJ == null && rNow.ok && rNow.varianten && rNow.varianten.J) e.pJ = r3(rNow.varianten.J.p);   // Variante J = Modell gesamt ohne Markt (ab 02.11.)
      if (e.pK == null && rNow.ok && rNow.varianten && rNow.varianten.K) e.pK = r3(rNow.varianten.K.p);   // Variante K = Konsens (Mittel A, D, F, H)
      if ((e.pR == null || e.pA_R == null) && rNow.ok && rNow.varianten && rNow.varianten.R) { e.pA_R = r3(rNow.pFinal); e.pKal_R = r3(rNow.pKal); e.pR = r3(rNow.varianten.R.p);   /* pA_R/pKal_R = A zum selben Zeitpunkt wie R (fairer Vergleich) */ e.pStatsR = r3(rNow.varianten.R.pStats); e.pKalR = r3(rNow.varianten.R.pKal); e.taN = [rNow.varianten.R.taA, rNow.varianten.R.taB]; }   // Variante R = Aufschlagwerte von Tennis Abstract (ab 11.11.)
      if (e.pN == null && rNow.ok && rNow.varianten && rNow.varianten.N) e.pN = r3(rNow.varianten.N.p);   // Variante N = 25 % Modell
      if (e.pTbM == null && rNow.ok && rNow.maerkte) { e.pTb1 = r3(rNow.maerkte.tb1); e.pTbM = r3(rNow.maerkte.tbMatch);       // Tiebreak heute vs. Test „nach Platztempo“
        if (rNow.maerkte.tbTest) { e.pTb1T = r3(rNow.maerkte.tbTest.tb1); e.pTbMT = r3(rNow.maerkte.tbTest.tbMatch); }
        if (rNow.maerkte.tbHold) { e.pTb1H = r3(rNow.maerkte.tbHold.tb1); e.pTbMH = r3(rNow.maerkte.tbHold.tbMatch); } }
    }
    continue;
  }
  const qa = qs.length ? Math.max(...qs.map((q) => q[0])) : undefined;   // beste Quote je Seite
  const qb = qs.length ? Math.max(...qs.map((q) => q[1])) : undefined;
  const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa, qb, pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB, pinErst: (PROG0[m.id] || {}).pinErst || null }, D);
  if (!r.ok) continue;
  const pmMittel = qs.length ? qs.reduce((s, q) => s + (1 / q[0]) / (1 / q[0] + 1 / q[1]), 0) / qs.length : null;
  prog[m.id] = { start: m.start, turnier: m.turnier, kategorie: m.kategorie, belag: r.belag, a: m.a, b: m.b,
    pStats: r3(r.pStats), pElo: r3(r.pElo), eloA: r3(r.eloA), eloB: r3(r.eloB), pSrvA: r3(r.pSrvA), pSrvB: r3(r.pSrvB),
    h2hA: r.h2h.a, h2hB: r.h2h.b, pKombi: r3(r.pKombi), pKal: r3(r.pKal), pMarkt: r3(pmMittel), pFinal: r3(r.pFinal),
    qa: qa || null, qb: qb || null,
    qaM: qs.length ? r3(qs.reduce((x, q) => x + q[0], 0) / qs.length) : null,   // Durchschnittsquote (Spieler-Check)
    qbM: qs.length ? r3(qs.reduce((x, q) => x + q[1], 0) / qs.length) : null, nurElo: !!r.nurElo, statsDurchschnitt: !!r.statsDurchschnitt, ...(r.statsTA && (r.statsTA.a || r.statsTA.b) ? { statsTA: [r.statsTA.a ? 1 : 0, r.statsTA.b ? 1 : 0] } : {}),
    geschaetzt: !!(r.eloGeschaetztA || r.eloGeschaetztB), quali: !!m.quali, modus: r.modus, csi: r.csi, gesehen: now,
    pB: r.varianten ? r3(r.varianten.B.p) : null, pC: r.varianten ? r3(r.varianten.C.p) : null, pD: r.varianten && r.varianten.D ? r3(r.varianten.D.p) : null, pE: r.varianten && r.varianten.E ? r3(r.varianten.E.p) : null, pF: r.varianten && r.varianten.F ? r3(r.varianten.F.p) : null, pG: r.varianten && r.varianten.G ? r3(r.varianten.G.p) : null, pH: r.varianten && r.varianten.H ? r3(r.varianten.H.p) : null, pI: r.varianten && r.varianten.I ? r3(r.varianten.I.p) : null, pJ: r.varianten && r.varianten.J ? r3(r.varianten.J.p) : null, pK: r.varianten && r.varianten.K ? r3(r.varianten.K.p) : null, pN: r.varianten && r.varianten.N ? r3(r.varianten.N.p) : null, ...(r.varianten && r.varianten.R ? { pR: r3(r.varianten.R.p), pA_R: r3(r.pFinal), pKal_R: r3(r.pKal), pStatsR: r3(r.varianten.R.pStats), pKalR: r3(r.varianten.R.pKal), taN: [r.varianten.R.taA, r.varianten.R.taB], ...(r.varianten.R.links ? { rLinks: r.varianten.R.links } : {}) } : {}), pTb1: r.maerkte ? r3(r.maerkte.tb1) : null, pTbM: r.maerkte ? r3(r.maerkte.tbMatch) : null,
    pTb1T: r.maerkte && r.maerkte.tbTest ? r3(r.maerkte.tbTest.tb1) : null, pTbMT: r.maerkte && r.maerkte.tbTest ? r3(r.maerkte.tbTest.tbMatch) : null,
    pTb1H: r.maerkte && r.maerkte.tbHold ? r3(r.maerkte.tbHold.tb1) : null, pTbMH: r.maerkte && r.maerkte.tbHold ? r3(r.maerkte.tbHold.tbMatch) : null,
    pStatsC: r.varianten ? r3(r.varianten.C.pStats) : null,
    qaErst: qs.length ? r3(qs.reduce((x, q) => x + q[0], 0) / qs.length) : null, qbErst: qs.length ? r3(qs.reduce((x, q) => x + q[1], 0) / qs.length) : null,
    quoteErstZeit: qs.length ? now : null, merkmale: merkmale(m, r, qs),
    pin: m.pinnacle || null, pinErst: m.pinnacle || null, pPin: m.pinnacle ? r3((1 / m.pinnacle[0]) / (1 / m.pinnacle[0] + 1 / m.pinnacle[1])) : null };
  neuProg++;
}
const grenzeProg = new Date(Date.now() - 180 * 864e5).toISOString();
for (const k of Object.keys(prog)) if (String(prog[k].start) < grenzeProg) delete prog[k];
fs.writeFileSync(path.join(dir, "prognosen.json"), JSON.stringify(prog));
console.log(`Prognose-Protokoll: ${neuProg} neue Partien, insgesamt ${Object.keys(prog).length}`);
console.log(`Tipp-Protokoll: ${neu} neue Value-Signale, insgesamt ${Object.keys(log).length}`);

// Empfehlungen (eigene Seite, seit 03.11.2026): je ATP-Partie Hauptwette + Alternative (Winamax-Quoten), bis Spielbeginn
// mit jedem Lauf aktualisiert -> empfehlungen.json. Völlig getrennt von Bilanz, Value-Tipps und Varianten.
{
  const emp = rd("empfehlungen.json", {});
  const jetzt = new Date().toISOString();
  let n = 0;
  for (const m of matches) {
    if (!/^ATP$/i.test(String(m.kategorie || "")) || /challenger/i.test(String(m.turnier || "")) || !(String(m.start) > jetzt)) continue;
    const q = (m.quoten || {}).winamax; if (!q || !(q[0] > 1 && q[1] > 1)) continue;
    const r = M.analyse({ turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa: q[0], qb: q[1], pinnacle: m.pinnacle, form: m.form, start: m.start, ort: m.ort, landA: m.landA, landB: m.landB }, D);
    const e = M.empfehlungen(r, { qa: q[0], qb: q[1] }, (m.maerkte || {}).winamax, P.params);
    if (!e || !e.haupt) continue;
    const x = (v) => v ? { k: v.k, q: v.q, p: r3(v.p), edge: r3(v.edge) } : null;
    const alt = emp[m.id] || {};
    emp[m.id] = { start: m.start, turnier: m.turnier, belag: m.belag, a: m.a, b: m.b, qa: q[0], qb: q[1], pW: r3(e.pW),
      geschaetzt: !!(r.eloGeschaetztA || r.eloGeschaetztB), haupt: x(e.haupt), alt: x(e.alt),
      erstGesehen: alt.erstGesehen || now, aktualisiert: now };
    n++;
  }
  fs.writeFileSync(path.join(dir, "empfehlungen.json"), JSON.stringify(emp));
  console.log(`Empfehlungen: ${n} offene ATP-Partien, insgesamt ${Object.keys(emp).length}`);
}
