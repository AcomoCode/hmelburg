/* Cloudflare Worker: Web Push-напоминания о бронях (за 2 часа и за 30 минут)
 * и общая синхронизация данных зала между устройствами.
 * Без сторонних push-сервисов: свой VAPID-ключ (P-256), шифрование RFC 8291 (aes128gcm).
 *
 * Хранилище:
 *   PUSH_KV  (KV)   — подписки устройств и их привязка к залу (key: index, dev:<sid>);
 *   HALL_ROOM (DO)  — Durable Object каждого зала (сильная консистентность): документ зала
 *                     (брони, слоты, официанты, схема) в state.storage под ключом "doc".
 *   Код зала на сервере не хранится: id зала = sha256("hmelburg-hall:" + нормализованный код).
 * Запуск по крону раз в минуту — напоминания по общим (hall) или локальным броням.
 *
 * Секреты/переменные окружения:
 *   VAPID_PRIVATE_JWK — приватный JWK P-256 (JSON-строка)
 *   VAPID_PUBLIC_KEY  — публичный ключ (base64url, 65 байт, 04||X||Y)
 *   VAPID_SUBJECT     — mailto:... или https://...
 *   HALL_ROOM         — binding Durable Object (класс HallRoom)
 *
 * API:
 *   POST /hall/sync { key, sinceRev, create?, changes?, deletes?, planChanged?, planLayout?, tz? }
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

const HALL_COLS = ['bookings', 'expired', 'walkins', 'waiters', 'assigns'];

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, CORS)
  });
}

/* ---------- base64url / байты ---------- */
function b64uEncode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function utf8(s) { return new TextEncoder().encode(s); }
function concat() {
  let len = 0;
  for (let i = 0; i < arguments.length; i++) len += arguments[i].length;
  const out = new Uint8Array(len);
  let off = 0;
  for (let i = 0; i < arguments.length; i++) { out.set(arguments[i], off); off += arguments[i].length; }
  return out;
}
function randomSid() {
  return b64uEncode(crypto.getRandomValues(new Uint8Array(18)));
}

/* ---------- HKDF (WebCrypto) ---------- */
async function hkdf(ikm, salt, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt, info: info },
    key,
    bytes * 8
  );
  return new Uint8Array(bits);
}

/* ---------- VAPID (JWT ES256) ---------- */
async function vapidAuthHeader(endpoint, env) {
  const aud = new URL(endpoint).origin;
  const header = b64uEncode(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64uEncode(utf8(JSON.stringify({
    aud: aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'https://acomocode.github.io/hmelburg/'
  })));
  const signingInput = header + '.' + payload;
  const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(signingInput));
  const jwt = signingInput + '.' + b64uEncode(sig);
  return 'vapid t=' + jwt + ', k=' + env.VAPID_PUBLIC_KEY;
}

/* ---------- Шифрование payload по RFC 8291 (aes128gcm) ---------- */
async function encryptPayload(subscription, payloadStr) {
  const uaPub = b64uDecode(subscription.keys.p256dh);
  const authSecret = b64uDecode(subscription.keys.auth);
  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  /* RFC 8291: IKM = HKDF(salt=auth_secret, IKM=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub) */
  const keyInfo = concat(utf8('WebPush: info\0'), uaPub, asPubRaw);
  const ikm = await hkdf(shared, authSecret, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, utf8('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const plaintext = concat(utf8(payloadStr), new Uint8Array([2])); /* 0x02 — маркер последней записи */
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, plaintext));

  const rs = 4096;
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs, false);
  header[20] = 65;
  header.set(asPubRaw, 21);
  return concat(header, ct);
}

async function sendPush(subscription, payloadObj, env) {
  try {
    const body = await encryptPayload(subscription, JSON.stringify(payloadObj));
    const auth = await vapidAuthHeader(subscription.endpoint, env);
    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        'Authorization': auth,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        'TTL': '1800',
        'Urgency': 'high'
      },
      body: body
    });
    return { ok: res.status >= 200 && res.status < 300, status: res.status };
  } catch (e) {
    return { ok: false, status: 0, error: String(e && e.message || e).slice(0, 200) };
  }
}

