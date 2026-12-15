'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8081;
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_PASSWORD = 'popwords-admin-6Fq2';
const SB_URL = process.env.SUPABASE_URL || '';
const SB_KEY = process.env.SUPABASE_ANON_KEY || '';

const MAX_TERM = 24;
const MAX_NOTE = 80;
const SEED_OWNER = 'seed';

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

async function sb(method, table, opts) {
  opts = opts || {};
  const url = `${SB_URL}/rest/v1/${table}${opts.query || ''}`;
  const headers = {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json',
  };
  if (opts.prefer) headers.Prefer = opts.prefer;
  const res = await fetch(url, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const err = new Error('supabase error');
    err.status = res.status;
    err.detail = data;
    throw err;
  }
  return data;
}

async function listWords() {
  return sb('GET', 'words', { query: '?select=id,term,note,created_by,created_at,hidden&order=created_at.desc' });
}

async function listVotes() {
  return sb('GET', 'votes', { query: '?select=word_id,voter_id' });
}

async function isBanned(voterId) {
  if (!voterId) return false;
  const rows = await sb('GET', 'banned_voters', {
    query: `?select=voter_id&voter_id=eq.${encodeURIComponent(voterId)}`,
  });
  return Array.isArray(rows) && rows.length > 0;
}

async function getWordsPayload(voterId, isAdmin) {
  const [words, votes] = await Promise.all([listWords(), listVotes()]);
  const counts = new Map();
  const voters = new Map();
  for (const v of votes || []) {
    counts.set(v.word_id, (counts.get(v.word_id) || 0) + 1);
    if (!voters.has(v.word_id)) voters.set(v.word_id, new Set());
    voters.get(v.word_id).add(v.voter_id);
  }
  const visible = (words || []).filter((w) => isAdmin || !w.hidden);
  return {
    words: visible.map((w) => ({
      id: w.id,
      term: w.term,
      note: w.note,
      createdAt: w.created_at,
      hidden: w.hidden,
      mine: !!voterId && w.created_by === voterId,
      votes: counts.get(w.id) || 0,
      voted: voterId ? (voters.get(w.id) || new Set()).has(voterId) : false,
    })),
  };
}

function sanitizeTerm(term) {
  if (typeof term !== 'string') return { error: '请填写流行词' };
  const t = term.trim().replace(/\s+/g, ' ');
  if (!t) return { error: '请填写流行词' };
  if (t.length > MAX_TERM) return { error: `流行词最长 ${MAX_TERM} 个字符` };
  return { value: t };
}

function sanitizeNote(note) {
  if (note === undefined || note === null) return { value: null };
  if (typeof note !== 'string') return { error: '备注格式不正确' };
  const t = note.trim();
  if (!t) return { value: null };
  if (t.length > MAX_NOTE) return { error: `备注最长 ${MAX_NOTE} 个字符` };
  return { value: t };
}

const routes = [];

function route(method, pattern, handler) {
  routes.push({ method, pattern, handler });
}

route('GET', /^\/api\/words$/, async (req, res) => {
  const voterId = String(req.headers['x-voter-id'] || '').slice(0, 64);
  const isAdmin = req.headers['x-admin-key'] === ADMIN_PASSWORD;
  json(res, 200, await getWordsPayload(voterId, isAdmin));
});

route('POST', /^\/api\/words$/, async (req, res) => {
  const voterId = String(req.headers['x-voter-id'] || '').slice(0, 64);
  if (!voterId) return json(res, 400, { error: '缺少访客标识' });
  if (await isBanned(voterId)) return json(res, 403, { error: '该账号已被禁言' });
  const body = await readBody(req);
  const term = sanitizeTerm(body.term);
  if (term.error) return json(res, 400, { error: term.error });
  const note = sanitizeNote(body.note);
  if (note.error) return json(res, 400, { error: note.error });

  const existing = await listWords();
  const lower = term.value.toLowerCase();
  if ((existing || []).some((w) => w.term.toLowerCase() === lower)) {
    return json(res, 409, { error: '这个词已经在榜上了' });
  }
  const created = await sb('POST', 'words', {
    query: '?select=id,term,note,created_at',
    prefer: 'return=representation',
    body: { term: term.value, note: note.value, created_by: voterId },
  });
  json(res, 200, { word: created && created[0] });
});

route('POST', /^\/api\/vote$/, async (req, res) => {
  const voterId = String(req.headers['x-voter-id'] || '').slice(0, 64);
  if (!voterId) return json(res, 400, { error: '缺少访客标识' });
  if (await isBanned(voterId)) return json(res, 403, { error: '该账号已被禁言' });
  const body = await readBody(req);
  const wordId = Number(body.wordId);
  if (!Number.isInteger(wordId) || wordId <= 0) return json(res, 400, { error: '参数不正确' });
  await sb('POST', 'votes', {
    prefer: 'resolution=ignore-duplicates',
    body: { word_id: wordId, voter_id: voterId },
  });
  json(res, 200, { ok: true });
});

route('POST', /^\/api\/unvote$/, async (req, res) => {
  const voterId = String(req.headers['x-voter-id'] || '').slice(0, 64);
  if (!voterId) return json(res, 400, { error: '缺少访客标识' });
  const body = await readBody(req);
  const wordId = Number(body.wordId);
  if (!Number.isInteger(wordId) || wordId <= 0) return json(res, 400, { error: '参数不正确' });
  await sb('DELETE', 'votes', {
    query: `?word_id=eq.${wordId}&voter_id=eq.${encodeURIComponent(voterId)}`,
  });
  json(res, 200, { ok: true });
});

