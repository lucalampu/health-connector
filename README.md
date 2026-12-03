# health-connector

Connettore MCP personale che dà a Claude i tuoi dati **Oura Ring** e **Apple Health**, sempre aggiornati.
Sostituisce athletedata. Gira su Railway (il piano Hobby basta, il consumo è di pochi centesimi al mese, dentro i 5 $ inclusi).

- **Oura** → letto *in diretta* dall'API Oura v2 a ogni domanda: nessuna sincronizzazione, nessuna copia.
- **Apple Health** → l'iPhone invia i dati al server (Comandi Rapidi, gratis; oppure l'app Health Auto Export) e il server li salva in SQLite su un volume Railway.
- **Claude** → si collega a `https://<tuo-dominio>/mcp/<CONNECTOR_SECRET>` come connettore personalizzato.

Strumenti disponibili per Claude: `status`, `daily_overview`, `oura_data`, `oura_heart_rate`, `oura_personal_info`, `apple_health_metrics`, `apple_health_data`, `apple_health_workouts`.

---

## 1. Deploy su Railway (5 minuti)

1. Pubblica questa cartella in un repository GitHub privato.
2. Railway → **New Project → Deploy from GitHub repo** → scegli il repository.
3. Nel servizio: **Settings → Networking → Generate Domain**. Annota l'URL, es. `https://health-connector-production.up.railway.app`.
4. Nel servizio: **clic destro → Attach Volume**, mount path **`/data`** (lì vive il database).
5. **Variables** del servizio:

   | Variabile | Valore |
   |---|---|
   | `CONNECTOR_SECRET` | una stringa casuale lunga, es. l'output di `openssl rand -hex 24` (o usa il generatore "Generate" di Railway) |
   | `PUBLIC_URL` | l'URL del punto 3, senza `/` finale |
   | `OURA_CLIENT_ID` | dal punto 2 |
   | `OURA_CLIENT_SECRET` | dal punto 2 |
   | `TZ_NAME` | `Europe/Rome` (facoltativo, è il default) |

   ⚠️ `CONNECTOR_SECRET` è la chiave di tutti i tuoi dati di salute: non condividerla.

## 2. Collegare Oura (OAuth)

Oura ha dismesso i Personal Access Token a dicembre 2025, quindi serve un'app OAuth personale (gratuita):

1. Vai su <https://developer.ouraring.com> → **My Applications → Create New Application**.
2. **Redirect URI**: `https://<tuo-dominio>/oura/callback`
3. Seleziona tutti gli scope (email, personal, daily, heartrate, workout, tag, session, spo2).
4. Copia **Client ID** e **Client Secret** nelle variabili Railway (sopra) e attendi il redeploy.
5. Apri nel browser: `https://<tuo-dominio>/oura/login?key=<CONNECTOR_SECRET>` → accedi a Oura → **Accept**.
   Vedrai "✅ Oura collegato". I token si rinnovano da soli.

## 3. Collegare Apple Health

Apple Health non ha un'API cloud: è l'iPhone che deve inviare i dati. Scegli **una** delle due strade.

### Opzione A — Comandi Rapidi (gratis)

Crea un comando rapido **"Invia Salute"**. Per ogni metrica ripeti questo blocco (crealo una volta, poi duplicalo e cambia tipo e nome):

1. **Trova campioni di Salute** — Tipo: *Passi* · Data di inizio: *negli ultimi 3 giorni* · Raggruppa per: *Ora*.
2. **Ripeti con ognuno** (sui campioni):
   1. **Formatta data** — Data: *Elemento ripetizione → Data di inizio* · Formato data: *ISO 8601* · Includi ora: sì.
   2. **Dizionario** — `date` (Testo) = *Data formattata* · `value` (Numero) = *Elemento ripetizione → Valore*.
3. **Fine ripetizione**.
4. **Ottieni contenuto dell'URL**
   - URL: `https://<tuo-dominio>/ingest/apple-health`
   - Metodo: **POST**
   - Intestazioni: `Authorization` = `Bearer <CONNECTOR_SECRET>`
   - Corpo della richiesta: **JSON** con
     - `metric` (Testo) = `step_count`
     - `unit` (Testo) = `count`
     - `samples` (Array) = *Risultati ripetizione*

Metriche consigliate (tipo in Salute → valore di `metric` / `unit`):

| Salute | `metric` | `unit` | Raggruppa per |
|---|---|---|---|
| Passi | `step_count` | `count` | Ora |
| Energia attiva | `active_energy` | `kcal` | Ora |
| Frequenza cardiaca a riposo | `resting_heart_rate` | `bpm` | nessuno |
| Variabilità della frequenza cardiaca | `heart_rate_variability` | `ms` | nessuno |
| VO2 max | `vo2_max` | `ml/kg/min` | nessuno |
| Peso | `body_mass` | `kg` | nessuno |
| Analisi del sonno | `sleep_analysis` | `min` | nessuno — aggiungi nel dizionario anche `end` = *Data di fine* formattata ISO 8601 (il server calcola la durata e salva la fase) |

**Allenamenti** (facoltativo): **Trova allenamenti** (ultimi 3 giorni) → *Ripeti con ognuno* → **Dizionario** con
`name` = Tipo, `start` / `end` = date formattate ISO 8601, `duration` = Durata in secondi, `activeEnergyBurned` = Energia attiva (kcal), `distance` = Distanza (km) → dopo il ciclo **Ottieni contenuto dell'URL** con corpo JSON `workouts` (Array) = *Risultati ripetizione*.

**Automazione**: Comandi → **Automazione → +** → *Ora del giorno* (es. 07:30, ogni giorno) oppure *App → Oura → Si chiude*, poi **Esegui immediatamente** → comando "Invia Salute".
Nota: iOS dà accesso ai dati di Salute solo a iPhone sbloccato; l'automazione "alla chiusura dell'app Oura" è la più affidabile, perché in quel momento il telefono è sbloccato.

La prima volta, per importare lo storico, esegui il comando a mano con "negli ultimi 365 giorni".

### Opzione B — Health Auto Export (a pagamento, zero configurazione)

App iOS *Health Auto Export – JSON+CSV*. Serve l'abbonamento Premium per le automazioni.
**Automations → New → REST API**: URL `https://<tuo-dominio>/ingest/apple-health`, header `Authorization: Bearer <CONNECTOR_SECRET>`, formato **JSON**, metriche e allenamenti a scelta, frequenza oraria o giornaliera. Il server accetta il suo formato così com'è.

## 4. Aggiungere il connettore a Claude

claude.ai → **Impostazioni → Connettori → Aggiungi connettore personalizzato**:
- Nome: `Salute`
- URL: `https://<tuo-dominio>/mcp/<CONNECTOR_SECRET>`

Prova a chiedere: *"come ho dormito stanotte e quanto posso spingere oggi?"*

## Verifica rapida

```bash
curl https://<tuo-dominio>/health
```

```bash
curl -X POST "https://<tuo-dominio>/ingest/apple-health" -H "Authorization: Bearer <CONNECTOR_SECRET>" -H "Content-Type: application/json" -d '{"metric":"step_count","unit":"count","samples":[{"date":"2026-12-03T08:00:00+01:00","value":1234}]}'
```

## Sviluppo locale

```bash
npm install
```

```bash
CONNECTOR_SECRET=$(openssl rand -hex 24) PUBLIC_URL=http://localhost:3000 OURA_CLIENT_ID=x OURA_CLIENT_SECRET=y npm run dev
```

Richiede Node ≥ 22.13 (usa il modulo integrato `node:sqlite`, nessuna dipendenza nativa).