/* ---------- Валидация ---------- */
function validSubscription(s) {
  if (!s || typeof s !== 'object') return false;
  if (typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint)) return false;
  if (!s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return false;
  if (s.endpoint.length > 1000 || s.keys.p256dh.length > 200 || s.keys.auth.length > 100) return false;
  return true;
}
function sanitizeBookings(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length && out.length < 200; i++) {
    const b = list[i] || {};
    const ts = Number(b.ts);
    if (!b.id || !Number.isFinite(ts)) continue;
    out.push({
      id: String(b.id).slice(0, 80),
      table: Number(b.table) || 0,
      name: String(b.name == null ? '' : b.name).slice(0, 80),
      phone: String(b.phone == null ? '' : b.phone).slice(0, 40),
      people: Number(b.people) || 0,
      time: String(b.time == null ? '' : b.time).slice(0, 10),
      date: String(b.date == null ? '' : b.date).slice(0, 10),
      ts: ts
    });
  }
  return out;
}

/* ---------- KV: подписки устройств ---------- */
async function getIndex(env) {
  try {
    const raw = await env.PUSH_KV.get('index');
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter(function (x) { return typeof x === 'string'; }) : [];
  } catch (e) { return []; }
}
async function putIndex(env, arr) {
  const uniq = [];
  arr.forEach(function (x) { if (uniq.indexOf(x) < 0) uniq.push(x); });
  if (uniq.length) await env.PUSH_KV.put('index', JSON.stringify(uniq));
  else await env.PUSH_KV.delete('index');
}
async function removeDevice(env, sid) {
  await env.PUSH_KV.delete('dev:' + sid);
  const idx = await getIndex(env);
  const next = idx.filter(function (x) { return x !== sid; });
  if (next.length !== idx.length) await putIndex(env, next);
}

/* ---------- Код зала и данные зала (Durable Object) ---------- */
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', utf8(str));
  const b = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
}
/* Нормализует код синхронизации: только заглавные латинские буквы/цифры, 16..40 символов */
function normKey(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length < 16 || s.length > 40) return '';
  return s;
}
async function hallIdFor(rawKey) {
  const k = normKey(rawKey);
  if (!k) return '';
  return (await sha256Hex('hmelburg-hall:' + k)).slice(0, 40);
}
function emptyHallData() {
  return { bookings: {}, expired: {}, walkins: {}, waiters: {}, assigns: {}, plan: null };
}
function cleanRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const id = typeof r.id === 'string' ? r.id.slice(0, 100) : '';
  if (!id) return null;
  const out = { id: id };
  const keys = Object.keys(r);
  let count = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === 'id' || k === 'updatedAt' || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (++count > 40) break;
    const v = r[k];
    if (typeof v === 'string') out[k] = v.slice(0, 500);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}
function cleanLayout(l) {
  if (!l || typeof l !== 'object' || Array.isArray(l)) return {};
  const out = {};
  const keys = Object.keys(l);
  let n = 0;
  for (let i = 0; i < keys.length && n < 60; i++) {
    const k = keys[i];
    if (!/^\d{1,4}$/.test(k)) continue;
    const v = l[k];
    if (v && typeof v === 'object' && Number.isFinite(v.x) && Number.isFinite(v.y)) {
      out[k] = { x: Math.round(v.x), y: Math.round(v.y) };
      n++;
    }
  }
  return out;
}
function normalizeHallDoc(d) {
  const doc = d && typeof d === 'object' ? d : {};
  const data = emptyHallData();
  if (doc.data && typeof doc.data === 'object') {
    for (let i = 0; i < HALL_COLS.length; i++) {
      const c = HALL_COLS[i];
      const m = doc.data[c];
      if (m && typeof m === 'object' && !Array.isArray(m)) {
        const clean = {};
        const keys = Object.keys(m);
        for (let j = 0; j < keys.length && j < 2000; j++) {
          const rec = cleanRecord(m[keys[j]]);
          if (rec) clean[rec.id] = Object.assign({}, rec, { updatedAt: Number(m[keys[j]].updatedAt) || 0 });
        }
        data[c] = clean;
      }
    }
    if (doc.data.plan && typeof doc.data.plan === 'object' && !Array.isArray(doc.data.plan)) {
      data.plan = cleanLayout(doc.data.plan);
    }
  }
  return {
    rev: Number(doc.rev) || 0,
    createdAt: Number(doc.createdAt) || 0,
    updatedAt: Number(doc.updatedAt) || 0,
    tz: Number(doc.tz) || 0,
    data: data
  };
}
function hallResponseData(doc) {
  const out = {};
  for (let i = 0; i < HALL_COLS.length; i++) {
    const c = HALL_COLS[i];
    const m = doc.data[c] || {};
    out[c] = Object.keys(m).map(function (k) { return m[k]; });
  }
  out.plan = doc.data.plan && typeof doc.data.plan === 'object' ? doc.data.plan : null;
  return out;
}
async function getHall(env, hid) {
  try {
    if (!env.HALL_ROOM) return null;
    const stub = env.HALL_ROOM.get(env.HALL_ROOM.idFromName(hid));
    const res = await stub.fetch('https://hall.internal/get');
    if (!res.ok) return null;
    const j = await res.json();
    return j && j.doc ? normalizeHallDoc(j.doc) : null;
  } catch (e) { return null; }
}

