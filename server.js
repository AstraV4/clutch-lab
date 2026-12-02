// Clutch Lab — petit serveur Node (aucune dépendance) :
//  - sert le site (index.html et fichiers statiques, compressés en gzip)
//  - /api/tracker     : compte, rang, historique RR et 10 derniers matchs détaillés (API HenrikDev)
//  - /api/leaderboard : top joueurs d'une région / plateforme
//  La clé reste côté serveur : variable d'environnement HENRIK_API_KEY (Railway → Variables).
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const KEY = process.env.HENRIK_API_KEY || '';
const HENRIK = process.env.HENRIK_BASE || 'https://api.henrikdev.xyz';
const TYPES = { '.webmanifest':'application/manifest+json; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8',
  '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.svg':'image/svg+xml', '.ico':'image/x-icon', '.woff2':'font/woff2' };
const PUBLIC_EXT = new Set(['.html','.css','.png','.jpg','.jpeg','.webp','.svg','.ico','.woff2','.webmanifest']);   // ni .js ni .json : server.js et package.json restent privés
const PUBLIC_FILES = new Set(['sw.js']);                                                      // seule exception .js : le service worker
const GZIP_EXT = new Set(['.html','.css','.svg','.js','.webmanifest']);
const REGIONS = new Set(['eu','na','latam','br','ap','kr']);
const PLATFORMS = new Set(['pc','console']);
const MODES = new Set(['competitive','unrated','swiftplay','spikerush','deathmatch','teamdeathmatch','premier']);

/* ---------- cache et limites ---------- */
const cache = new Map();                 // clé → {t, ttl, data}
function cget(k){ const h = cache.get(k); if(h && Date.now() - h.t < h.ttl) return h.data; if(h) cache.delete(k); return null; }
function cset(k, data, ttl){ cache.set(k, {t:Date.now(), ttl, data}); if(cache.size > 400) cache.delete(cache.keys().next().value); }
const hits = new Map();                  // ip → [timestamps]
function limited(ip, max){
  const now = Date.now(); const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  if(hits.size > 5000) hits.delete(hits.keys().next().value);
  return arr.length > max;
}
// Budget de la clé HenrikDev, lu dans les en-têtes de chaque réponse
const budget = { remaining: null, resetAt: 0 };
function noteBudget(h){
  const rem = parseInt(h.get('x-ratelimit-remaining'), 10), reset = parseInt(h.get('x-ratelimit-reset'), 10);
  if(!isNaN(rem)) budget.remaining = rem;
  if(!isNaN(reset)) budget.resetAt = Date.now() + reset * 1000;
}
function budgetWait(need){
  if(budget.remaining == null || Date.now() > budget.resetAt) return 0;
  return budget.remaining < need ? Math.max(1, Math.ceil((budget.resetAt - Date.now()) / 1000)) : 0;
}

async function henrik(p){
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 20000);
  try{
    const r = await fetch(HENRIK + p, { headers: { 'Authorization': KEY, 'Accept': 'application/json' }, signal: ctrl.signal });
    noteBudget(r.headers);
    let j = null; try { j = await r.json(); } catch {}
    const retry = parseInt(r.headers.get('retry-after') || r.headers.get('x-ratelimit-reset'), 10);
    return { status: r.status, data: j && j.data, retry: isNaN(retry) ? null : retry };
  } catch(e){ return { status: 504, data: null }; }
  finally { clearTimeout(to); }
}
function fail(r){
  if(r.status === 404) return [404, {error:'NOT_FOUND'}];
  if(r.status === 429) return [429, {error:'RATE_LIMIT', retry: r.retry || 60}];
  if(r.status === 401 || r.status === 403) return [503, {error:'NO_KEY'}];
  return [502, {error:'UPSTREAM'}];
}

