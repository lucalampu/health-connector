import express from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as oura from './oura.js';
import * as apple from './apple.js';

const PORT = Number(process.env.PORT || 3000);
const SECRET = process.env.CONNECTOR_SECRET;
const TZ = process.env.TZ_NAME || 'Europe/Rome';
if (!SECRET || SECRET.length < 24) {
  console.error('CONNECTOR_SECRET mancante o troppo corto (minimo 24 caratteri). Generane uno con: openssl rand -hex 24');
  process.exit(1);
}

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const daysAgo = (n) => { const d = new Date(`${today()}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
// Converte un timestamp in ora locale dell'utente ("2026-11-30T20:17:30"), perché Oura restituisce la FC in UTC.
const localFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const localIso = (ts) => localFmt.format(new Date(ts)).replace(' ', 'T');
const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato YYYY-MM-DD');

// Le serie ad alta risoluzione di Oura (HR ogni 5 min, fasi ogni 5 min, MET al minuto) sono enormi:
// le togliamo di default per non riempire il contesto di Claude.
const HEAVY_FIELDS = ['heart_rate', 'hrv', 'movement_30_sec', 'sleep_phase_5_min', 'sleep_phase_30_sec', 'class_5_min', 'met'];
const slim = (records, keep) => keep ? records : records.map((r) => {
  const o = { ...r };
  for (const f of HEAVY_FIELDS) if ((o[f] && typeof o[f] === 'object') || (typeof o[f] === 'string' && o[f].length > 40)) delete o[f];
  return o;
});

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: `Errore: ${e.message}` }] });
const wrap = (fn) => async (args) => { try { return ok(await fn(args)); } catch (e) { return fail(e); } };

function buildMcpServer() {
  const server = new McpServer({ name: 'health-connector', version: '1.0.0' }, {
    instructions: `Dati personali di salute dell'utente: Oura Ring (letto in diretta dall'API Oura) e Apple Health (inviato dall'iPhone).
Fuso orario dell'utente: ${TZ}. Oggi è ${today()}.
I record giornalieri Oura (sonno, readiness) sono datati al giorno del RISVEGLIO: la notte descritta è iniziata la sera prima.
Per una panoramica usa daily_overview; per i dettagli oura_data / apple_health_data.`,
  });

  server.registerTool('status', {
    description: 'Stato del connettore: data di oggi, Oura collegato o no, ultimi dati Apple Health ricevuti.',
    inputSchema: {},
  }, wrap(async () => ({ today: today(), timezone: TZ, oura: oura.ouraStatus(), apple_health: apple.appleStatus() })));

  server.registerTool('daily_overview', {
    description: 'Panoramica per giorno che unisce Oura (sonno, readiness, attività, HRV e FC notturne) e Apple Health (FC a riposo, HRV, passi, allenamenti). Ideale per "come sto?", "com\'è andata la settimana?", decidere l\'intensità di oggi. Default: ultimi 7 giorni.',
    inputSchema: { start_date: dateArg.optional(), end_date: dateArg.optional() },
  }, wrap(async ({ start_date, end_date }) => {
    const start = start_date || daysAgo(6), end = end_date || today();
    const days = {};
    const day = (d) => (days[d] ??= { day: d });
    const errors = {};
    if (oura.ouraStatus().connected) {
      const [sleepScore, readiness, activity, sleeps] = await Promise.allSettled([
        oura.getCollection('daily_sleep', start, end),
        oura.getCollection('daily_readiness', start, end),
        oura.getCollection('daily_activity', start, end),
        oura.getCollection('sleep', start, end),
      ]);
      if (sleepScore.status === 'fulfilled') for (const r of sleepScore.value) day(r.day).oura_sleep_score = r.score;
      else errors.daily_sleep = sleepScore.reason.message;
      if (readiness.status === 'fulfilled') for (const r of readiness.value) Object.assign(day(r.day), { oura_readiness: r.score, oura_temp_deviation: r.temperature_deviation, oura_readiness_contributors: r.contributors });
      else errors.daily_readiness = readiness.reason.message;
      if (activity.status === 'fulfilled') for (const r of activity.value) Object.assign(day(r.day), { oura_activity_score: r.score, oura_steps: r.steps, oura_active_kcal: r.active_calories });
      else errors.daily_activity = activity.reason.message;
      if (sleeps.status === 'fulfilled') {
        for (const s of sleeps.value.filter((s) => s.type === 'long_sleep')) {
          Object.assign(day(s.day), {
            sleep_bedtime: s.bedtime_start, sleep_wake: s.bedtime_end,
            sleep_total_h: s.total_sleep_duration != null ? +(s.total_sleep_duration / 3600).toFixed(2) : null,
            sleep_deep_min: s.deep_sleep_duration != null ? Math.round(s.deep_sleep_duration / 60) : null,
            sleep_rem_min: s.rem_sleep_duration != null ? Math.round(s.rem_sleep_duration / 60) : null,
            sleep_efficiency: s.efficiency, night_avg_hrv: s.average_hrv, night_lowest_hr: s.lowest_heart_rate, night_avg_hr: s.average_heart_rate,
          });
        }
      } else errors.sleep = sleeps.reason.message;
    } else errors.oura = 'Oura non collegato';

    const appleMetrics = {
      resting_heart_rate: 'apple_resting_hr', heart_rate_variability: 'apple_hrv_ms', step_count: 'apple_steps',
      active_energy: 'apple_active_kcal', vo2_max: 'apple_vo2max', weight_body_mass: 'apple_weight_kg', body_mass: 'apple_weight_kg',
    };
    const cumulative = new Set(['step_count', 'active_energy']);
    for (const [metric, key] of Object.entries(appleMetrics)) {
      for (const r of apple.querySamples(metric, start, end, 'day')) day(r.day)[key] = cumulative.has(metric) ? Math.round(r.sum) : r.avg;
    }
    for (const w of apple.queryWorkouts(start, end)) (day(w.day).workouts ??= []).push({ name: w.name, start: w.start, duration_min: w.duration_min, kcal: w.energy_kcal, km: w.distance_km, avg_hr: w.avg_hr });

    return { range: { start, end }, days: Object.values(days).sort((a, b) => a.day.localeCompare(b.day)), ...(Object.keys(errors).length ? { errors } : {}) };
  }));

  server.registerTool('oura_data', {
    description: `Legge in diretta una collezione dell'API Oura v2 per un intervallo di date (record datati al giorno del risveglio per sonno/readiness). Collezioni: ${Object.entries(oura.OURA_COLLECTIONS).map(([k, v]) => `${k} (${v})`).join('; ')}. Le serie a 5 minuti sono escluse a meno di include_series=true.`,
    inputSchema: {
      collection: z.enum(Object.keys(oura.OURA_COLLECTIONS)),
      start_date: dateArg.optional().describe('Default: 7 giorni fa'),
      end_date: dateArg.optional().describe('Default: oggi'),
      include_series: z.boolean().optional().describe('Includi le serie ad alta risoluzione (pesanti)'),
    },
  }, wrap(async ({ collection, start_date, end_date, include_series }) => {
    const data = await oura.getCollection(collection, start_date || daysAgo(6), end_date || today());
    return { collection, count: data.length, data: slim(data, include_series) };
  }));

  server.registerTool('oura_heart_rate', {
    description: 'Frequenza cardiaca Oura (campioni ogni ~5 min, più fitti durante gli allenamenti) in una finestra temporale. Massimo consigliato: 2 giorni. summary=true (default) restituisce min/media/max per ora e workout_segments: i tratti in cui Oura ha registrato un allenamento, con inizio, fine, durata e FC media/max. Utile perché l\'API Oura non espone gli allenamenti importati da Apple Salute.',
    inputSchema: {
      start_datetime: z.string().describe('ISO 8601, es. 2026-12-03T00:00:00+01:00'),
      end_datetime: z.string().describe('ISO 8601'),
      summary: z.boolean().optional(),
    },
  }, wrap(async ({ start_datetime, end_datetime, summary = true }) => {
    const data = await oura.getHeartRate(start_datetime, end_datetime);
    if (!summary) return { count: data.length, data };
    const hours = {};
    for (const s of data) {
      const h = localIso(s.timestamp).slice(0, 13);
      const b = (hours[h] ??= { hour: h, n: 0, sum: 0, min: Infinity, max: -Infinity, sources: new Set() });
      b.n++; b.sum += s.bpm; b.min = Math.min(b.min, s.bpm); b.max = Math.max(b.max, s.bpm); b.sources.add(s.source);
    }
    // Segmenti in cui Oura ha marcato la FC come "workout" (allenamenti rilevati o importati).
    const segments = [];
    let cur = null;
    for (const s of [...data].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
      if (s.source !== 'workout') continue;
      const t = new Date(s.timestamp).getTime();
      if (!cur || t - cur.lastT > 10 * 60 * 1000) {
        cur = { start: s.timestamp, end: s.timestamp, lastT: t, n: 0, sum: 0, max: 0 };
        segments.push(cur);
      }
      cur.end = s.timestamp; cur.lastT = t; cur.n++; cur.sum += s.bpm; cur.max = Math.max(cur.max, s.bpm);
    }
    const workout_segments = segments
      .map((g) => ({ start: localIso(g.start), end: localIso(g.end), duration_min: Math.round((new Date(g.end) - new Date(g.start)) / 60000), avg_hr: Math.round(g.sum / g.n), max_hr: g.max }))
      .filter((g) => g.duration_min >= 3);
    return { count: data.length, workout_segments, hourly: Object.values(hours).map((b) => ({ hour: b.hour, avg: Math.round(b.sum / b.n), min: b.min, max: b.max, sources: [...b.sources] })) };
  }));

  server.registerTool('oura_personal_info', {
    description: 'Profilo Oura: età, peso, altezza, sesso biologico.',
    inputSchema: {},
  }, wrap(() => oura.getPersonalInfo()));

  server.registerTool('apple_health_metrics', {
    description: 'Elenca le metriche Apple Health ricevute finora, con numero di campioni, primo/ultimo giorno e ultimo invio. Usalo per scoprire i nomi esatti delle metriche.',
    inputSchema: {},
  }, wrap(() => ({ metrics: apple.listMetrics() })));

  server.registerTool('apple_health_data', {
    description: 'Dati di una metrica Apple Health (es. resting_heart_rate, heart_rate_variability, step_count, active_energy, sleep_analysis, vo2_max, body_mass, heart_rate). aggregate="day" (default) dà per giorno n/sum/avg/min/max: usa sum per metriche cumulative (passi, energia, distanza), avg per le altre. aggregate="none" restituisce i singoli campioni.',
    inputSchema: {
      metric: z.string(),
      start_date: dateArg.optional().describe('Default: 7 giorni fa'),
      end_date: dateArg.optional().describe('Default: oggi'),
      aggregate: z.enum(['day', 'none']).optional(),
    },
  }, wrap(({ metric, start_date, end_date, aggregate }) => {
    const rows = apple.querySamples(metric, start_date || daysAgo(6), end_date || today(), aggregate || 'day');
    return { metric, count: rows.length, data: rows, ...(rows.length ? {} : { hint: 'Nessun dato: controlla il nome con apple_health_metrics.' }) };
  }));

  server.registerTool('apple_health_workouts', {
    description: 'Allenamenti registrati in Apple Health (Apple Watch, app collegate) in un intervallo di date.',
    inputSchema: { start_date: dateArg.optional(), end_date: dateArg.optional() },
  }, wrap(({ start_date, end_date }) => ({ workouts: apple.queryWorkouts(start_date || daysAgo(6), end_date || today()) })));

  return server;
}