/* Durable Object одного зала: строго последовательные чтение/слияние/запись документа */
export class HallRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/get') {
      const doc = await this.state.storage.get('doc');
      if (!doc) return json({ ok: false, notFound: true }, 404);
      return json({ ok: true, doc: doc });
    }

    if (url.pathname !== '/sync' || request.method !== 'POST') {
      return json({ error: 'not_found' }, 404);
    }

    let body;
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad_body' }, 400); }
    if (!body || typeof body !== 'object') return json({ ok: false, error: 'bad_body' }, 400);

    const stored = await this.state.storage.get('doc');
    let doc = stored ? normalizeHallDoc(stored) : null;
    const now = Date.now();
    let created = false;
    if (!doc) {
      if (body.create !== true) return json({ ok: false, notFound: true }, 404);
      doc = { rev: 0, createdAt: now, updatedAt: now, tz: 0, data: emptyHallData() };
      created = true;
    }

    let changed = created;
    const tz = Number(body.tz);
    if (Number.isFinite(tz)) {
      const cl = Math.max(-840, Math.min(840, Math.round(tz)));
      if (cl !== doc.tz) { doc.tz = cl; if (!created) changed = true; }
    }

    /* удаления: { deletes: { bookings: [id...], ... } } */
    const dels = body.deletes && typeof body.deletes === 'object' ? body.deletes : null;
    if (dels) {
      for (let ci = 0; ci < HALL_COLS.length; ci++) {
        const c = HALL_COLS[ci];
        const arr = dels[c];
        if (!Array.isArray(arr)) continue;
        for (let i = 0; i < arr.length && i < 500; i++) {
          const id = typeof arr[i] === 'string' ? arr[i].slice(0, 100) : '';
          if (id && Object.prototype.hasOwnProperty.call(doc.data[c], id)) {
            delete doc.data[c][id];
            changed = true;
          }
        }
      }
    }

    /* записи: { changes: { bookings: [rec...], ... } } — последняя пришедшая на сервер версия побеждает */
    const chs = body.changes && typeof body.changes === 'object' ? body.changes : null;
    if (chs) {
      for (let ci = 0; ci < HALL_COLS.length; ci++) {
        const c = HALL_COLS[ci];
        const arr = chs[c];
        if (!Array.isArray(arr)) continue;
        for (let i = 0; i < arr.length && i < 500; i++) {
          const rec = cleanRecord(arr[i]);
          if (!rec) continue;
          rec.updatedAt = now;
          doc.data[c][rec.id] = rec;
          changed = true;
        }
      }
    }

    /* схема зала (единый объект, последняя запись побеждает) */
    if (body.planChanged === true && body.planLayout && typeof body.planLayout === 'object' && !Array.isArray(body.planLayout)) {
      doc.data.plan = cleanLayout(body.planLayout);
      changed = true;
    }

    if (changed) {
      doc.rev = (Number(doc.rev) || 0) + 1;
      doc.updatedAt = now;
      await this.state.storage.put('doc', doc);
    }

    if (!created && !changed && Number(body.sinceRev) === doc.rev) {
      return json({ ok: true, rev: doc.rev, unchanged: true });
    }
    return json({ ok: true, rev: doc.rev, updatedAt: doc.updatedAt, tz: doc.tz, data: hallResponseData(doc) });
  }
}

async function handleHallSync(body, env) {
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'bad_body' }, 400);
  const hid = await hallIdFor(body.key);
  if (!hid) return json({ ok: false, error: 'bad_key' }, 400);
  if (!env.HALL_ROOM) return json({ ok: false, error: 'no_hall_binding' }, 500);
  const stub = env.HALL_ROOM.get(env.HALL_ROOM.idFromName(hid));
  const res = await stub.fetch('https://hall.internal/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  return new Response(text, {
    status: res.status,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, CORS)
  });
}