route('DELETE', /^\/api\/words\/(\d+)$/, async (req, res, params) => {
  const voterId = String(req.headers['x-voter-id'] || '').slice(0, 64);
  const isAdmin = req.headers['x-admin-key'] === ADMIN_PASSWORD;
  const wordId = Number(params[1]);
  const rows = await sb('GET', 'words', { query: `?select=id,term,created_by&id=eq.${wordId}` });
  const word = rows && rows[0];
  if (!word) return json(res, 404, { error: '词条不存在' });
  if (!isAdmin && word.created_by !== voterId) {
    return json(res, 403, { error: '只能删除自己发布的词' });
  }
  await sb('DELETE', 'votes', { query: `?word_id=eq.${wordId}` });
  await sb('DELETE', 'words', { query: `?id=eq.${wordId}` });
  json(res, 200, { ok: true });
});

route('POST', /^\/api\/admin\/login$/, async (req, res) => {
  const body = await readBody(req);
  if (body.password !== ADMIN_PASSWORD) return json(res, 401, { error: '密码不对' });
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/admin\/accounts$/, async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_PASSWORD) return json(res, 401, { error: '需要管理员权限' });
  const [words, votes, banned] = await Promise.all([
    sb('GET', 'words', { query: '?select=term,created_by,hidden&order=created_at.desc' }),
    sb('GET', 'votes', { query: '?select=voter_id' }),
    sb('GET', 'banned_voters', { query: '?select=voter_id' }),
  ]);
  const map = new Map();
  function acct(id) {
    if (!map.has(id)) {
      map.set(id, { voterId: id, wordsCount: 0, votesCount: 0, terms: [], banned: false });
    }
    return map.get(id);
  }
  for (const w of words || []) {
    if (!w.created_by || w.created_by === SEED_OWNER) continue;
    const a = acct(w.created_by);
    a.wordsCount += 1;
    if (a.terms.length < 6 && w.term) a.terms.push(w.term);
  }
  for (const v of votes || []) {
    if (!v.voter_id) continue;
    acct(v.voter_id).votesCount += 1;
  }
  for (const b of banned || []) {
    if (b.voter_id) acct(b.voter_id).banned = true;
  }
  const accounts = Array.from(map.values()).sort((a, b) => {
    if (a.banned !== b.banned) return a.banned ? -1 : 1;
    return b.wordsCount - a.wordsCount || b.votesCount - a.votesCount;
  });
  json(res, 200, { accounts });
});

route('POST', /^\/api\/admin\/ban$/, async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_PASSWORD) return json(res, 401, { error: '需要管理员权限' });
  const body = await readBody(req);
  const voterId = typeof body.voterId === 'string' ? body.voterId.trim().slice(0, 64) : '';
  if (!voterId || voterId === SEED_OWNER) return json(res, 400, { error: '账号不正确' });
  await sb('POST', 'banned_voters', {
    prefer: 'resolution=ignore-duplicates',
    body: { voter_id: voterId },
  });
  json(res, 200, { ok: true });
});

route('POST', /^\/api\/admin\/unban$/, async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_PASSWORD) return json(res, 401, { error: '需要管理员权限' });
  const body = await readBody(req);
  const voterId = typeof body.voterId === 'string' ? body.voterId.trim().slice(0, 64) : '';
  if (!voterId) return json(res, 400, { error: '账号不正确' });
  await sb('DELETE', 'banned_voters', { query: `?voter_id=eq.${encodeURIComponent(voterId)}` });
  json(res, 200, { ok: true });
});

route('PATCH', /^\/api\/admin\/words\/(\d+)$/, async (req, res, params) => {
  if (req.headers['x-admin-key'] !== ADMIN_PASSWORD) return json(res, 401, { error: '需要管理员权限' });
  const wordId = Number(params[1]);
  const body = await readBody(req);
  const patch = {};
  if (body.term !== undefined) {
    const term = sanitizeTerm(body.term);
    if (term.error) return json(res, 400, { error: term.error });
    patch.term = term.value;
  }
  if (body.note !== undefined) {
    const note = sanitizeNote(body.note);
    if (note.error) return json(res, 400, { error: note.error });
    patch.note = note.value;
  }
  if (body.hidden !== undefined) {
    if (typeof body.hidden !== 'boolean') return json(res, 400, { error: '参数不正确' });
    patch.hidden = body.hidden;
  }
  if (!Object.keys(patch).length) return json(res, 400, { error: '没有要修改的内容' });
  await sb('PATCH', 'words', { query: `?id=eq.${wordId}`, body: patch });
  json(res, 200, { ok: true });
});

route('DELETE', /^\/api\/admin\/words\/(\d+)$/, async (req, res, params) => {
  if (req.headers['x-admin-key'] !== ADMIN_PASSWORD) return json(res, 401, { error: '需要管理员权限' });
  const wordId = Number(params[1]);
  await sb('DELETE', 'votes', { query: `?word_id=eq.${wordId}` });
  await sb('DELETE', 'words', { query: `?id=eq.${wordId}` });
  json(res, 200, { ok: true });
});

const INDEX_PATH = path.join(__dirname, 'index.html');

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
      const html = fs.readFileSync(INDEX_PATH);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    for (const r of routes) {
      if (req.method !== r.method) continue;
      const m = req.url.split('?')[0].match(r.pattern);
      if (m) return await r.handler(req, res, m);
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    const status = e && e.status ? 502 : 500;
    json(res, status, { error: '服务器开小差了，稍后再试' });
  }
});

server.listen(Number(PORT), HOST, () => {
  console.log(`popword-vote listening on ${HOST}:${PORT}`);
});