// ---------------- HTTP ----------------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.get('/', (_req, res) => res.type('text').send('health-connector attivo'));
app.get('/health', (_req, res) => res.json({ ok: true }));

const keyFrom = (req) => req.query.key || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
const requireKey = (req, res, next) => (safeEqual(keyFrom(req), SECRET) ? next() : res.status(401).json({ error: 'non autorizzato' }));

// OAuth Oura
app.get('/oura/login', requireKey, (_req, res) => {
  try { res.redirect(oura.buildAuthorizeUrl()); } catch (e) { res.status(500).type('text').send(e.message); }
});
app.get('/oura/callback', async (req, res) => {
  if (req.query.error) return res.status(400).type('text').send(`Oura ha rifiutato l'autorizzazione: ${req.query.error}`);
  try {
    await oura.handleCallback({ code: req.query.code, state: req.query.state });
    res.type('html').send('<meta name="viewport" content="width=device-width"><h2>✅ Oura collegato</h2><p>Puoi chiudere questa pagina.</p>');
  } catch (e) {
    res.status(400).type('text').send(e.message);
  }
});

// Descrive la struttura di un payload (chiavi, tipi, lunghezze, esempi di stringhe brevi) senza i valori numerici:
// serve a capire cosa invia un Comando Rapido quando il formato non è quello atteso.
function shapeOf(v, depth = 0) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return depth > 4 ? `array(${v.length})` : { array: v.length, items: v.slice(0, 15).map((x) => shapeOf(x, depth + 1)) };
  if (typeof v === 'object') {
    if (depth > 4) return `object(${Object.keys(v).length})`;
    return Object.fromEntries(Object.entries(v).slice(0, 30).map(([k, x]) => [k, shapeOf(x, depth + 1)]));
  }
  if (typeof v === 'string') return v.length <= 40 ? `string:"${v}"` : `string(${v.length}):"${v.slice(0, 40)}…"`;
  return typeof v;
}