/* ---------- Логика напоминаний ---------- */
const MIN = 60000;
function bookingTs(b, tz) {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b && b.date || ''));
  const tm = /^(\d{1,2}):(\d{2})$/.exec(String(b && b.time || ''));
  if (!dm || !tm) return NaN;
  return Date.UTC(+dm[1], +dm[2] - 1, +dm[3], +tm[1], +tm[2], 0) - (Number(tz) || 0) * MIN;
}
function buildMessages(dev) {
  const now = Date.now();
  const notified = dev.notified || {};
  const out = [];
  (dev.bookings || []).forEach(function (b) {
    const diff = b.ts - now;
    if (diff <= 0 || diff > 120 * MIN) return; /* напоминаем только в пределах 2 часов до брони */
    const mins = diff / MIN;
    const who = (b.name ? b.name + ', ' : '') + 'ждём в ' + b.time + ' · ' + b.people + ' чел.' + (b.phone ? ' · ' + b.phone : '');
    const k30 = b.id + ':' + b.ts + ':30';
    const k120 = b.id + ':' + b.ts + ':120';
    if (mins <= 30) {
      if (!notified[k30]) {
        out.push({
          key: k30, extraKeys: [k120],
          title: 'Стол ' + b.table + ' · бронь через ' + Math.max(1, Math.round(mins)) + ' мин.',
          body: who, tag: 'b-' + b.id + '-30'
        });
      }
    } else if (!notified[k120]) {
      out.push({
        key: k120, extraKeys: [],
        title: 'Стол ' + b.table + ' · бронь ' + (mins >= 105 ? 'через 2 часа' : 'через ' + Math.round(mins) + ' мин.'),
        body: who, tag: 'b-' + b.id + '-120'
      });
    }
  });
  return out;
}

/* Брони для напоминаний: из общего зала (если устройство привязано к залу) или локальные */
async function deviceBookings(dev, env, hallCache) {
  if (!dev.hall) return dev.bookings || [];
  let hd;
  if (hallCache && Object.prototype.hasOwnProperty.call(hallCache, dev.hall)) hd = hallCache[dev.hall];
  else {
    hd = await getHall(env, dev.hall);
    if (hallCache) hallCache[dev.hall] = hd;
  }
  if (!hd) return [];
  const out = [];
  const m = hd.data.bookings || {};
  Object.keys(m).forEach(function (k) {
    const b = m[k];
    if (!b || b.seated || b.archived) return;
    const ts = bookingTs(b, hd.tz);
    if (!Number.isFinite(ts)) return;
    out.push({
      id: b.id, table: b.table, name: b.name, phone: b.phone, people: b.people,
      time: b.time, date: b.date, ts: ts
    });
  });
  return out;
}

async function checkDevice(sid, env, hallCache) {
  const raw = await env.PUSH_KV.get('dev:' + sid);
  if (!raw) return { ok: false, gone: true };
  let dev;
  try { dev = JSON.parse(raw); } catch (e) { return { ok: false }; }
  if (!dev || !dev.subscription) return { ok: false };

  const now = Date.now();
  const list = await deviceBookings(dev, env, hallCache);
  const msgs = buildMessages({ bookings: list, notified: dev.notified || {} });
  const notified = dev.notified || {};
  let changed = false, sent = 0, dead = false;

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const res = await sendPush(dev.subscription, { title: m.title, body: m.body, tag: m.tag, url: './index.html' }, env);
    if (res.status === 404 || res.status === 410) { dead = true; break; }
    if (res.ok) {
      notified[m.key] = now;
      (m.extraKeys || []).forEach(function (k) { notified[k] = now; });
      changed = true;
      sent++;
    }
  }

  if (dead) {
    await removeDevice(env, sid);
    return { ok: false, gone: true };
  }

  /* чистим старые отметки об отправке */
  Object.keys(notified).forEach(function (k) {
    if (now - notified[k] > 3 * 24 * 3600 * 1000) { delete notified[k]; changed = true; }
  });

  if (changed) {
    dev.notified = notified;
    dev.updatedAt = now;
    await env.PUSH_KV.put('dev:' + sid, JSON.stringify(dev));
  }
  return { ok: true, sent: sent };
}

