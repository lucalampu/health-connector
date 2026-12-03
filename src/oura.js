// Client Oura API v2 con OAuth2 (i Personal Access Token sono stati dismessi da Oura a dicembre 2025).
// I dati non vengono copiati: ogni richiesta di Claude legge in diretta dall'API Oura, quindi sono sempre aggiornati.
import crypto from 'node:crypto';
import { kvGet, kvSet, kvDelete } from './db.js';

const AUTHORIZE_URL = 'https://cloud.ouraring.com/oauth/authorize';
const TOKEN_URL = 'https://api.ouraring.com/oauth/token';
const API_BASE = 'https://api.ouraring.com/v2/usercollection';
const SCOPES = process.env.OURA_SCOPES || 'email personal daily heartrate workout tag session spo2';

// Collezioni giornaliere/di periodo (parametri start_date / end_date).
export const OURA_COLLECTIONS = {
  daily_sleep: 'Punteggio sonno giornaliero (0-100) e contributori',
  sleep: 'Periodi di sonno dettagliati: fasi (deep/REM/light), HR e HRV notturni, latenza, efficienza',
  daily_readiness: 'Readiness (0-100), contributori, deviazione temperatura',
  daily_activity: 'Attività: passi, calorie, minuti per intensità, punteggio',
  daily_stress: 'Stress e recupero diurni',
  daily_resilience: 'Resilienza',
  daily_spo2: 'Saturazione ossigeno notturna media',
  daily_cardiovascular_age: 'Età cardiovascolare',
  vo2_max: 'VO2 max stimato',
  sleep_time: 'Orario di sonno consigliato',
  workout: 'Allenamenti registrati da Oura',
  session: 'Sessioni (meditazione, respirazione, ...)',
  enhanced_tag: 'Tag inseriti nell\'app',
  rest_mode_period: 'Periodi di Rest Mode',
  ring_configuration: 'Configurazione dell\'anello',
};

function cfg() {
  const { OURA_CLIENT_ID, OURA_CLIENT_SECRET, PUBLIC_URL } = process.env;
  if (!OURA_CLIENT_ID || !OURA_CLIENT_SECRET || !PUBLIC_URL) {
    throw new Error('Configura OURA_CLIENT_ID, OURA_CLIENT_SECRET e PUBLIC_URL nelle variabili del servizio.');
  }
  return { clientId: OURA_CLIENT_ID, clientSecret: OURA_CLIENT_SECRET, redirectUri: `${PUBLIC_URL.replace(/\/$/, '')}/oura/callback` };
}

export function buildAuthorizeUrl() {
  const { clientId, redirectUri } = cfg();
  const state = crypto.randomBytes(16).toString('hex');
  kvSet('oura_oauth_state', { state, created: Date.now() });
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: SCOPES, state }).toString();
  return url.toString();
}

async function tokenRequest(params) {
  const { clientId, clientSecret } = cfg();
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, client_id: clientId, client_secret: clientSecret }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Oura token error ${res.status}: ${JSON.stringify(body)}`);
  const tokens = {
    access_token: body.access_token,
    // Oura emette refresh token monouso: salviamo sempre quello nuovo.
    refresh_token: body.refresh_token || params.refresh_token,
    expires_at: Date.now() + (Number(body.expires_in || 86400) - 300) * 1000,
    scope: body.scope,
  };
  kvSet('oura_tokens', tokens);
  return tokens;
}

export async function handleCallback({ code, state }) {
  const saved = kvGet('oura_oauth_state');
  if (!saved || saved.state !== state || Date.now() - saved.created > 15 * 60 * 1000) {
    throw new Error('State OAuth non valido o scaduto: riparti da /oura/login.');
  }
  kvDelete('oura_oauth_state');
  const { redirectUri } = cfg();
  return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
}

let refreshing = null;
async function accessToken() {
  const tokens = kvGet('oura_tokens');
  if (!tokens) throw new Error(`Oura non è collegato. Apri ${process.env.PUBLIC_URL || '<PUBLIC_URL>'}/oura/login?key=<CONNECTOR_SECRET> per autorizzarlo.`);
  if (Date.now() < tokens.expires_at) return tokens.access_token;
  // Evita due refresh in parallelo (il refresh token è monouso).
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }).finally(() => { refreshing = null; });
  return (await refreshing).access_token;
}

export function ouraStatus() {
  const tokens = kvGet('oura_tokens');
  if (!tokens) return { connected: false };
  return { connected: true, scope: tokens.scope, access_token_valid_until: new Date(tokens.expires_at).toISOString() };
}

async function apiGet(pathname, params = {}) {
  const all = [];
  let nextToken;
  do {
    const url = new URL(`${API_BASE}/${pathname}`);
    for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
    if (nextToken) url.searchParams.set('next_token', nextToken);
    let res = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken()}` } });
    if (res.status === 401) {
      // Token revocato o scaduto prima del previsto: forza un refresh e riprova una volta.
      const t = kvGet('oura_tokens');
      if (t) { t.expires_at = 0; kvSet('oura_tokens', t); }
      res = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken()}` } });
    }
    if (!res.ok) throw new Error(`Oura API ${pathname} → ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = await res.json();
    if (!Array.isArray(body.data)) return body; // es. personal_info
    all.push(...body.data);
    nextToken = body.next_token;
  } while (nextToken);
  return { data: all };
}

// Oura assegna i record giornalieri al giorno di risveglio e tratta end_date come esclusivo per alcune
// collezioni: allarghiamo di un giorno e filtriamo dopo, così il range chiesto è sempre completo.
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export async function getCollection(collection, startDate, endDate) {
  if (!OURA_COLLECTIONS[collection]) throw new Error(`Collezione sconosciuta: ${collection}`);
  const body = await apiGet(collection, { start_date: startDate, end_date: addDays(endDate, 1) });
  const data = (body.data || []).filter((r) => !r.day || (r.day >= startDate && r.day <= endDate));
  return data;
}

export async function getHeartRate(startDatetime, endDatetime) {
  const body = await apiGet('heartrate', { start_datetime: startDatetime, end_datetime: endDatetime });
  return body.data || [];
}

export async function getPersonalInfo() {
  return apiGet('personal_info');
}