// Ricezione dati Apple Health dall'iPhone
app.post('/ingest/apple-health', requireKey, express.json({ limit: '100mb', type: () => true }), (req, res) => {
  try {
    console.log('apple-health payload shape', JSON.stringify(shapeOf(req.body)));
    const stats = apple.ingest(req.body);
    console.log('apple-health ingest', stats);
    const empty = stats.samples + stats.workouts === 0;
    res.json({ ok: true, ...stats, ...(empty ? { warning: 'Nessun campione riconosciuto: controlla che ogni metrica abbia samples con date e value.', received: shapeOf(req.body) } : {}) });
  } catch (e) {
    console.error('apple-health ingest error', e);
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Endpoint MCP per Claude (stateless). Il segreto nell'URL fa da chiave d'accesso.
const mcpHandler = async (req, res) => {
  if (!safeEqual(req.params.secret, SECRET)) return res.status(404).end();
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('mcp error', e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
};
app.post('/mcp/:secret', express.json({ limit: '4mb' }), mcpHandler);
app.get('/mcp/:secret', (_req, res) => res.status(405).set('Allow', 'POST').end());
app.delete('/mcp/:secret', (_req, res) => res.status(405).set('Allow', 'POST').end());

app.listen(PORT, () => console.log(`health-connector in ascolto su :${PORT} (TZ ${TZ})`));
