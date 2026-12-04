// Apple Health: non ha un'API cloud, quindi è l'iPhone a inviare i dati a POST /ingest/apple-health.
// Formati accettati:
//  1) Health Auto Export (app iOS): { data: { metrics: [...], workouts: [...] } }
//  2) Comandi Rapidi (semplice):     { metric, unit, samples: [{ date|start, end?, value }] }
//     oppure con liste di testo:      { metric, unit, dates: "d1\nd2", values: "v1\nv2", end_dates?: "..." }
//     più metriche insieme:           { items: [ {metric,...}, {metric,...} ] }
import crypto from 'node:crypto';
import { db, kvGet, kvSet } from './db.js';

const normName = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

// "2026-12-03 07:12:00 +0100" | ISO | epoch → { iso, day } con il giorno locale del campione.
export function parseDate(input) {
  if (input == null || input === '') return null;
  if (typeof input === 'number') {
    const d = new Date(input > 1e12 ? input : input * 1000);
    return isNaN(d) ? null : { iso: d.toISOString(), day: d.toISOString().slice(0, 10) };
  }
  let s = String(input).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}:?\d{2})?$/);
  if (m) {
    let tz = m[3] || '';
    if (tz && tz !== 'Z' && !tz.includes(':')) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
    const time = m[2].length === 5 ? `${m[2]}:00` : m[2];
    const iso = `${m[1]}T${time}${tz}`;
    if (isNaN(new Date(iso))) return null;
    return { iso, day: m[1] };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { iso: `${s}T00:00:00`, day: s };
  const it = parseItalianDate(s);
  if (it) return it;
  const d = new Date(s);
  return isNaN(d) ? null : { iso: d.toISOString(), day: d.toISOString().slice(0, 10) };
}

// Date nel formato locale italiano, come le scrive Comandi Rapidi quando non sono formattate:
// "4 dic 2026, 10:00", "4 dicembre 2026 alle ore 10:00:00", "04/12/2026, 10:00", "04/12/26 10:00".
const MESI = { gen: 1, feb: 2, mar: 3, apr: 4, mag: 5, giu: 6, lug: 7, ago: 8, set: 9, ott: 10, nov: 11, dic: 12 };
function parseItalianDate(s) {
  const t = s.toLowerCase().replace(/\s+/g, ' ');
  let y, mo, d;
  let m = t.match(/^(\d{1,2}) ([a-zà-ù]+)\.? (\d{4})/);
  if (m && MESI[m[2].slice(0, 3)]) { d = +m[1]; mo = MESI[m[2].slice(0, 3)]; y = +m[3]; }
  else if ((m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) { d = +m[1]; mo = +m[2]; y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; }
  else return null;
  const tm = t.slice(m[0].length).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  const pad = (n) => String(n).padStart(2, '0');
  const day = `${y}-${pad(mo)}-${pad(d)}`;
  const iso = `${day}T${tm ? `${pad(tm[1])}:${tm[2]}:${tm[3] || '00'}` : '00:00:00'}`;
  return isNaN(new Date(iso)) ? null : { iso, day };
}

const toNum = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let str = String(v).trim();
  if (/\d\.\d{3},\d/.test(str)) str = str.replace(/\./g, ''); // 1.234,5 → 1234,5
  const n = Number(str.replace(',', '.').replace(/[^0-9.eE+-]/g, ''));
  return Number.isFinite(n) && /\d/.test(String(v)) ? n : null;
};

const insertSample = db.prepare(`
  INSERT INTO health_samples (metric, ts, day, value, unit, source, extra, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(metric, ts, source) DO UPDATE SET
    day = excluded.day, value = excluded.value, unit = excluded.unit, extra = excluded.extra, received_at = excluded.received_at
`);

// Pulizia una tantum (dicembre 2026): elimina i dati inviati dai vecchi Comandi Rapidi
// (battito sommato per ora, doppioni dei passi, sonno a fasi), ora sostituiti da Health Auto Export,
// e converte in kcal l'energia già salvata in kJ.
if (!kvGet('cleanup_2026_12_hae')) {
  const del = db.prepare("DELETE FROM health_samples WHERE source = 'shortcuts' OR received_at < '2026-12-04T23:00:00Z'").run();
  const conv = db.prepare("UPDATE health_samples SET value = ROUND(value / 4.184, 2), unit = 'kcal' WHERE unit = 'kJ'").run();
  kvSet('cleanup_2026_12_hae', { at: new Date().toISOString(), deleted: Number(del.changes), converted: Number(conv.changes) });
  console.log('cleanup Comandi Rapidi', kvGet('cleanup_2026_12_hae'));
}