async function runAll(env) {
  const idx = await getIndex(env);
  const hallCache = {};
  for (let i = 0; i < idx.length; i++) {
    try { await checkDevice(idx[i], env, hallCache); } catch (e) {}
  }
}

/* ---------- HTTP API ---------- */
async function handleSubscribe(body, env) {
  const sub = body && body.subscription;
  if (!validSubscription(sub)) return json({ error: 'bad_subscription' }, 400);
  const clean = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
  if (sub.expirationTime != null) clean.expirationTime = sub.expirationTime;

  /* убираем старые подписки с тем же endpoint (например, после переустановки/переподписки) */
  const idx = await getIndex(env);
  const next = [];
  for (let i = 0; i < idx.length; i++) {
    const sid = idx[i];
    const raw = await env.PUSH_KV.get('dev:' + sid);
    let same = false;
    if (raw) {
      try {
        const d = JSON.parse(raw);
        same = d && d.subscription && d.subscription.endpoint === clean.endpoint;
      } catch (e) {}
    }
    if (same) await env.PUSH_KV.delete('dev:' + sid);
    else if (raw) next.push(sid);
  }

  const sid = randomSid();
  const dev = { subscription: clean, bookings: [], notified: {}, createdAt: Date.now(), updatedAt: Date.now() };
  await env.PUSH_KV.put('dev:' + sid, JSON.stringify(dev));
  next.push(sid);
  await putIndex(env, next);
  return json({ ok: true, sid: sid });
}

async function handleSync(body, env) {
  const sid = typeof (body && body.sid) === 'string' ? body.sid : '';
  if (!sid || sid.length > 100) return json({ error: 'bad_sid' }, 400);
  const key = 'dev:' + sid;
  const raw = await env.PUSH_KV.get(key);
  if (!raw) return json({ ok: false, gone: true }, 404);
  let dev;
  try { dev = JSON.parse(raw); } catch (e) { return json({ ok: false, gone: true }, 404); }
  dev.bookings = sanitizeBookings(body.bookings);
  /* если устройство в общем зале — напоминания считаются по общим броням */
  if (body.key) {
    const hid = await hallIdFor(body.key);
    if (hid) dev.hall = hid;
  } else {
    delete dev.hall;
  }
  dev.updatedAt = Date.now();
  await env.PUSH_KV.put(key, JSON.stringify(dev));
  const r = await checkDevice(sid, env);
  if (r.gone) return json({ ok: false, gone: true }, 404);
  return json({ ok: true, sent: r.sent || 0 });
}

async function handleUnsubscribe(body, env) {
  const sid = typeof (body && body.sid) === 'string' ? body.sid : '';
  if (sid) await removeDevice(env, sid);
  return json({ ok: true });
}

async function handleTest(body, env) {
  const sid = typeof (body && body.sid) === 'string' ? body.sid : '';
  if (!sid) return json({ error: 'bad_sid' }, 400);
  const raw = await env.PUSH_KV.get('dev:' + sid);
  if (!raw) return json({ ok: false, gone: true }, 404);
  let dev;
  try { dev = JSON.parse(raw); } catch (e) { return json({ ok: false, gone: true }, 404); }
  const res = await sendPush(dev.subscription, {
    title: 'Уведомления включены',
    body: 'Напомним о брони за 2 часа и за 30 минут, даже если приложение закрыто.',
    tag: 'hmelburg-test',
    url: './index.html'
  }, env);
  if (res.status === 404 || res.status === 410) {
    await removeDevice(env, sid);
    return json({ ok: false, gone: true }, 404);
  }
  return json({ ok: res.ok, status: res.status });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ ok: true, service: 'hmelburg-push', time: Date.now() });
    }
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    let body;
    try {
      const text = await request.text();
      if (text.length > 500000) return json({ error: 'too_large' }, 413);
      body = JSON.parse(text || '{}');
    } catch (e) { return json({ error: 'bad_json' }, 400); }

    try {
      if (url.pathname === '/subscribe') return await handleSubscribe(body, env);
      if (url.pathname === '/sync') return await handleSync(body, env);
      if (url.pathname === '/unsubscribe') return await handleUnsubscribe(body, env);
      if (url.pathname === '/test') return await handleTest(body, env);
      if (url.pathname === '/hall/sync') return await handleHallSync(body, env);
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      return json({ error: 'internal', message: String(e && e.message || e).slice(0, 200) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAll(env));
  }
};