/* ---------- compactage des matchs (on ne renvoie que ce que le site affiche) ---------- */
const n0 = v => (typeof v === 'number' && isFinite(v)) ? v : 0;
function packMatch(m, mePuuid){
  const md = m.metadata || {};
  const players = Array.isArray(m.players) ? m.players : [];
  const idx = new Map(players.map((p, i) => [p.puuid, i]));
  const I = rp => (rp && idx.has(rp.puuid)) ? idx.get(rp.puuid) : -1;
  const rounds = Array.isArray(m.rounds) ? m.rounds : [];
  return {
    id: md.match_id, map: (md.map && md.map.name) || '?', q: (md.queue && md.queue.id) || '', qn: (md.queue && md.queue.name) || '',
    qt: (md.queue && md.queue.mode_type) || '', start: md.started_at, len: n0(md.game_length_in_ms), season: md.season && md.season.short,
    me: idx.has(mePuuid) ? idx.get(mePuuid) : -1,
    p: players.map(p => { const s = p.stats || {}, d = s.damage || {}, c = p.ability_casts || {};
      return [p.name, p.tag, p.team_id, p.party_id, (p.agent && p.agent.name) || '?', (p.tier && p.tier.id) || 0,
        n0(s.score), n0(s.kills), n0(s.deaths), n0(s.assists), n0(s.headshots), n0(s.bodyshots), n0(s.legshots), n0(d.dealt), n0(d.received),
        n0(c.ability1) + n0(c.ability2) + n0(c.grenade), n0(c.ultimate), n0(p.economy && p.economy.spent && p.economy.spent.overall),
        n0(p.behavior && p.behavior.afk_rounds), (p.customization && p.customization.card) || '']; }),
    t: (Array.isArray(m.teams) ? m.teams : []).map(t => [t.team_id, !!t.won, n0(t.rounds && t.rounds.won), n0(t.rounds && t.rounds.lost)]),
    r: rounds.map(r => [r.winning_team || '', r.winning_team_role || '', r.result || '', r.ceremony || '', I(r.ceremony_player),
      r.plant ? [r.plant.site || '', I(r.plant.player), n0(r.plant.round_time_in_ms)] : null,
      r.defuse ? [I(r.defuse.player), n0(r.defuse.round_time_in_ms)] : null,
      (Array.isArray(r.stats) ? r.stats : []).map(st => { const e = st.economy || {}, ss = st.stats || {};
        const dmg = (Array.isArray(st.damage_events) ? st.damage_events : []).reduce((a, d) => a + n0(d.damage), 0);
        return [I(st.player), n0(ss.kills), n0(ss.score), n0(ss.headshots), n0(ss.bodyshots), n0(ss.legshots), dmg,
          n0(e.loadout_value), n0(e.remaining), (e.weapon && e.weapon.name) || '', (e.armor && e.armor.name) || '']; })]),
    k: (Array.isArray(m.kills) ? m.kills : []).map(k => [n0(k.round), n0(k.time_in_round_in_ms), I(k.killer), I(k.victim),
      (Array.isArray(k.assistants) ? k.assistants : []).map(I).filter(i => i >= 0), (k.weapon && k.weapon.name) || '', (k.weapon && k.weapon.type) || '']),
  };
}
function packMmr(d){
  if(!d) return null;
  const c = d.current || {}, pk = d.peak || {};
  return {
    cur: { tier: (c.tier && c.tier.id) || 0, name: (c.tier && c.tier.name) || '', rr: n0(c.rr), last: n0(c.last_change), elo: n0(c.elo),
      need: n0(c.games_needed_for_rating), shields: n0(c.rank_protection_shields), lb: c.leaderboard_placement ? c.leaderboard_placement.rank : null },
    peak: pk.tier ? { tier: pk.tier.id, name: pk.tier.name, season: pk.season && pk.season.short } : null,
    seasons: (Array.isArray(d.seasonal) ? d.seasonal : []).map(s => ({ s: s.season && s.season.short, w: n0(s.wins), g: n0(s.games),
      tier: (s.end_tier && s.end_tier.id) || 0, name: (s.end_tier && s.end_tier.name) || '', lb: s.leaderboard_placement ? s.leaderboard_placement.rank : null })),
  };
}
function packHistory(d){
  const h = d && Array.isArray(d.history) ? d.history : [];
  return h.slice(0, 40).map(x => ({ d: x.date, map: x.map && x.map.name, tier: (x.tier && x.tier.id) || 0, name: (x.tier && x.tier.name) || '',
    rr: n0(x.rr), last: n0(x.last_change), elo: n0(x.elo), id: x.match_id }));
}