const insertWorkout = db.prepare(`
  INSERT INTO health_workouts (id, name, start, end, day, duration_min, energy_kcal, distance_km, avg_hr, max_hr, extra, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, start = excluded.start, end = excluded.end, day = excluded.day,
    duration_min = excluded.duration_min, energy_kcal = excluded.energy_kcal, distance_km = excluded.distance_km,
    avg_hr = excluded.avg_hr, max_hr = excluded.max_hr, extra = excluded.extra, received_at = excluded.received_at
`);

function storeSample(stats, { metric, unit, start, end, value, source = '', extra = null }) {
  const startD = parseDate(start);
  if (!metric || !startD) { stats.skipped++; return; }
  const endD = parseDate(end);
  let num = toNum(value);
  const ex = { ...(extra || {}) };
  if (num == null && value != null && value !== '') ex.value = value; // es. fase del sonno "Deep"
  if (endD) {
    ex.end = endD.iso;
    if (num == null) {
      const mins = (new Date(endD.iso) - new Date(startD.iso)) / 60000;
      if (Number.isFinite(mins)) { num = Math.round(mins * 10) / 10; unit = unit || 'min'; }
    }
  }
  // Energia sempre in kcal, anche se l'iPhone è impostato su kJ.
  if (/^kj$/i.test(unit || '')) {
    const k = (x) => (typeof x === 'number' ? Math.round((x / 4.184) * 100) / 100 : x);
    if (num != null) num = k(num);
    for (const f of ['Avg', 'Min', 'Max']) if (ex[f] != null) ex[f] = k(ex[f]);
    unit = 'kcal';
  }
  // Il sonno appartiene al giorno del risveglio (come fa Oura).
  const day = metric.includes('sleep') && endD ? endD.day : startD.day;
  insertSample.run(metric, startD.iso, day, num, unit || null, String(source || ''), Object.keys(ex).length ? JSON.stringify(ex) : null, new Date().toISOString());
  stats.samples++;
}

function ingestHealthAutoExport(payload, stats) {
  const data = payload.data || payload;
  for (const m of coerceArray(data.metrics)) {
    const metric = normName(m.name);
    for (const p of m.data || []) {
      const { date, qty, source, Avg, Min, Max, ...rest } = p;
      let value = qty;
      const extra = { ...rest };
      if (value == null && Avg != null) { value = Avg; Object.assign(extra, { min: Min, max: Max }); }
      if (value == null && rest.totalSleep != null) value = rest.totalSleep; // sleep_analysis aggregato
      if (value == null && rest.asleep != null) value = rest.asleep;
      const start = date ?? rest.startDate ?? rest.sleepStart;
      const end = rest.endDate ?? (metric.includes('sleep') ? rest.sleepEnd || rest.inBedEnd : undefined);
      storeSample(stats, { metric, unit: m.units, start, end, value, source, extra });
    }
  }
  for (const w of coerceArray(data.workouts)) {
    const startD = parseDate(w.start);
    if (!startD) { stats.skipped++; continue; }
    const endD = parseDate(w.end);
    const q = (o) => (o && typeof o === 'object' ? toNum(o.qty) : toNum(o));
    let distance = q(w.distance);
    if (distance != null && /mi/.test(w.distance?.units || '')) distance *= 1.60934;
    let energy = q(w.activeEnergyBurned ?? w.activeEnergy);
    if (energy != null && /kj/i.test(w.activeEnergyBurned?.units || '')) energy /= 4.184;
    const { heartRateData, heartRateRecovery, route, ...rest } = w;
    const id = w.id || crypto.createHash('sha1').update(`${w.name}|${startD.iso}`).digest('hex');
    insertWorkout.run(
      String(id), w.name || null, startD.iso, endD?.iso || null, startD.day,
      w.duration != null ? toNum(w.duration) / 60 : null,
      energy, distance,
      q(w.avgHeartRate ?? w.heartRate?.avg), q(w.maxHeartRate ?? w.heartRate?.max),
      JSON.stringify(rest), new Date().toISOString(),
    );
    stats.workouts++;
  }
}

// Comandi Rapidi a volte trasforma un elenco di dizionari in testo: un JSON per riga, o un array JSON in stringa.
export function coerceArray(v) {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return [v];
  if (typeof v !== 'string' || !v.trim()) return [];
  const t = v.trim();
  try { const p = JSON.parse(t); return Array.isArray(p) ? p : [p]; } catch {}
  try { return JSON.parse(`[${t.replace(/}\s*[\r\n,]+\s*{/g, '},{')}]`); } catch {}
  return t.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function splitList(v) {
  if (Array.isArray(v)) return v;
  if (v == null) return [];
  return String(v).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function ingestSimple(item, stats) {
  const metric = normName(item.metric || item.name);
  const source = item.source || 'shortcuts';
  if (item.samples != null) {
    for (const s of coerceArray(item.samples)) {
      storeSample(stats, { metric, unit: item.unit, start: s.date ?? s.dates ?? s.start ?? s.startDate, end: s.end ?? s.endDate, value: s.value ?? s.qty, source: s.source || source });
    }
    return;
  }
  const dates = splitList(item.dates ?? item.start_dates);
  const values = splitList(item.values);
  const ends = splitList(item.end_dates);
  dates.forEach((d, i) => storeSample(stats, { metric, unit: item.unit, start: d, end: ends[i], value: values[i], source }));
}

export function ingest(payload) {
  const stats = { samples: 0, workouts: 0, skipped: 0 };
  db.exec('BEGIN');
  try {
    if (payload?.data?.metrics || payload?.data?.workouts || payload?.metrics || payload?.workouts) {
      ingestHealthAutoExport(payload, stats);
    } else if (payload?.items != null) {
      // Le voci possono arrivare come oggetti, come testo JSON o vuote (Comandi Rapidi): normalizziamo tutto.
      const items = coerceArray(payload.items).flatMap((x) => (typeof x === 'string' ? coerceArray(x) : [x]));
      for (const it of items) if (it && typeof it === 'object' && (it.metric || it.name)) ingestSimple(it, stats); else stats.skipped++;
    } else if (Array.isArray(payload)) {
      for (const it of payload) ingestSimple(it, stats);
    } else if (payload?.metric || payload?.name) {
      ingestSimple(payload, stats);
    } else {
      throw new Error('Formato non riconosciuto: attesi { data: { metrics, workouts } } oppure { metric, unit, samples|dates+values }.');
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return stats;
}

// ---- Letture per i tool MCP ----

export function listMetrics() {
  return db.prepare(`
    SELECT metric, unit, COUNT(*) AS samples, MIN(day) AS first_day, MAX(day) AS last_day, MAX(received_at) AS last_received
    FROM health_samples GROUP BY metric, unit ORDER BY metric
  `).all();
}

export function querySamples(metric, startDate, endDate, aggregate = 'day') {
  const m = normName(metric);
  if (aggregate === 'none') {
    return db.prepare(`
      SELECT ts, day, value, unit, source, extra FROM health_samples
      WHERE metric = ? AND day BETWEEN ? AND ? ORDER BY ts LIMIT 5000
    `).all(m, startDate, endDate).map((r) => ({ ...r, extra: r.extra ? JSON.parse(r.extra) : undefined }));
  }
  return db.prepare(`
    SELECT day, COUNT(*) AS n, ROUND(SUM(value), 2) AS sum, ROUND(AVG(value), 2) AS avg,
           ROUND(MIN(value), 2) AS min, ROUND(MAX(value), 2) AS max, MAX(unit) AS unit
    FROM health_samples WHERE metric = ? AND day BETWEEN ? AND ? GROUP BY day ORDER BY day
  `).all(m, startDate, endDate);
}

export function queryWorkouts(startDate, endDate) {
  return db.prepare(`
    SELECT id, name, start, end, day, ROUND(duration_min, 1) AS duration_min, ROUND(energy_kcal) AS energy_kcal,
           ROUND(distance_km, 2) AS distance_km, ROUND(avg_hr) AS avg_hr, ROUND(max_hr) AS max_hr
    FROM health_workouts WHERE day BETWEEN ? AND ? ORDER BY start
  `).all(startDate, endDate);
}

export function appleStatus() {
  const s = db.prepare('SELECT COUNT(*) AS samples, MAX(received_at) AS last_received, MAX(day) AS newest_day FROM health_samples').get();
  const w = db.prepare('SELECT COUNT(*) AS workouts, MAX(day) AS newest_workout_day FROM health_workouts').get();
  return { ...s, ...w };
}