/* ---------- routes API ---------- */
function clean(v, max){ v = String(v || '').trim(); return v && v.length <= max && !/[\/\\?#%]/.test(v) ? v : null; }
async function tracker(q){
  const name = clean(q.get('name'), 16), tag = clean(q.get('tag'), 5);
  const region = String(q.get('region') || 'eu').toLowerCase(), platform = String(q.get('platform') || 'pc').toLowerCase();
  const mode = MODES.has(q.get('mode')) ? q.get('mode') : '';
  if(!name || !tag || !REGIONS.has(region) || !PLATFORMS.has(platform)) return [400, {error:'BAD_REQUEST'}];
  const ck = ['t', name, tag, region, platform, mode].join('|').toLowerCase();
  const hit = cget(ck); if(hit) return [200, hit];
  const wait = budgetWait(14); if(wait) return [429, {error:'RATE_LIMIT', retry: wait}];
  const N = encodeURIComponent(name), T = encodeURIComponent(tag);
  const acc = await henrik(`/valorant/v2/account/${N}/${T}`);
  if(acc.status !== 200 || !acc.data) return fail(acc);
  const [mmr, hist, matches] = await Promise.all([
    henrik(`/valorant/v3/mmr/${region}/${platform}/${N}/${T}`),
    henrik(`/valorant/v2/mmr-history/${region}/${platform}/${N}/${T}`),
    henrik(`/valorant/v4/matches/${region}/${platform}/${N}/${T}?size=10${mode ? '&mode=' + mode : ''}`),
  ]);
  if(matches.status === 429 && mmr.status !== 200) return fail(matches);
  const a = acc.data;
  const data = {
    v: 2, at: new Date().toISOString(),
    account: { name: a.name, tag: a.tag, puuid: a.puuid, level: n0(a.account_level), card: typeof a.card === 'string' ? a.card : (a.card && a.card.id) || null, title: a.title || null },
    mmr: mmr.status === 200 ? packMmr(mmr.data) : null,
    history: hist.status === 200 ? packHistory(hist.data) : [],
    matches: matches.status === 200 && Array.isArray(matches.data) ? matches.data.map(m => packMatch(m, a.puuid)) : [],
    partial: matches.status !== 200 ? (matches.status === 429 ? 'RATE_LIMIT' : 'MATCHES') : null,
  };
  if(!data.partial) cset(ck, data, 3 * 60 * 1000);
  return [200, data];
}
async function leaderboard(q){
  const region = String(q.get('region') || 'eu').toLowerCase(), platform = String(q.get('platform') || 'pc').toLowerCase();
  if(!REGIONS.has(region) || !PLATFORMS.has(platform)) return [400, {error:'BAD_REQUEST'}];
  const ck = ['lb', region, platform].join('|');
  const hit = cget(ck); if(hit) return [200, hit];
  if(budgetWait(2)) return [429, {error:'RATE_LIMIT', retry: budgetWait(2)}];
  const r = await henrik(`/valorant/v3/leaderboard/${region}/${platform}?size=25`);
  if(r.status !== 200 || !r.data) return fail(r);
  const data = { at: r.data.updated_at, players: (r.data.players || []).slice(0, 25).map(p => ({ rank: p.leaderboard_rank, name: p.is_anonymized ? null : p.name,
    tag: p.is_anonymized ? null : p.tag, tier: n0(p.tier), rr: n0(p.rr), wins: n0(p.wins), card: p.card || null })) };
  cset(ck, data, 15 * 60 * 1000);
  return [200, data];
}


/* ---------- Connexion avec le compte Riot (RSO, OAuth2 officiel de Riot) ----------
   Variables Railway : RSO_CLIENT_ID, RSO_CLIENT_SECRET (donnés par Riot), SESSION_SECRET (déjà présent),
   optionnel : RSO_REDIRECT_URI (sinon https://<ton-domaine>/auth/riot/callback), RIOT_API_KEY (clé Production, pour la région).
   Aucun mot de passe ni jeton Riot n'est gardé : seulement un cookie signé avec le Riot ID et le PUUID. */
const crypto = require('crypto');
const RSO = { id: process.env.RSO_CLIENT_ID || '', secret: process.env.RSO_CLIENT_SECRET || '', redirect: process.env.RSO_REDIRECT_URI || '' };
const SECRET = process.env.SESSION_SECRET || '';
const RIOT_AUTH = process.env.RIOT_AUTH_BASE || 'https://auth.riotgames.com';
const RIOT_API = process.env.RIOT_API_BASE || 'https://europe.api.riotgames.com';
const RIOT_KEY = process.env.RIOT_API_KEY || '';
const rsoOn = () => !!(RSO.id && RSO.secret && SECRET.length >= 16);
function cookies(req){ const o = {}; String(req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if(i > 0){ try{ o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }catch{} } }); return o; }
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function seal(obj){ const v = Buffer.from(JSON.stringify(obj)).toString('base64url'); return v + '.' + sign(v); }
function unseal(str){
  if(!str || !SECRET) return null; const [v, sig] = String(str).split('.'); if(!v || !sig) return null;
  const a = Buffer.from(sign(v)), b = Buffer.from(sig); if(a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try{ const o = JSON.parse(Buffer.from(v, 'base64url').toString()); return (o.exp && Date.now() > o.exp) ? null : o; }catch{ return null; }
}
const isHttps = req => (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') || !!req.socket.encrypted;
const cookieStr = (req, name, val, maxAge) => `${name}=${encodeURIComponent(val)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
const redirectUri = req => RSO.redirect || `${isHttps(req) ? 'https' : 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}/auth/riot/callback`;
async function fetchJson(u, opt){
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 15000);
  try{ const r = await fetch(u, Object.assign({signal: ctrl.signal}, opt)); let j = null; try{ j = await r.json(); }catch{} return {status: r.status, data: j}; }
  catch{ return {status: 504, data: null}; } finally{ clearTimeout(to); }
}
function go(res, loc, setCookie){ const h = {'Location': loc, 'Cache-Control': 'no-store'}; if(setCookie) h['Set-Cookie'] = setCookie; res.writeHead(302, h); res.end(); }
async function auth(req, res, url){
  const p = url.pathname;
  if(p === '/auth/riot/login'){
    if(!rsoOn()) return go(res, '/?connexion=indisponible#tracker');
    const state = crypto.randomBytes(18).toString('base64url');
    const q = new URLSearchParams({client_id: RSO.id, redirect_uri: redirectUri(req), response_type: 'code', scope: 'openid', state});
    return go(res, `${RIOT_AUTH}/authorize?${q}`, cookieStr(req, 'cl_state', seal({s: state, exp: Date.now() + 600000}), 600));
  }
  if(p === '/auth/riot/callback'){
    const clear = cookieStr(req, 'cl_state', '', 0), fail = c => go(res, `/?connexion=${c}#tracker`, clear);
    if(!rsoOn()) return fail('indisponible');
    if(url.searchParams.get('error')) return fail('annulee');
    const code = url.searchParams.get('code'), state = url.searchParams.get('state'), st = unseal(cookies(req).cl_state);
    if(!code || !state || !st || st.s !== state) return fail('erreur');
    const tok = await fetchJson(`${RIOT_AUTH}/token`, { method: 'POST',
      headers: {'Authorization': 'Basic ' + Buffer.from(`${RSO.id}:${RSO.secret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({grant_type: 'authorization_code', code, redirect_uri: redirectUri(req)}).toString() });
    if(tok.status !== 200 || !tok.data || !tok.data.access_token) return fail('erreur');
    const me = await fetchJson(`${RIOT_API}/riot/account/v1/accounts/me`, {headers: {'Authorization': 'Bearer ' + tok.data.access_token}});
    if(me.status !== 200 || !me.data || !me.data.puuid) return fail('erreur');
    let region = null;
    if(RIOT_KEY){ const sh = await fetchJson(`${RIOT_API}/riot/account/v1/active-shards/by-game/val/by-puuid/${encodeURIComponent(me.data.puuid)}`, {headers: {'X-Riot-Token': RIOT_KEY}});
      if(sh.status === 200 && sh.data && REGIONS.has(String(sh.data.activeShard).toLowerCase())) region = String(sh.data.activeShard).toLowerCase(); }
    const sess = seal({p: me.data.puuid, n: me.data.gameName, t: me.data.tagLine, r: region, exp: Date.now() + 30 * 864e5});
    return go(res, '/?connexion=ok#tracker', [clear, cookieStr(req, 'cl_sess', sess, 30 * 86400)]);
  }
  if(p === '/api/me'){ const s = unseal(cookies(req).cl_sess); return send(req, res, 200, {rso: rsoOn(), connected: !!s, name: s ? s.n : null, tag: s ? s.t : null, region: s ? s.r : null}); }
  if(p === '/auth/logout'){
    if(req.method !== 'POST') return send(req, res, 405, {error: 'METHOD'});
    res.writeHead(204, {'Set-Cookie': cookieStr(req, 'cl_sess', '', 0), 'Cache-Control': 'no-store'}); return res.end();
  }
  return false;
}

/* ---------- fichiers statiques en mémoire (compressés une fois, rechargés si le fichier change) ---------- */
const files = new Map();
async function staticFile(file){
  let st; try { st = await fs.promises.stat(file); } catch { return null; }
  if (!st.isFile()) return null;
  const hit = files.get(file); if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit;
  const raw = await fs.promises.readFile(file), ext = path.extname(file).toLowerCase();
  const f = { mtime: st.mtimeMs, size: st.size, raw, etag: '"' + crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 16) + '"' };
  if (GZIP_EXT.has(ext) && raw.length > 1024){ f.gz = zlib.gzipSync(raw, {level: 9}); f.br = zlib.brotliCompressSync(raw, {params: {[zlib.constants.BROTLI_PARAM_QUALITY]: 11}}); }
  files.set(file, f); return f;
}

/* ---------- serveur HTTP ---------- */
function send(req, res, code, body, type, extra){
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = Object.assign({'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Accept-Encoding'}, extra || {});
  const ae = req.headers['accept-encoding'] || '';
  if(buf.length > 1024 && (!type || /json|html|css|svg|text|javascript|manifest/.test(type))){
    if(/\bbr\b/.test(ae)){ buf = zlib.brotliCompressSync(buf, {params: {[zlib.constants.BROTLI_PARAM_QUALITY]: 5}}); headers['Content-Encoding'] = 'br'; }
    else if(/\bgzip\b/.test(ae)){ buf = zlib.gzipSync(buf); headers['Content-Encoding'] = 'gzip'; }
  }
  res.writeHead(code, headers); res.end(buf);
}
const API = { '/api/tracker': [tracker, 8], '/api/leaderboard': [leaderboard, 10] };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/status') {                       // diagnostic : ouvre lvtm.lol/api/status dans ton navigateur
      const st = { serveur: 'Clutch Lab OK (node server.js)', tracker_cle_presente: !!KEY, connexion_riot_active: rsoOn() };
      if (KEY) { const t = await henrik('/valorant/v1/version/eu');
        st.tracker_cle_valide = (t.status === 200 || t.status === 404) ? 'oui' : (t.status === 401 || t.status === 403) ? 'non : clé refusée par HenrikDev, vérifie-la' : t.status === 429 ? 'limite atteinte, réessaie dans une minute' : 'HenrikDev ne répond pas (' + t.status + ')';
        if (budget.remaining != null) st.requetes_restantes_cette_minute = budget.remaining; }
      else st.aide = "Ajoute la variable HENRIK_API_KEY dans Railway (onglet Variables) puis redéploie.";
      return send(req, res, 200, JSON.stringify(st, null, 2), 'application/json; charset=utf-8');
    }
    if (url.pathname.startsWith('/auth/') || url.pathname === '/api/me') { const r = await auth(req, res, url); if (r !== false) return; return send(req, res, 404, {error:'NOT_FOUND'}); }
    const api = API[url.pathname];
    if (api) {
      if (!KEY) return send(req, res, 503, {error:'NO_KEY'});
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      if (limited(ip + url.pathname, api[1])) return send(req, res, 429, {error:'RATE_LIMIT', retry: 60});
      const [code, body] = await api[0](url.searchParams);
      return send(req, res, code, body);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, 'Méthode non autorisée', 'text/plain; charset=utf-8');
    let p; try { p = decodeURIComponent(url.pathname); } catch { return send(req, res, 400, 'Requête invalide', 'text/plain; charset=utf-8'); }
    if (p === '/' || p === '') p = '/index.html';
    const file = path.normalize(path.join(ROOT, p));
    const ext = path.extname(file).toLowerCase();
    const rel = path.relative(ROOT, file);
    if (!file.startsWith(ROOT + path.sep) || !(PUBLIC_EXT.has(ext) || PUBLIC_FILES.has(rel)) || /(^|[\/\\])\./.test(rel)) return send(req, res, 404, 'Introuvable', 'text/plain; charset=utf-8');
    const f = await staticFile(file);
    if (!f) return send(req, res, 404, 'Introuvable', 'text/plain; charset=utf-8');
    const ae = req.headers['accept-encoding'] || '';
    const enc = f.br && /\bbr\b/.test(ae) ? 'br' : f.gz && /\bgzip\b/.test(ae) ? 'gzip' : null;
    const h = {'Content-Type': TYPES[ext], 'Cache-Control': (ext === '.html' || rel === 'sw.js' || ext === '.webmanifest') ? 'no-cache' : 'public, max-age=86400',
      'ETag': f.etag + (enc ? '-' + enc : ''), 'Vary': 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff'};
    if (rel === 'sw.js') h['Service-Worker-Allowed'] = '/';
    if (req.headers['if-none-match'] === h.ETag) { res.writeHead(304, h); return res.end(); }
    if (enc) h['Content-Encoding'] = enc;
    res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : (enc === 'br' ? f.br : enc === 'gzip' ? f.gz : f.raw));
  } catch (e) {
    send(req, res, 500, {error:'SERVER'});
  }
});
if (require.main === module) server.listen(PORT, '0.0.0.0', () => console.log(`Clutch Lab en ligne sur le port ${PORT}${KEY ? '' : ' (tracker inactif : HENRIK_API_KEY manquante)'}${rsoOn() ? ' · connexion Riot active' : ' · connexion Riot inactive (RSO_CLIENT_ID / RSO_CLIENT_SECRET / SESSION_SECRET)'}`));

module.exports = { packMatch, packMmr, packHistory };
