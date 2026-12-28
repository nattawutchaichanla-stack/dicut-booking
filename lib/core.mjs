// DI-CUT booking backend — shared logic for /api/app, /api/line and /api/tick.
// Same request/response format as the earlier Apps Script version, so the app talks to either.
import crypto from 'node:crypto';
import webpush from 'web-push';

const TZ = 'Asia/Bangkok';
export const VERSION = 2;
const STATUS_TH = { claim: 'รอช่างยืนยันสลิป', confirmed: 'รอตัด', inprogress: 'กำลังตัด', done: 'ตัดเสร็จ', noshow: 'ไม่มา', cancelled: 'ยกเลิก' };
const PUBLIC_FIELDS = ['id', 'date', 'start', 'dur', 'barberId', 'status', 'serviceId', 'services', 'accepted', 'updatedAt'];
const C = { blue: '#0B3A9E', green: '#14975A', orange: '#C2610C', red: '#DC2F2F', gray: '#5F6B85' };

export function createCore({ db, env = {}, fetchImpl = fetch, now = () => Date.now(), log = (...a) => console.log(...a), pushImpl = (sub, payload, opts) => webpush.sendNotification(sub, payload, opts) }) {
  /* ---------- helpers ---------- */
  const parts = d => {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date(d));
    const g = t => p.find(x => x.type === t).value; return { y: g('year'), m: g('month'), d: g('day'), h: +g('hour'), mi: +g('minute'), wd: g('weekday') };
  };
  const todayKey = (t = now()) => { const p = parts(t); return `${p.y}-${p.m}-${p.d}`; };
  const nowMin = (t = now()) => { const p = parts(t); return p.h * 60 + p.mi; };
  const fmt = m => { m = Math.round(m); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
  const thaiDate = k => { const p = parts(Date.parse(k + 'T12:00:00+07:00')), D = { Sun: 'อา.', Mon: 'จ.', Tue: 'อ.', Wed: 'พ.', Thu: 'พฤ.', Fri: 'ศ.', Sat: 'ส.' };
    const M = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.']; return `${D[p.wd]} ${+p.d} ${M[+p.m - 1]}`; };
  const normPhone = p => String(p || '').replace(/\D/g, '');
  const safeEq = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); };
  const isStaff = key => !!env.STAFF_KEY && safeEq(key, env.STAFF_KEY);
  const requireStaff = key => { if (!isStaff(key)) throw httpErr('รหัสร้าน (STAFF_KEY) ไม่ถูกต้อง', 401); };
  const blocking = b => b.status === 'confirmed' || b.status === 'inprogress';
  const getCfg = async () => (await db.getKv('cfg')) || {};
  const newLinkCode = () => String(crypto.randomInt(100000, 1000000));
  const sign = (act, id) => crypto.createHmac('sha256', env.APP_SECRET || 'unset').update(act + '|' + id).digest('base64url').slice(0, 16);
  const pb = (act, id) => 'a=' + act + '&id=' + encodeURIComponent(id) + '&t=' + sign(act, id);
  const strip = b => { const o = Object.assign({}, b); delete o._base; return o; };
  async function save(b, cond) { b.updatedAt = Math.max(now(), (b.updatedAt || 0) + 1); return db.updateBooking(b, cond); }

  /* ---------- app API ---------- */
  async function list(q) {
    const staff = isStaff(q.key), since = +q.since || 0;
    const rows = await db.listBookings({ since, fromDate: todayKey(now() - 400 * 864e5) });
    return { ok: true, now: now(), staff, bookings: rows.map(b => staff ? b : Object.fromEntries(PUBLIC_FIELDS.filter(k => b[k] !== undefined).map(k => [k, b[k]]))) };
  }
  // invite-a-friend: only a phone that has never booked, and the friend must already be a shop member/customer
  async function refEligible(phone, ref) {
    const me = normPhone(phone), rf = normPhone(ref);
    if (me.length < 9 || rf.length < 9) return { ok: false, why: 'bad' };
    if (me === rf) return { ok: false, why: 'self' };
    const app = await db.getKv('appcfg'), R = (app && app.cfg && app.cfg.referral) || { active: true, amount: 30 };
    if (!R.active || !(R.amount > 0)) return { ok: false, why: 'off' };
    if ((await db.bookingsByPhone(me)).some(b => b.status !== 'cancelled')) return { ok: false, why: 'not_new' };
    const known = (await db.getMember(rf)) || (await db.bookingsByPhone(rf)).some(b => b.status !== 'cancelled');
    if (!known) return { ok: false, why: 'ref_unknown' };
    return { ok: true, amount: +R.amount };
  }
  async function refCheck(body) { const r = await refEligible(body.phone, body.ref); return r.ok ? { ok: true, amount: r.amount } : r; }
  // the INVITER's reward: one discount per invited friend whose first cut is done; a cancelled use gives it back
  async function refBalance(phone) {
    const pk = normPhone(phone); if (pk.length < 9) return { ok: true, count: 0, amount: 0 };
    const app = await db.getKv('appcfg'), R = (app && app.cfg && app.cfg.referral) || { active: true, amount: 30 };
    const earned = new Set((await db.bookingsByRef(pk)).filter(b => b.status === 'done').map(b => normPhone(b.phone))).size;
    const used = (await db.bookingsByPhone(pk)).filter(b => b.refUse && b.status !== 'cancelled' && b.status !== 'noshow').length;
    return { ok: true, count: Math.max(0, earned - used), earned, used, amount: R.active === false ? 0 : +R.amount || 0 };
  }
  /* ---------- web push to the customer's phone (booking saved, barber accepted, slip ok, reminder, points) ---------- */
  async function vapidKeys() { let k = await db.getKv('vapid'); if (!k || !k.publicKey) { k = webpush.generateVAPIDKeys(); await db.setKv('vapid', k); } return k; }
  async function pushKey() { return { ok: true, key: (await vapidKeys()).publicKey }; }
  async function pushSub(body) {
    const pk = normPhone(body.phone), sub = body.sub || {};
    if (pk.length < 9) return { ok: false, why: 'phone' };
    if (!/^https:\/\//.test(sub.endpoint || '') || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return { ok: false, why: 'sub' };
    const clean = { endpoint: String(sub.endpoint).slice(0, 800), keys: { p256dh: String(sub.keys.p256dh).slice(0, 200), auth: String(sub.keys.auth).slice(0, 100) } };
    const list = ((await db.getKv('ps:' + pk)) || []).filter(x => x.endpoint !== clean.endpoint);
    list.push(Object.assign(clean, { at: now() })); await db.setKv('ps:' + pk, list.slice(-5));
    if (body.test) await custPush(pk, { title: '🔔 เปิดแจ้งเตือนแล้ว', body: 'จะแจ้งเมื่อช่างรับคิว ยืนยันการโอน และเตือนก่อนถึงคิว 1 ชั่วโมง', tag: 'hello' });
    return { ok: true };
  }
  // shop side: owner / admins / barbers get the same events as LINE, on their own phone
  async function pushSubStaff(body) {
    requireStaff(body.key);
    const sid = String(body.staffId || ''), st = await db.listStaff(), me = st.find(x => x.staffId === sid && x.role !== 'removed');
    if (!me) return { ok: false, why: 'staff' };
    const sub = body.sub || {};
    if (!/^https:\/\//.test(sub.endpoint || '') || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return { ok: false, why: 'sub' };
    const clean = { endpoint: String(sub.endpoint).slice(0, 800), keys: { p256dh: String(sub.keys.p256dh).slice(0, 200), auth: String(sub.keys.auth).slice(0, 100) }, at: now() };
    const list = ((await db.getKv('pss:' + sid)) || []).filter(x => x.endpoint !== clean.endpoint); list.push(clean); await db.setKv('pss:' + sid, list.slice(-5));
    if (body.test) await pushKv('pss:' + sid, { title: '🔔 เปิดแจ้งเตือนร้านแล้ว', body: (me.role === 'owner' ? 'แจ้งทุกคิวใหม่ สลิป และการยกเลิก' : 'แจ้งเมื่อมีคิวใหม่ของคุณ สลิป และลูกค้าขอรับแต้ม'), url: '/?v=today', tag: 'hello-staff' });
    return { ok: true };
  }
  async function staffPush(b, msg, who = 'both') {
    try {
      const st = (await db.listStaff()).filter(x => x.role !== 'removed'), ids = [];
      if (who !== 'owners' && b.barberId && st.some(x => x.staffId === b.barberId)) ids.push(b.barberId);
      if (who !== 'barber') st.filter(x => x.role === 'owner').forEach(x => { if (!ids.includes(x.staffId)) ids.push(x.staffId); });
      for (const id of ids) await pushKv('pss:' + id, Object.assign({ url: '/?v=today', tag: 'shop-' + b.id }, msg));
    } catch (e) { log('staffPush', e.message); }
  }
  async function pushOff(body) {
    const pk = normPhone(body.phone); if (pk.length < 9) return { ok: true };
    const list = ((await db.getKv('ps:' + pk)) || []).filter(x => x.endpoint !== (body.endpoint || ''));
    await db.setKv('ps:' + pk, list); return { ok: true };
  }
  async function custPush(phone, msg) { const pk = normPhone(phone); return pk.length < 9 ? 0 : pushKv('ps:' + pk, msg); }
  async function pushKv(key, msg) {
    try {
      const list = (await db.getKv(key)) || []; if (!list.length) return 0;
      const k = await vapidKeys(), cfg = await getCfg().catch(() => ({}));
      const subject = /^https:\/\//.test(cfg.appUrl || '') ? new URL(cfg.appUrl).origin : 'https://dicut-booking.vercel.app';
      const payload = JSON.stringify(Object.assign({ url: '/?v=mine', shop: cfg.shopName || 'DI-CUT' }, msg));
      let sent = 0; const dead = [];
      for (const sub of list) {
        try { await pushImpl({ endpoint: sub.endpoint, keys: sub.keys }, payload, { TTL: 3600 * 6, urgency: 'high', vapidDetails: { subject, publicKey: k.publicKey, privateKey: k.privateKey } }); sent++; }
        catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) dead.push(sub.endpoint); else log('push', e && (e.statusCode || e.message)); }
      }
      if (dead.length) await db.setKv(key, list.filter(x => !dead.includes(x.endpoint)));
      return sent;
    } catch (e) { log('push', e.message); return 0; }
  }
  // what changed for the customer between two versions of a booking -> one phone notification
  async function custEvent(prev, b, cfg) {
    try {
      cfg = cfg || await getCfg(); const when = (b.date === todayKey() ? 'วันนี้ ' : thaiDate(b.date) + ' ') + fmt(b.start), who = bname(b.barberId, cfg);
      let m = null;
      if (!prev) { if (b.status === 'confirmed') m = { title: '✅ จองคิวสำเร็จ', body: when + ' กับ' + who + ' · ' + svcName(b, cfg) }; }
      else if (prev.status === 'claim' && b.status === 'done') { const x = await extrasFor(b, cfg).catch(() => ({})); m = { title: '🎉 ได้ 1 แต้มแล้ว', body: (x.loy ? 'ตอนนี้ ' + loyTxt(x.loy) : 'ช่างยืนยันสลิปแล้ว') }; }
      else if (prev.status === 'claim' && b.status === 'cancelled') m = { title: 'สลิปขอรับแต้มไม่ผ่าน', body: 'ร้านแจ้งว่าสลิปไม่ถูกต้อง ติดต่อร้านได้เลย' };
      else if (prev.status !== 'cancelled' && b.status === 'cancelled' && b.cancelledBy !== 'customer') m = { title: '❌ ร้านยกเลิกคิวของคุณ', body: when + ' · ติดต่อร้านหรือจองเวลาใหม่ได้เลย' };
      else if (prev.status !== 'done' && b.status === 'done') { const x = await extrasFor(b, cfg).catch(() => ({})); m = { title: '🙏 ขอบคุณที่ใช้บริการ ' + (cfg.shopName || ''), body: x.loy && !b.loyaltyRedeem ? 'ได้แต้ม +1 · ตอนนี้ ' + loyTxt(x.loy) : 'แล้วพบกันใหม่' }; }
      else if (b.pay && b.pay.status === 'paid' && !(prev.pay && prev.pay.status === 'paid') && b.status === 'confirmed') m = { title: '🔒 ร้านยืนยันการโอนแล้ว', body: 'คิว ' + when + ' ล็อกแล้ว ไม่มีใครจองทับได้' };
      else if (b.pay && b.pay.rejected && !(prev.pay && prev.pay.rejected) && b.pay.status !== 'paid') m = { title: 'สลิปไม่ถูกต้อง', body: 'ร้านขอให้ส่งสลิปใหม่ เปิดแอพเพื่อแนบอีกครั้ง' };
      else if (b.accepted && !prev.accepted && b.status === 'confirmed') m = { title: '✂️ ' + who + ' รับคิวแล้ว', body: when + ' · ' + svcName(b, cfg) };
      else if ((prev.start !== b.start || prev.date !== b.date) && b.status === 'confirmed') m = { title: '🕑 ร้านเลื่อนเวลาคิวให้', body: 'เวลาใหม่ ' + when + ' กับ' + who };
      if (m) await custPush(b.phone, Object.assign({ tag: 'bk-' + b.id }, m));
    } catch (e) { log('custEvent', e.message); }
  }
  /* ---------- prepaid packages (e.g. cut 6 get 1 free for 900 ฿): buy in the app with a slip or at the shop ---------- */
  async function pkgDefs() { const app = await db.getKv('appcfg'); return ((app && app.cfg && app.cfg.packages) || []); }
  const pkLeft = x => Math.max(0, (+x.uses || 0) - (+x.used || 0));
  const pkLive = (x, t) => x.status === 'active' && pkLeft(x) > 0 && (!x.expires || x.expires >= (t || todayKey()));
  function addMonths(key, m) { const d = new Date(key + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + m); return d.toISOString().slice(0, 10); }
  async function pkGet(pk) { return (await db.getKv('pk:' + pk)) || []; }
  async function pkPut(pk, list) { await db.setKv('pk:' + pk, list); }
  async function pkIndex(fn) { const idx = (await db.getKv('pkReview')) || []; const n = fn(idx); await db.setKv('pkReview', n); }
  function pkNew(def, extra) { return Object.assign({ id: 'PK' + Array.from({ length: 6 }, () => VC_ABC[crypto.randomInt(VC_ABC.length)]).join(''), pkgId: def.id, title: def.title, uses: (+def.cuts || 0) + (+def.free || 0), used: 0, price: +def.price || 0, services: def.services || [], months: +def.months || 0, boughtAt: now() }, extra); }
  async function pkBuy(body) { // customer, in the app, with a transfer slip -> shop confirms
    const pk = normPhone(body.phone), name = String(body.name || '').trim().slice(0, 30);
    if (pk.length < 9) return { ok: false, why: 'phone' }; if (!name) return { ok: false, why: 'name' };
    const def = (await pkgDefs()).find(x => x.id === body.pkgId && x.active !== false); if (!def) return { ok: false, why: 'inactive' };
    if (!body.slip) return { ok: false, why: 'slip' };
    if (!body.agree) return { ok: false, why: 'terms' };
    const x = pkNew(def, { status: 'review', via: 'app', name, phone: pk, terms: String(body.terms || def.terms || '').slice(0, 3000), agreedAt: now() });
    x.slip = await storeSlip(body.slip, x.id);
    const list = await pkGet(pk); list.push(x); await pkPut(pk, list); await pkIndex(i => i.concat(pk + '|' + x.id));
    try { await db.addMember({ phoneKey: pk, name, createdAt: now() }, false); } catch (_) {}
    const cfg = await getCfg();
    const card = { type: 'flex', altText: '🎟 ลูกค้าซื้อแพคเกจ ' + def.title + ' ' + x.price + ' ฿', contents: bubble('🎟 ซื้อแพคเกจ ' + x.price + ' ฿', C.orange, def.title + ' · รอยืนยันสลิป', [row('ลูกค้า', name, true), row('เบอร์', pk), row('แพคเกจ', def.title), row('จำนวน', x.uses + ' ครั้ง'), row('ราคา', x.price + ' ฿')], [], 'ตรวจยอดในสลิป แล้วกดยืนยันในแอพ (หน้า "วันนี้")') };
    if (cfg.appUrl && /^https:\/\//.test(cfg.appUrl)) card.contents.footer = { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', height: 'sm', color: C.green, action: { type: 'uri', label: 'เปิดแอพเพื่อยืนยัน', uri: cfg.appUrl } }] };
    const img = /^https:\/\/.+\.(jpe?g|png)$/i.test(x.slip || '') ? { type: 'image', originalContentUrl: x.slip, previewImageUrl: x.slip } : null;
    try { await sendShop(img ? [card, img] : [card], cfg); } catch (e) { log('pkbuy line', e.message); }
    await staffPush({ id: x.id, barberId: '' }, { title: '🎟 ลูกค้าซื้อแพคเกจ ' + x.price + ' ฿', body: name + ' · ' + def.title + ' · รอยืนยันสลิป' }, 'owners');
    return { ok: true, pkg: x };
  }
  async function pkSell(body) { // staff sells at the counter: active right away
    requireStaff(body.key);
    const pk = normPhone(body.phone), name = String(body.name || '').trim().slice(0, 30);
    if (pk.length < 9) return { ok: false, why: 'phone' };
    const def = (await pkgDefs()).find(x => x.id === body.pkgId); if (!def) return { ok: false, why: 'inactive' };
    const t = todayKey(), x = pkNew(def, { status: 'active', via: 'shop', name, phone: pk, terms: String(body.terms || def.terms || '').slice(0, 3000), agreedAt: now(), by: String(body.by || '').slice(0, 30), activeAt: now(), expires: +def.months > 0 ? addMonths(t, +def.months) : '' });
    if (body.slip) x.slip = await storeSlip(body.slip, x.id);
    const list = await pkGet(pk); list.push(x); await pkPut(pk, list);
    if (name) try { await db.addMember({ phoneKey: pk, name, createdAt: now() }, false); } catch (_) {}
    await custPush(pk, { title: '🎟 ได้รับแพคเกจแล้ว', body: def.title + ' · ใช้ได้ ' + x.uses + ' ครั้ง' + (x.expires ? ' ถึง ' + thaiDate(x.expires) : '') });
    return { ok: true, pkg: x };
  }
  async function pkConfirm(body) {
    requireStaff(body.key);
    const pk = normPhone(body.phone), list = await pkGet(pk), x = list.find(y => y.id === body.id);
    if (!x) return { ok: false, why: 'unknown' }; if (x.status !== 'review') return { ok: false, why: 'done', pkg: x };
    if (body.ok) Object.assign(x, { status: 'active', activeAt: now(), by: String(body.by || '').slice(0, 30), expires: +x.months > 0 ? addMonths(todayKey(), +x.months) : '' });
    else Object.assign(x, { status: 'rejected', by: String(body.by || '').slice(0, 30) });
    await pkPut(pk, list); await pkIndex(i => i.filter(k => k !== pk + '|' + x.id));
    await custPush(pk, body.ok ? { title: '🎟 แพคเกจพร้อมใช้แล้ว', body: x.title + ' · ใช้ได้ ' + x.uses + ' ครั้ง' + (x.expires ? ' ถึง ' + thaiDate(x.expires) : '') } : { title: 'สลิปซื้อแพคเกจไม่ผ่าน', body: 'ร้านแจ้งว่าสลิปไม่ถูกต้อง ติดต่อร้านได้เลย' });
    return { ok: true, pkg: x };
  }
  async function pkList(body) { const pk = normPhone(body.phone); if (pk.length < 9) return { ok: true, pkgs: [] }; return { ok: true, pkgs: (await pkGet(pk)).map(x => Object.assign({}, x, { left: pkLeft(x), live: pkLive(x) })) }; }
  async function pkPending(body) {
    requireStaff(body.key); const out = [];
    for (const k of (await db.getKv('pkReview')) || []) { const [pk, id] = k.split('|'); const x = (await pkGet(pk)).find(y => y.id === id); if (x && x.status === 'review') out.push(x); }
    return { ok: true, pkgs: out };
  }
  async function pkRedeem(body) { // staff: customer used one cut at the shop (no booking)
    requireStaff(body.key);
    const pk = normPhone(body.phone), list = await pkGet(pk), x = list.find(y => y.id === body.id);
    if (!x || !pkLive(x)) return { ok: false, why: !x ? 'unknown' : 'empty' };
    x.used++; (x.log = x.log || []).push({ at: now(), via: 'shop', by: String(body.by || '').slice(0, 30) }); await pkPut(pk, list);
    await custPush(pk, { title: '✂️ ใช้แพคเกจ 1 ครั้ง', body: x.title + ' · เหลือ ' + pkLeft(x) + ' ครั้ง' });
    return { ok: true, pkg: Object.assign({}, x, { left: pkLeft(x) }) };
  }
  async function pkRelease(b) { // a booking paid by package was cancelled: give the cut back
    if (!b.pkgUse) return; const pk = normPhone(b.phone), list = await pkGet(pk), x = list.find(y => y.id === b.pkgUse);
    if (x && x.used > 0 && (x.log || []).some(l => l.booking === b.id && !l.back)) { x.used--; x.log.find(l => l.booking === b.id && !l.back).back = now(); await pkPut(pk, list); }
  }
  /* ---------- single-use promo codes: 1 customer = 1 code per promo, used once (online booking or at the shop) ---------- */
  const VC_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const vcNorm = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  async function promoById(id) { const app = await db.getKv('appcfg'); return ((app && app.cfg && app.cfg.promos) || []).find(p => p.id === id) || null; }
  const vcPub = (v, p) => ({ code: v.code, promoId: v.promoId, title: (p && p.title) || v.title || 'โปรโมชั่น', label: p ? (p.type === 'percent' ? 'ลด ' + p.value + '%' : 'ลด ' + p.value + ' ฿') : '', name: v.name, phone: v.phone, createdAt: v.createdAt, usedAt: v.usedAt || null, usedVia: v.usedVia || '', bookingId: v.bookingId || '', end: (p && p.end) || '', active: !!(p && p.active && (!p.end || p.end >= todayKey())) });
  async function vClaim(body) {
    const pk = normPhone(body.phone), name = String(body.name || '').trim().slice(0, 30);
    if (pk.length < 9) return { ok: false, why: 'phone' };
    const p = await promoById(body.promoId);
    if (!p || !p.active || (p.end && p.end < todayKey())) return { ok: false, why: 'inactive' };
    const had = await db.getKv('vp:' + p.id + ':' + pk);
    if (had) { const v = await db.getKv('v:' + had); if (v) return { ok: true, existing: true, voucher: vcPub(v, p) }; }
    const n = (await db.getKv('vn:' + p.id)) || 0, lim = +p.limit || 0;
    if (lim > 0 && n >= lim) return { ok: false, why: 'full' };
    let code = '';
    for (let i = 0; i < 8 && !code; i++) { const c = 'DC' + Array.from({ length: 6 }, () => VC_ABC[crypto.randomInt(VC_ABC.length)]).join(''); if (!(await db.getKv('v:' + c))) code = c; }
    const v = { code, promoId: p.id, title: p.title, phone: pk, name, createdAt: now(), usedAt: null };
    await db.setKv('v:' + code, v); await db.setKv('vp:' + p.id + ':' + pk, code); await db.setKv('vn:' + p.id, n + 1);
    const mine = (await db.getKv('vl:' + pk)) || []; mine.push(code); await db.setKv('vl:' + pk, mine);
    return { ok: true, voucher: vcPub(v, p), left: lim > 0 ? lim - n - 1 : null };
  }
  async function vList(body) {
    const pk = normPhone(body.phone); if (pk.length < 9) return { ok: true, vouchers: [] };
    const out = [];
    for (const c of (await db.getKv('vl:' + pk)) || []) { const v = await db.getKv('v:' + c); if (v) out.push(vcPub(v, await promoById(v.promoId))); }
    return { ok: true, vouchers: out.reverse() };
  }
  async function vCheck(body) {
    const v = await db.getKv('v:' + vcNorm(body.code)); if (!v) return { ok: false, why: 'unknown' };
    const pub = vcPub(v, await promoById(v.promoId));
    if (!isStaff(body.key)) { if (normPhone(body.phone) !== v.phone) return { ok: false, why: 'not_yours' }; }
    return { ok: true, voucher: pub };
  }
  async function vUse(body) { // staff marks a code used at the shop (walk-in)
    requireStaff(body.key);
    const code = vcNorm(body.code), v = await db.getKv('v:' + code); if (!v) return { ok: false, why: 'unknown' };
    if (v.usedAt) return { ok: false, why: 'used', voucher: vcPub(v, await promoById(v.promoId)) };
    Object.assign(v, { usedAt: now(), usedVia: 'shop', usedBy: String(body.by || '').slice(0, 30) }); await db.setKv('v:' + code, v);
    return { ok: true, voucher: vcPub(v, await promoById(v.promoId)) };
  }
  async function vRelease(b) { // booking cancelled before the cut: the code can be used again
    if (!b.voucher) return; const v = await db.getKv('v:' + b.voucher);
    if (v && v.bookingId === b.id) { v.usedAt = null; v.bookingId = ''; v.usedVia = ''; await db.setKv('v:' + b.voucher, v); }
  }
  async function create(body) {
    const b = strip(body.booking || {});
    if (!b.id || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') || !(b.start >= 0) || !(b.dur > 0) || !b.barberId) throw httpErr('ข้อมูลการจองไม่ครบ');
    if (!String(b.name || '').trim()) throw httpErr('ไม่มีชื่อลูกค้า');
    const staff = isStaff(body.key);
    if (!staff) { b.status = 'confirmed'; delete b.startedAt; delete b.doneAt; delete b.credit; if (b.pay && b.pay.status === 'paid') b.pay.status = 'review'; }
    if (b.claim && !staff) { // walk-in customer: already cut at the shop, sends the slip so the barber confirms and the visit earns a point
      if (!b.pay || !b.pay.slip) throw httpErr('แนบสลิปก่อนส่ง');
      { const pr = b.pendingReview, st = pr && Math.round(+pr.stars); if (!(st >= 1 && st <= 5)) throw httpErr('ให้คะแนนช่างก่อนส่งสลิปรับแต้ม'); }
      Object.assign(b, { status: 'claim', date: todayKey(), start: Math.max(0, nowMin() - (+b.dur || 30)), loyaltyRedeem: false, discount: 0 });
      b.pay.status = 'review'; b.pay.sentAt = now(); delete b.refUse; delete b.refBy;
    }
    if (b.voucher || b.promoId) { // every promo needs the customer's own single-use code
      const v = b.voucher && await db.getKv('v:' + vcNorm(b.voucher));
      const okV = v && !v.usedAt && v.phone === normPhone(b.phone) && (!b.promoId || v.promoId === b.promoId);
      if (!okV) { if (b.voucher) throw httpErr(!v ? 'ไม่พบโค้ดนี้' : v.usedAt ? 'โค้ดนี้ใช้ไปแล้ว' : v.phone !== normPhone(b.phone) ? 'โค้ดนี้เป็นของเบอร์อื่น' : 'โค้ดนี้ใช้กับโปรนี้ไม่ได้');
        delete b.promoId; if (!b.loyaltyRedeem && !b.refUse) { delete b.discount; delete b.promoTitle; } }
      else { b.voucher = v.code; b.promoId = v.promoId; }
    }
    if (b.pkgUse) { // pay with a prepaid package: must be the customer's own, active, not expired, with a cut left
      const pk = normPhone(b.phone), list = await pkGet(pk), x = list.find(y => y.id === b.pkgUse);
      if (!x || !pkLive(x, b.date)) throw httpErr(!x ? 'ไม่พบแพคเกจนี้' : x.status !== 'active' ? 'แพคเกจยังไม่พร้อมใช้' : pkLeft(x) <= 0 ? 'แพคเกจใช้ครบแล้ว' : 'แพคเกจหมดอายุแล้ว');
      const ids = b.services && b.services.length ? b.services : [b.serviceId];
      if (x.services && x.services.length && !ids.every(id => x.services.includes(id))) throw httpErr('บริการนี้ใช้แพคเกจไม่ได้');
      { const c0 = await getCfg(); const full = priceOf(Object.assign({}, b, { discount: 0, prepayOff: 0 }), c0); if (full > 0) b.discount = full; b.promoTitle = 'แพคเกจ ' + x.title; }
      b.pkgTitle = x.title; delete b.voucher; delete b.promoId; delete b.refUse; b.loyaltyRedeem = false; b.prepayOff = 0;
      x.used++; (x.log = x.log || []).push({ at: now(), via: 'booking', booking: b.id }); await pkPut(pk, list);
    }
    if (b.loyaltyRedeem && !staff) { // free cut only after the customer has paid the full number of cuts (10 paid -> the 11th is free)
      const c1 = await getCfg(), L = c1.loyalty || {}, pk = normPhone(b.phone);
      let ok = false;
      if (L.active !== false && L.need > 0 && pk.length >= 9) {
        const svcs = L.services || ['cut', 'cutwash', 'fade'], ids = x => (x.services && x.services.length ? x.services : [x.serviceId]);
        const mine = (await db.bookingsByPhone(pk)).filter(x => x.id !== b.id);
        const earned = mine.filter(x => x.status === 'done' && !x.loyaltyRedeem && !x.pkgUse && ids(x).some(id => svcs.includes(id))).length;
        const used = mine.filter(x => x.loyaltyRedeem && ['confirmed', 'inprogress', 'done'].includes(x.status)).length;
        ok = earned - used * L.need >= L.need;
      }
      if (!ok) throw httpErr('ยังไม่ครบ ' + ((L && L.need) || 10) + ' ครั้ง ใช้สิทธิ์ตัดฟรีได้ตั้งแต่ครั้งที่ ' + (((L && L.need) || 10) + 1));
    }
    if (b.manualPoint) { // owner adds a loyalty point by hand: only with the customer's transfer slip as proof
      if (!staff) throw httpErr('เฉพาะเจ้าของร้านเพิ่มแต้มได้', 403);
      if (!b.pay || !b.pay.slip) throw httpErr('แนบสลิปก่อนเพิ่มแต้ม');
      if (normPhone(b.phone).length < 9) throw httpErr('ใส่เบอร์ลูกค้าให้ครบ');
      Object.assign(b, { status: 'done', loyaltyRedeem: false }); b.pay.status = 'paid'; delete b.refUse; delete b.refBy;
    }
    if (b.refBy) { // who invited this new customer (no discount for the new customer)
      const r = await refEligible(b.phone, b.refBy);
      if (!r.ok) delete b.refBy; else b.refBy = normPhone(b.refBy);
    }
    if (b.refUse && !staff) { // inviter spends a reward: must have one left
      const bal = await refBalance(b.phone);
      if (!(bal.count > 0 && bal.amount > 0)) { delete b.refUse; delete b.discount; delete b.promoTitle; }
      else b.discount = Math.min(+b.discount || 0, bal.amount);
    }
    if (b.pay && b.pay.slip) b.pay.slip = await storeSlip(b.pay.slip, b.id);
    const rvAsk = b.claim && b.pendingReview && typeof b.pendingReview === 'object' ? b.pendingReview : null; delete b.pendingReview;
    b.notified = {}; b.createdAt = now(); b.updatedAt = now();
    const r = await db.insertBooking(b);
    if (r.ok && normPhone(b.phone).length >= 9) { try { await db.addMember({ phoneKey: normPhone(b.phone), name: String(b.name).trim(), createdAt: now() }, false); } catch (e) { log('member', e.message); } }
    if (r.duplicate) return { ok: true, booking: await db.getBooking(b.id), dup: true };
    if (r.overlap) return { ok: false, error: 'slot_taken' };
    if (rvAsk && r.ok) { try { await rvStore(b, rvAsk); } catch (e) { log('review', e.message); } } // walk-in rates the barber while claiming the point
    if (b.voucher) { const v = await db.getKv('v:' + b.voucher); if (v) { Object.assign(v, { usedAt: now(), usedVia: 'booking', bookingId: b.id }); await db.setKv('v:' + b.voucher, v); } }
    const cfg = await getCfg(), n = cfg.notify || {};
    if (n.newBooking !== false && b.date >= todayKey() && b.status === 'confirmed') {
      const saved = await save(Object.assign(b, { notified: { new: now() } }), { notNotified: 'new' });
      if (saved && !saved.overlap) await notify(b, 'new', cfg);
    }
    if (n.newBooking !== false && b.date >= todayKey() && b.status === 'confirmed') await staffPush(b, { title: '📅 คิวใหม่ ' + fmt(b.start) + ' ' + b.name, body: (b.date === todayKey() ? 'วันนี้' : thaiDate(b.date)) + ' · ' + bname(b.barberId, cfg) + ' · ' + svcName(b, cfg) + (b.note ? ' · 📝 ' + b.note : '') });
    if (b.status === 'claim') await staffPush(b, { title: '🧾 ลูกค้าหน้าร้านขอรับแต้ม', body: b.name + ' · ' + ((b.pay && b.pay.amount) || '') + ' ฿ · เฉพาะ' + bname(b.barberId, cfg) + 'กดยืนยันได้' });
    else if (b.pay && b.pay.status === 'review' && n.slip !== false) await staffPush(b, { title: '💸 ลูกค้าแนบสลิป ' + ((b.pay && b.pay.amount) || '') + ' ฿', body: b.name + ' · ' + fmt(b.start) + ' · รอตรวจสลิป' });
    if (b.status === 'claim') await notifyClaim(b, cfg);
    else if (b.pay && b.pay.status === 'review' && n.slip !== false) await notifySlip(b, cfg);
    if (b.status !== 'claim') await custEvent(null, b, cfg);
    return { ok: true, booking: await db.getBooking(b.id) };
  }
  async function put(body) {
    requireStaff(body.key);
    const nb = body.booking || {}; if (!nb.id) throw httpErr('no id');
    const cur = await db.getBooking(nb.id);
    if (!cur) return create({ key: body.key, booking: nb });
    if (nb._base && (cur.updatedAt || 0) > nb._base) return { ok: false, conflict: true, booking: cur };
    if (nb.pay && /^data:/.test(nb.pay.slip || '')) nb.pay.slip = await storeSlip(nb.pay.slip, nb.id);
    const merged = Object.assign({}, cur, strip(nb), { notified: Object.assign({}, cur.notified || {}, nb.notified || {}) });
    if (cur.start !== merged.start || cur.date !== merged.date) { delete merged.notified.due; delete merged.notified.late; }
    const saved = await save(merged, { expectUpdatedAt: cur.updatedAt });
    if (!saved) return { ok: false, conflict: true, booking: await db.getBooking(nb.id) };
    if (saved.overlap) return { ok: false, error: 'slot_taken', booking: cur };
    if (merged.status === 'cancelled' && cur.status !== 'cancelled') { await vRelease(merged); await pkRelease(merged); }
    await custEvent(cur, saved);
    return { ok: true, booking: saved };
  }
  async function cancel(body) {
    const b = await db.getBooking(body.id); if (!b) throw httpErr('ไม่พบคิว', 404);
    if (normPhone(b.phone) !== normPhone(body.phone) || !normPhone(body.phone)) throw httpErr('เบอร์ไม่ตรงกับการจอง', 403);
    if (b.status !== 'confirmed') throw httpErr('คิวนี้ยกเลิกไม่ได้แล้ว');
    const cfg = await getCfg(), before = cfg.cancelBefore != null ? cfg.cancelBefore : 10;
    if (b.date < todayKey() || b.date === todayKey() && nowMin() > b.start - before) throw httpErr('เลยเวลายกเลิกเองแล้ว');
    const saved = await save(Object.assign(b, { status: 'cancelled', cancelledBy: 'customer' }), { expectStatus: 'confirmed' });
    if (!saved) throw httpErr('คิวนี้เพิ่งถูกอัปเดต ลองใหม่อีกครั้ง', 409);
    await vRelease(b); await pkRelease(b);
    if ((cfg.notify || {}).cancel !== false && b.date === todayKey()) await notify(b, 'cancel', cfg);
    if ((cfg.notify || {}).cancel !== false) await staffPush(b, { title: '❌ ลูกค้ายกเลิกคิว ' + fmt(b.start) + ' ' + b.name, body: (b.date === todayKey() ? 'วันนี้' : thaiDate(b.date)) + ' · ' + bname(b.barberId, cfg) + ' · ช่วงนี้ว่างแล้ว' });
    return { ok: true, booking: saved };
  }
  async function slip(body) {
    const b = await db.getBooking(body.id); if (!b) throw httpErr('ไม่พบคิว', 404);
    if (normPhone(b.phone) !== normPhone(body.phone) || !normPhone(body.phone)) throw httpErr('เบอร์ไม่ตรงกับการจอง', 403);
    b.pay = Object.assign({}, b.pay || {}, { status: 'review', slip: await storeSlip(body.slip, b.id), sentAt: now() });
    const saved = await save(b); const cfg = await getCfg();
    if ((cfg.notify || {}).slip !== false) { await notifySlip(b, cfg); await staffPush(b, { title: '💸 ลูกค้าแนบสลิป ' + ((b.pay && b.pay.amount) || '') + ' ฿', body: b.name + ' · ' + fmt(b.start) + ' · รอตรวจสลิป' }); }
    return { ok: true, booking: saved };
  }
  /* ---------- staff login by PIN (hashes come from the owner's settings) ---------- */
  const pinHash = (who, pin) => crypto.createHash('sha256').update((env.APP_SECRET || 'unset') + '|' + who + '|' + String(pin)).digest('hex');
  async function login(body) {
    const who = String(body.who || ''), pin = String(body.pin || '');
    if (!env.STAFF_KEY) return { ok: false, error: 'no_key' };
    const pins = await db.getKv('pins'); if (!pins || !pins[who]) return { ok: false, error: 'no_pins' };
    const fails = (await db.getKv('loginfail')) || {}, f = fails[who] || { n: 0, at: 0 };
    if (f.n >= 8 && now() - f.at < 15 * 60e3) return { ok: false, error: 'locked' };
    if (!safeEq(pinHash(who, pin), pins[who])) { fails[who] = { n: (now() - f.at < 15 * 60e3 ? f.n : 0) + 1, at: now() }; await db.setKv('loginfail', fails); return { ok: false, error: 'bad_pin' }; }
    if (f.n) { delete fails[who]; await db.setKv('loginfail', fails); }
    const c = (await db.getKv('cfg')) || {}, isAdm = (c.admins || []).some(a => a.id === who);
    return { ok: true, key: env.STAFF_KEY, role: who === 'owner' || isAdm ? 'owner' : 'barber' };
  }
  /* ---------- in-app chat: customer <-> shop (threads live in kv) ---------- */
  const CHAT_ID = /^[A-Za-z0-9_-]{16,40}$/;
  const cleanText = t => String(t || '').replace(/\r/g, '').trim().slice(0, 1000);
  const chatKey = id => 'chat:' + id;
  async function chatIndex() { return (await db.getKv('chatidx')) || {}; }
  const pub = (t, side) => ({ id: t.id, name: t.name, msgs: t.msgs.map(m => ({ f: m.f, t: m.t, at: m.at, by: side === 'staff' ? m.by : (m.f === 's' ? 'ร้าน' : undefined) })), unread: side === 'staff' ? t.unreadStaff : t.unreadCust });
  async function chatSend(body) {
    const id = String(body.id || ''), text = cleanText(body.text);
    if (!CHAT_ID.test(id)) throw httpErr('chat id'); if (!text) throw httpErr('พิมพ์ข้อความก่อน');
    const t = (await db.getKv(chatKey(id))) || { id, msgs: [], unreadStaff: 0, unreadCust: 0, at: now() };
    const hour = t.msgs.filter(m => m.f === 'c' && now() - m.at < 3600e3).length;
    if (hour >= 30) return { ok: false, error: 'too_many' };
    t.name = String(body.name || t.name || 'ลูกค้า').trim().slice(0, 30); t.phone = normPhone(body.phone) || t.phone || '';
    t.msgs.push({ f: 'c', t: text, at: now() }); t.msgs = t.msgs.slice(-200); t.unreadStaff = (t.unreadStaff || 0) + 1; t.at = now();
    await db.setKv(chatKey(id), t);
    const idx = await chatIndex(); idx[id] = { name: t.name, phone: t.phone, last: text.slice(0, 80), at: t.at, unread: t.unreadStaff, from: 'c' }; await db.setKv('chatidx', idx);
    if (env.LINE_TOKEN) { try { await notifyOwner(textMsg('💬 ลูกค้าทักแชทในแอพ\n' + t.name + (t.phone ? ' (' + t.phone + ')' : '') + ': ' + text.slice(0, 300) + '\n\nตอบกลับได้ในแอพ เมนู ≡ > แชทลูกค้า')); } catch (e) { log('chat notify', e.message); } }
    return { ok: true, thread: pub(t, 'cust') };
  }
  async function chatGet(body) {
    const id = String(body.id || ''); if (!CHAT_ID.test(id)) throw httpErr('chat id');
    const t = await db.getKv(chatKey(id)); if (!t) return { ok: true, thread: { id, msgs: [], unread: 0 } };
    if (body.seen && t.unreadCust) { t.unreadCust = 0; await db.setKv(chatKey(id), t); }
    return { ok: true, thread: pub(t, 'cust') };
  }
  async function chatList(body) {
    requireStaff(body.key); const idx = await chatIndex();
    const list = Object.entries(idx).map(([id, v]) => Object.assign({ id }, v)).sort((a, b) => b.at - a.at).slice(0, 100);
    return { ok: true, threads: list, unread: list.reduce((n, x) => n + (x.unread || 0), 0) };
  }
  async function chatRead(body) {
    requireStaff(body.key); const id = String(body.id || ''); if (!CHAT_ID.test(id)) throw httpErr('chat id');
    const t = await db.getKv(chatKey(id)); if (!t) throw httpErr('ไม่พบแชท', 404);
    if (t.unreadStaff) { t.unreadStaff = 0; await db.setKv(chatKey(id), t); const idx = await chatIndex(); if (idx[id]) { idx[id].unread = 0; await db.setKv('chatidx', idx); } }
    return { ok: true, thread: Object.assign(pub(t, 'staff'), { phone: t.phone }) };
  }
  async function chatReply(body) {
    requireStaff(body.key); const id = String(body.id || ''), text = cleanText(body.text);
    if (!CHAT_ID.test(id)) throw httpErr('chat id'); if (!text) throw httpErr('พิมพ์ข้อความก่อน');
    const t = await db.getKv(chatKey(id)); if (!t) throw httpErr('ไม่พบแชท', 404);
    t.msgs.push({ f: 's', t: text, at: now(), by: String(body.by || 'ร้าน').slice(0, 30) }); t.msgs = t.msgs.slice(-200);
    t.unreadCust = (t.unreadCust || 0) + 1; t.unreadStaff = 0; t.at = now(); await db.setKv(chatKey(id), t);
    const idx = await chatIndex(); idx[id] = Object.assign(idx[id] || { name: t.name, phone: t.phone }, { last: text.slice(0, 80), at: t.at, unread: 0, from: 's' }); await db.setKv('chatidx', idx);
    return { ok: true, thread: Object.assign(pub(t, 'staff'), { phone: t.phone }) };
  }

  /* ---------- shop graphics uploaded by the owner, mirrored to every phone ---------- */
  const GFX_K = /^[A-Za-z0-9:_-]{1,60}$/;
  async function gfxIdx() { return { ok: true, idx: (await db.getKv('gfxidx')) || {} }; }
  async function gfxGet(q) { const k = String(q.k || ''); if (!GFX_K.test(k)) throw httpErr('gfx key'); const r = await db.getKv('gfx:' + k); return { ok: true, v: (r && r.v) || null }; }
  async function gfxPut(body) {
    requireStaff(body.key); const k = String(body.k || ''); if (!GFX_K.test(k)) throw httpErr('gfx key');
    const v = body.v || null, idx = (await db.getKv('gfxidx')) || {};
    if (v) {
      if (typeof v !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) throw httpErr('ไฟล์รูปไม่ถูกต้อง');
      if (v.length > 2500000) throw httpErr('รูปใหญ่เกินไป');
      await db.setKv('gfx:' + k, { v }); idx[k] = now();
    } else { await db.setKv('gfx:' + k, { v: null }); delete idx[k]; }
    await db.setKv('gfxidx', idx); return { ok: true, at: idx[k] || null };
  }

  /* ---------- members ---------- */
  const nickKey = n => String(n || '').trim().toLowerCase().replace(/^(คุณ|พี่|น้อง|k\.|khun)\s*/, '').replace(/[\s.]+/g, '');
  const dayStart = () => Date.parse(todayKey() + 'T00:00:00+07:00');
  async function memberCounts() { try { return { ok: true, count: await db.countMembers(), today: await db.countMembers(dayStart()) }; } catch (e) { log('members', e.message); return { ok: true, count: null, today: null }; } }
  async function join(body) {
    const name = String(body.name || '').trim().slice(0, 30), pk = normPhone(body.phone);
    if (pk.length < 9 || pk.length > 10) throw httpErr('เบอร์ไม่ครบ');
    if (!name && !body.login) throw httpErr('ใส่ชื่อเล่นก่อน');
    let cur = await db.getMember(pk);
    if (!cur) { const old = (await db.bookingsByPhone(pk)).filter(b => b.name).sort((a, b) => (b.date || '').localeCompare(a.date || ''))[0]; if (old) cur = { phoneKey: pk, name: old.name, createdAt: old.createdAt || now() }; }
    if (body.login) { // sign in with the phone alone: the member (e.g. signed up by staff) keeps the name already on file
      if (!cur) return { ok: false, error: 'not_found' };
      if (!(await db.getMember(pk))) await db.addMember({ phoneKey: pk, name: cur.name, createdAt: cur.createdAt }, true);
      return Object.assign(await memberCounts(), { back: true, login: true, name: cur.name, since: cur.createdAt });
    }
    const own = body.oldPhone && normPhone(body.oldPhone) === pk; // renaming their own number
    if (cur && !own && nickKey(cur.name) !== nickKey(name)) return Object.assign({ ok: false, error: 'phone_taken' }, isStaff(body.key) ? { name: cur.name, since: cur.createdAt } : {});
    const since = cur ? cur.createdAt : now();
    let by = ''; try { by = !cur && isStaff(body.key) ? String(body.by || 'ร้าน').slice(0, 30) : ((await db.getKv('mby:' + pk)) || ''); } catch (_) {}
    await db.addMember({ phoneKey: pk, name: own || !cur ? name : cur.name, createdAt: since }, true);
    if (!cur && by) await db.setKv('mby:' + pk, by).catch(() => {});
    return Object.assign(await memberCounts(), { back: !!cur && !own, since, by });
  }
  /* ---------- customer reviews: 1-5 stars + tags + comment, once per finished booking ---------- */
  const RV_TAGS = ['บริการดี', 'พูดจาเพราะ', 'ดูแลเอาใจใส่', 'ตัดตรงใจ', 'ตรงเวลา', 'ร้านสะอาด', 'ให้คำแนะนำดี'];
  async function review(body) {
    const b = await db.getBooking(String(body.id || '')); if (!b) return { ok: false, why: 'notfound' };
    if (normPhone(b.phone) !== normPhone(body.phone)) return { ok: false, why: 'notyours' };
    if (b.status !== 'done' && b.status !== 'claim') return { ok: false, why: 'notdone' };
    return rvStore(b, body);
  }
  async function rvStore(b, body) {
    const stars = Math.round(+body.stars); if (!(stars >= 1 && stars <= 5)) return { ok: false, why: 'stars' };
    const tags = [...new Set((Array.isArray(body.tags) ? body.tags : []).map(String).filter(t => RV_TAGS.includes(t)))].slice(0, 7);
    const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const list = (await db.getKv('reviews')) || [], at = now(), i = list.findIndex(r => r.id === b.id);
    if (i >= 0 && at - list[i].at > 7 * 864e5) return { ok: false, why: 'locked' };
    const r = { id: b.id, barberId: b.barberId, stars, tags, text, at, date: b.date, name: String(b.name || '').slice(0, 30), phone: normPhone(b.phone) };
    if (i >= 0) list[i] = r; else list.unshift(r);
    await db.setKv('reviews', list.slice(0, 2000));
    if (i < 0) { try { const g = await db.getKv('lineGroup'); const c = await getCfg(); const bn = ((c.barbers || []).find(x => x.id === b.barberId) || {}).name || '';
      if (g && g.id) await push(g.id, [textMsg('⭐'.repeat(stars) + ' ลูกค้าให้คะแนน' + (bn ? 'ช่าง' + bn : '') + ' ' + stars + '/5' + (tags.length ? '\n' + tags.join(' · ') : '') + (text ? '\n💬 ' + text : '') + '\n— ' + (r.name || 'ลูกค้า'))]); } catch (_) {} }
    return { ok: true, review: r };
  }
  async function reviews(body) {
    const list = (await db.getKv('reviews')) || [], sum = {};
    for (const r of list) { const s = sum[r.barberId] || (sum[r.barberId] = { n: 0, total: 0, tags: {} }); s.n++; s.total += r.stars; r.tags.forEach(t => s.tags[t] = (s.tags[t] || 0) + 1); }
    for (const k in sum) sum[k].avg = Math.round(sum[k].total / sum[k].n * 10) / 10;
    const out = { ok: true, tags: RV_TAGS, sum };
    const p = normPhone(body.phone); if (p.length >= 9) { out.mine = list.filter(r => r.phone === p).map(r => ({ id: r.id, stars: r.stars, tags: r.tags, text: r.text, at: r.at }));
      const done = new Set(out.mine.map(r => r.id)), lim = new Date(Date.now() + 7 * 36e5 - 30 * 864e5).toISOString().slice(0, 10);
      out.pending = (await db.bookingsByPhone(p)).filter(b => b.status === 'done' && !done.has(b.id) && b.date >= lim).sort((a, b) => (b.date + String(b.start).padStart(4, '0')).localeCompare(a.date + String(a.start).padStart(4, '0'))).slice(0, 10).map(b => ({ id: b.id, date: b.date, start: b.start, barberId: b.barberId, serviceId: b.serviceId, services: b.services })); }
    if (body.key) { requireStaff(body.key); out.list = list.slice(0, 300).map(r => Object.assign({}, r, { phone: undefined })); }
    return out;
  }
  async function mine(body) { const p = normPhone(body.phone); if (p.length < 9) throw httpErr('เบอร์ไม่ครบ'); return { ok: true, bookings: await db.bookingsByPhone(p) }; }
  async function staffPublic() { return (await db.listStaff()).filter(s => s.role !== 'removed').map(s => ({ staffId: s.staffId, name: s.name, role: s.role, linked: !!s.lineUserId, linkCode: s.linkCode || '' })); }
  async function config(body) {
    requireStaff(body.key);
    const c = body.cfg || {};
    const keep = { loyalty: c.loyalty ? { active: c.loyalty.active !== false, need: Math.max(1, +c.loyalty.need || 10), services: (c.loyalty.services || []).map(String) } : undefined, shopName: c.shopName, branch: c.branch, phone: c.phone, appUrl: c.appUrl, lateMin: c.lateMin, remindMin: c.remindMin, cancelBefore: c.cancelBefore, notify: c.notify || {}, ownerCopy: !!c.ownerCopy, notifyTo: ['group', 'personal', 'both'].includes(c.notifyTo) ? c.notifyTo : 'group',
      barbers: (c.barbers || []).map(b => ({ id: String(b.id), name: String(b.name || '') })), admins: (c.admins || []).filter(a => a && /^ad[\w-]{1,20}$/.test(String(a.id))).slice(0, 10).map(a => ({ id: String(a.id), name: String(a.name || 'แอดมิน').slice(0, 40) })), services: (c.services || []).map(s => ({ id: String(s.id), name: String(s.name || ''), min: +s.min || 0, price: +s.price || 0 })) };
    await db.setKv('cfg', keep);
    const staff = await db.listStaff();
    const want = [{ staffId: 'owner', name: 'เจ้าของร้าน', role: 'owner' }].concat(keep.admins.map(a => ({ staffId: a.id, name: a.name, role: 'owner' })), keep.barbers.map(b => ({ staffId: b.id, name: b.name, role: 'barber' })));
    for (const s of staff) if (/^ad/.test(s.staffId) && s.role !== 'removed' && !want.some(w => w.staffId === s.staffId)) await db.upsertStaff(Object.assign({}, s, { role: 'removed', lineUserId: '', linkCode: '' })); // admin deleted in the app
    for (const w of want) {
      const s = staff.find(x => x.staffId === w.staffId);
      if (!s || s.role === 'removed') await db.upsertStaff(Object.assign({}, w, { lineUserId: '', linkCode: newLinkCode() }));
      else if (s.name !== w.name || (!s.lineUserId && !s.linkCode)) await db.upsertStaff(Object.assign({}, s, { name: w.name, linkCode: !s.lineUserId && !s.linkCode ? newLinkCode() : s.linkCode }));
    }
    return { ok: true, staff: await staffPublic(), group: await groupInfo() };
  }
  /* ---------- LINE group: send shop notifications into one staff group ---------- */
  async function groupCode() { let c = await db.getKv('groupCode'); if (!c) { c = newLinkCode(); await db.setKv('groupCode', c); } return c; }
  async function groupInfo() { const g = await db.getKv('lineGroup'); return { linked: !!(g && g.id), at: g && g.at || null, code: await groupCode() }; }
  async function group(body) {
    requireStaff(body.key);
    if (body.action === 'unlink') { await db.setKv('lineGroup', {}); await db.setKv('groupCode', newLinkCode()); }
    if (body.action === 'test') { const g = await db.getKv('lineGroup'); if (!g || !g.id) throw httpErr('ยังไม่ได้ผูกกลุ่ม LINE'); const r = await push(g.id, [textMsg('ทดสอบแจ้งเตือนเข้ากลุ่มจากระบบจองคิว ' + ((await getCfg()).shopName || '') + ' ✅')]); if (r && r.ok === false) throw httpErr('ส่งเข้ากลุ่มไม่สำเร็จ'); }
    return { ok: true, group: await groupInfo() };
  }
  async function unlink(body) {
    requireStaff(body.key);
    const s = (await db.listStaff()).find(x => x.staffId === body.staffId); if (!s) throw httpErr('ไม่พบช่าง', 404);
    await db.upsertStaff(Object.assign(s, { lineUserId: '', linkCode: newLinkCode(), linkedAt: null }));
    return { ok: true, staff: await staffPublic() };
  }
  async function test(body) {
    requireStaff(body.key);
    const s = (await db.listStaff()).find(x => x.staffId === body.staffId);
    if (!s || !s.lineUserId) throw httpErr('ช่างคนนี้ยังไม่ได้เชื่อม LINE');
    const r = await push(s.lineUserId, [textMsg('ทดสอบแจ้งเตือนจากระบบจองคิว ' + ((await getCfg()).shopName || '') + ' ✅\nถ้าเห็นข้อความนี้ แปลว่าเชื่อมต่อสำเร็จแล้ว')]);
    return { ok: r.ok, error: r.error };
  }
  // shop settings shown to every phone (prices, barbers, promos). PINs and keys are removed before saving.
  async function saveAppCfg(body) {
    requireStaff(body.key);
    const c = JSON.parse(JSON.stringify(body.cfg || {}));
    delete c.ownerPin; delete c.line; (c.barbers || []).forEach(b => { delete b.pin; }); (c.admins || []).forEach(a => { delete a.pin; });
    const size = JSON.stringify(c).length; if (size > 3500000) throw httpErr('ข้อมูลร้านใหญ่เกินไป ลองลดขนาดรูป');
    const app = { cfg: c, at: now() }; await db.setKv('appcfg', app);
    const src = body.cfg || {}, pins = { owner: pinHash('owner', src.ownerPin || '0000') };
    (src.barbers || []).forEach(b => { if (b && b.id) pins[String(b.id)] = pinHash(String(b.id), b.pin || '1234'); });
    (src.admins || []).forEach(a => { if (a && /^ad/.test(String(a.id)) && /^\d{4,6}$/.test(String(a.pin || ''))) pins[String(a.id)] = pinHash(String(a.id), a.pin); });
    await db.setKv('pins', pins);
    return { ok: true, at: app.at, size };
  }
  async function aiCheck(ctx = {}) {
    const src = env.AI_GATEWAY_API_KEY ? 'key' : ctx.oidc ? 'oidc-header' : env.VERCEL_OIDC_TOKEN ? 'oidc-env' : 'none';
    const key = env.AI_GATEWAY_API_KEY || ctx.oidc || env.VERCEL_OIDC_TOKEN;
    if (!key) return { auth: src };
    try {
      const r = await fetchImpl('https://ai-gateway.vercel.sh/v1/credits', { headers: { Authorization: 'Bearer ' + key } });
      let j = null; try { j = await r.json(); } catch (_) {}
      return { auth: src, status: r.status, balance: j && j.balance != null ? j.balance : undefined, msg: r.ok ? undefined : String((j && (j.error && (j.error.message || j.error)) || j && j.message) || '').slice(0, 200) };
    } catch (e) { return { auth: src, error: String(e.message).slice(0, 120) }; }
  }
  async function health(ctx = {}) {
    let dbs; try { dbs = await db.health(); } catch (e) { dbs = { error: e.message }; }
    let last = null, grp = null, staff = [], hist = []; try { last = await db.getKv('lineLast'); grp = await db.getKv('lineGroup'); staff = await db.listStaff(); hist = (await db.getKv('lineLog')) || []; } catch (_) {}
    let hook = null; try { hook = await db.getKv('lineHook'); } catch (_) {}
    const app = await db.getKv('appcfg').catch(() => null), cfg = await getCfg().catch(() => ({}));
    return { ok: true, version: VERSION, db: dbs, line: { token: !!env.LINE_TOKEN, secret: !!env.LINE_CHANNEL_SECRET, group: !!(grp && grp.id), sendTo: cfg.notifyTo || 'group', newBookingAlert: ((cfg.notify || {}).newBooking !== false), slipAlert: ((cfg.notify || {}).slip !== false), linkedStaff: staff.filter(x => x.lineUserId).length, lastSend: last, recent: hist, lastReceived: hook }, ai: await aiCheck(ctx), staffKey: !!env.STAFF_KEY, appSecret: !!env.APP_SECRET, cron: !!env.CRON_SECRET, time: fmt(nowMin()) + ' ' + todayKey() };
  }

  /* ---------- slips ---------- */
  async function storeSlip(dataUrl, id) {
    if (!dataUrl || !/^data:image\//.test(dataUrl)) return /^https:\/\//.test(dataUrl || '') ? dataUrl : '';
    const m = dataUrl.match(/^data:(image\/(jpeg|png|webp));base64,(.+)$/); if (!m) return '';
    const bytes = Buffer.from(m[3], 'base64'); if (bytes.length > 4 * 1024 * 1024) throw httpErr('ไฟล์สลิปใหญ่เกินไป');
    return db.uploadSlip(bytes, m[1], `${String(id).replace(/[^\w-]/g, '')}-${crypto.randomUUID()}.${m[2] === 'jpeg' ? 'jpg' : m[2]}`);
  }

  /* ---------- reminders ---------- */
  async function tick() {
    const cfg = await getCfg(), n = cfg.notify || {}, t = todayKey(), nm = nowMin();
    const remind = cfg.remindMin != null ? cfg.remindMin : 5, late = cfg.lateMin != null ? cfg.lateMin : 15;
    const list = (await db.bookingsForDate(t)).filter(b => b.status === 'confirmed');
    let sent = 0;
    for (const b of list) {
      b.notified = b.notified || {};
      let kind = null;
      if (n.due !== false && !b.notified.due && nm >= b.start - remind && nm < b.start + Math.max(late, 1)) kind = 'due';
      else if (n.late !== false && late > 0 && !b.notified.late && nm >= b.start + late && nm < b.start + late + 60) kind = 'late';
      if (!kind && !b.notified.cust && nm >= b.start - 60 && nm < b.start - 15) { // customer: phone reminder about an hour before
        b.notified.cust = now();
        const saved = await save(b, { expectStatus: 'confirmed', notNotified: 'cust' });
        if (saved && !saved.overlap) { await custPush(b.phone, { title: '⏰ อีกประมาณ 1 ชั่วโมงถึงคิวของคุณ', body: 'วันนี้ ' + fmt(b.start) + ' กับ' + bname(b.barberId, cfg) + ' · มาก่อนเวลา 5 นาทีนะ', tag: 'bk-' + b.id }); sent++; }
        continue;
      }
      if (!kind) continue;
      b.notified[kind] = now();
      const saved = await save(b, { expectStatus: 'confirmed', notNotified: kind }); // claim first so two ticks never double-send
      if (saved && !saved.overlap) { await notify(b, kind, cfg); if (kind === 'due') await staffPush(b, { title: '⏰ ถึงคิว ' + fmt(b.start) + ' · ' + b.name, body: bname(b.barberId, cfg) + ' · ' + svcName(b, cfg) }, 'barber'); sent++; }
    }
    return { ok: true, checked: list.length, sent };
  }

  /* ---------- LINE webhook ---------- */
  function verifyLine(raw, signature) {
    if (!env.LINE_CHANNEL_SECRET || !signature) return false;
    const mac = crypto.createHmac('sha256', env.LINE_CHANNEL_SECRET).update(raw).digest('base64');
    return safeEq(mac, signature);
  }
  async function handleLine(events) {
    for (const ev of events || []) {
      try {
        const uid = ev.source && ev.source.userId;
        // no auto-reply on 'follow': the OA may also be the shop's customer account (its own greeting handles that)
        const src = ev.source || {}, gid = src.groupId || src.roomId || '';
        try { await db.setKv('lineHook', { at: new Date(now() + 7 * 3600e3).toISOString().slice(0, 16).replace('T', ' '), type: ev.type, where: gid ? 'group' : 'person', text: ev.message && ev.message.type === 'text' ? String(ev.message.text || '').slice(0, 40) : '' }); } catch (_) {}
        if (ev.type === 'join' && gid) await reply(ev.replyToken, [textMsg('สวัสดีครับ 👋 ถ้าจะให้ระบบจองคิวแจ้งคิวเข้ากลุ่มนี้\nให้เจ้าของร้านพิมพ์ "ผูกกลุ่ม" ตามด้วยรหัส 6 หลักจากแอพ (ตั้งค่าร้าน > LINE แจ้งเตือนช่าง)\nเช่น ผูกกลุ่ม 123456')]);
        else if (ev.type === 'leave' && gid) { const g = await db.getKv('lineGroup'); if (g && g.id === gid) await db.setKv('lineGroup', {}); }
        else if (ev.type === 'message' && ev.message && ev.message.type === 'text') await onText(ev, uid, String(ev.message.text || '').trim());
        else if (ev.type === 'postback') await onPostback(ev, uid);
      } catch (e) { log('line event error', e && e.message); }
    }
  }
  const staffByUid = async uid => uid ? (await db.listStaff()).find(s => s.lineUserId === uid) || null : null;
  async function onText(ev, uid, text) {
    const src = ev.source || {}, gid = src.groupId || src.roomId || '', inGroup = !!gid;
    if (inGroup) {
      // "ผูกกลุ่ม 123456" (spaces, dashes, Thai digits ok) — or just "ผูกกลุ่ม" from the owner/an admin whose LINE is already linked
      const tn = text.replace(/[๐-๙]/g, d => String('๐๑๒๓๔๕๖๗๘๙'.indexOf(d)));
      const gm = /^\s*(?:ผูก\s*กลุ่ม|ผูกกรุ๊ป|link\s*group|group)/i.test(tn) ? [null, (tn.replace(/\D/g, '').match(/\d{6}/) || [''])[0]] : null;
      if (gm) {
        const me = await staffByUid(uid), byOwner = me && me.role === 'owner';
        if (!byOwner && !(gm[1] && safeEq(gm[1], await groupCode()))) return reply(ev.replyToken, [textMsg(gm[1] ? 'รหัสผูกกลุ่มไม่ถูกต้อง ดูรหัสล่าสุดในแอพ (ตั้งค่าร้าน > LINE)' : 'พิมพ์ "ผูกกลุ่ม" ตามด้วยรหัส 6 หลักจากแอพ (ตั้งค่าร้าน > LINE)\nหรือให้เจ้าของร้าน/แอดมินที่เชื่อม LINE แล้วพิมพ์ "ผูกกลุ่ม" ได้เลย')]);
        await db.setKv('lineGroup', { id: gid, type: src.type, at: now() }); await db.setKv('groupCode', newLinkCode());
        return reply(ev.replyToken, [textMsg('✅ ผูกกลุ่มนี้กับร้านแล้ว\nต่อจากนี้คิวใหม่ ถึงคิว และลูกค้ามาช้า จะแจ้งเข้ากลุ่มนี้\nช่างแต่ละคนกดปุ่มในกลุ่มได้หลังเชื่อม LINE ของตัวเองแล้ว (ส่งรหัส 6 หลักของตัวเองในกลุ่มนี้ได้เลย)')]);
      }
      if (/^(?:ยกเลิกกลุ่ม|เลิกผูกกลุ่ม)$/.test(text)) {
        const me = await staffByUid(uid); if (!me || me.role !== 'owner') return reply(ev.replyToken, [textMsg('เฉพาะเจ้าของร้านที่เชื่อม LINE แล้วยกเลิกได้')]);
        await db.setKv('lineGroup', {}); return reply(ev.replyToken, [textMsg('ยกเลิกการแจ้งเตือนเข้ากลุ่มนี้แล้ว')]);
      }
      if (!/^(?:รหัส\s*)?\d{6}$/.test(text) && !/^(คิว|คิววันนี้|queue)$/i.test(text)) return; // ignore normal group chatter
    }
    const code = (text.match(/(?:^|\D)(\d{6})(?:\D|$)/) || [])[1];
    if (code) {
      const s = await db.claimLinkCode(code, uid);
      if (!s) return reply(ev.replyToken, [textMsg('ไม่พบรหัสนี้ หรือรหัสถูกใช้ไปแล้ว ลองคัดลอกรหัสใหม่จากแอพอีกครั้ง')]);
      log('linked', s.staffId);
      return reply(ev.replyToken, [textMsg('เชื่อม LINE กับ "' + s.name + '" แล้ว ✅\nต่อจากนี้จะได้แจ้งเตือนคิวที่นี่ และกดเริ่มตัดในแชตได้เลย\nพิมพ์ "คิว" เพื่อดูคิววันนี้')]);
    }
    const me = await staffByUid(uid); if (!me) return;
    if (/^(คิว|คิววันนี้|queue)$/i.test(text)) return reply(ev.replyToken, [await queueFlex(me, await getCfg())]);
  }
  const qs = s => Object.fromEntries(String(s || '').split('&').map(p => { const i = p.indexOf('='); return i > 0 ? [decodeURIComponent(p.slice(0, i)), decodeURIComponent(p.slice(i + 1))] : null; }).filter(Boolean));
  async function nextFor(barberId, date, nm, exceptId) {
    return (await db.bookingsForDate(date)).filter(x => x.id !== exceptId && x.barberId === barberId && x.status === 'confirmed' && x.start + x.dur > nm).sort((a, b) => a.start - b.start)[0] || null;
  }
  async function onPostback(ev, uid) {
    const d = qs(ev.postback && ev.postback.data), cfg = await getCfg(), me = await staffByUid(uid), rt = ev.replyToken;
    if (!me) return reply(rt, [textMsg('บัญชี LINE นี้ยังไม่ได้เชื่อมกับร้าน')]);
    if (!d.id || !safeEq(d.t, sign(d.a, d.id))) return reply(rt, [textMsg('ปุ่มนี้หมดอายุหรือไม่ถูกต้อง')]);
    const b = await db.getBooking(d.id);
    if (!b) return reply(rt, [textMsg('ไม่พบคิวนี้แล้ว')]);
    if (me.role !== 'owner' && me.staffId !== b.barberId) return reply(rt, [textMsg('คิวนี้เป็นของ' + bname(b.barberId, cfg) + ' เฉพาะช่างเจ้าของคิวหรือเจ้าของร้านกดได้')]);
    const nm = nowMin(), by = { via: 'line', by: me.staffId, at: now() }, msgs = [], prevB = JSON.parse(JSON.stringify(b));
    const state = () => textMsg('คิว ' + b.name + ' ตอนนี้สถานะ "' + (STATUS_TH[b.status] || b.status) + '" แล้ว');
    if (d.a === 'accept') {
      if (b.status === 'cancelled') return reply(rt, [textMsg('❌ คิว ' + b.name + ' ถูกยกเลิกไปแล้ว')]);
      if (b.status !== 'confirmed') return reply(rt, [state()]);
      if (b.accepted) return reply(rt, [textMsg('คิว ' + b.name + ' (' + fmt(b.start) + ') รับไปแล้ว' + (b.acceptedBy ? ' โดย' + b.acceptedBy : '') + ' ✅')]);
      Object.assign(b, { accepted: now(), acceptedBy: me.name || bname(b.barberId, cfg), lastAction: Object.assign({ act: 'accept' }, by) });
      if (!await save(b, { expectStatus: 'confirmed' })) return reply(rt, [state()]); await custEvent(prevB, b, cfg);
      return reply(rt, [textMsg('✅ รับคิวแล้ว\n' + b.name + ' · ' + (b.date === todayKey() ? 'วันนี้ ' : thaiDate(b.date) + ' ') + fmt(b.start) + '\n' + svcName(b, cfg) + '\nลูกค้าจะเห็นในแอพว่าช่างยืนยันคิวแล้ว')]);
    }
    if (d.a === 'start') {
      if (b.status === 'inprogress') return reply(rt, [await cutFlex(b, cfg, 'คิวนี้กำลังตัดอยู่แล้ว')]);
      if (b.status !== 'confirmed') return reply(rt, [textMsg('คิว ' + b.name + ' ตอนนี้สถานะ "' + (STATUS_TH[b.status] || b.status) + '" เริ่มตัดไม่ได้')]);
      const busy = (await db.bookingsForDate(b.date)).find(x => x.id !== b.id && x.barberId === b.barberId && x.status === 'inprogress');
      if (busy) return reply(rt, [textMsg(bname(b.barberId, cfg) + ' ยังตัดให้ ' + busy.name + ' อยู่ กด "ตัดเสร็จ" คิวนั้นก่อน'), await cutFlex(busy, cfg)]);
      Object.assign(b, { status: 'inprogress', startedAt: nm, lastAction: Object.assign({ act: 'start' }, by) }); delete b.doneAt;
      if (!await save(b, { expectStatus: 'confirmed' })) return reply(rt, [state()]); await custEvent(prevB, b, cfg);
      return reply(rt, [await cutFlex(b, cfg)]);
    }
    if (d.a === 'done') {
      if (b.status !== 'inprogress') return reply(rt, [textMsg('คิว ' + b.name + ' ไม่ได้อยู่ในสถานะกำลังตัด')]);
      Object.assign(b, { status: 'done', doneAt: nm, lastAction: Object.assign({ act: 'done' }, by) });
      if (!await save(b, { expectStatus: 'inprogress' })) return reply(rt, [state()]); await custEvent(prevB, b, cfg);
      const early = b.start + b.dur - nm;
      msgs.push(textMsg('✅ ตัดเสร็จ ' + b.name + ' เวลา ' + fmt(nm) + (early > 0 ? '\nเสร็จก่อนเวลา ' + early + ' นาที ลูกค้าจองคิวด่วนช่วงนี้ได้แล้ว' : '')));
      const nx = await nextFor(b.barberId, b.date, nm, b.id); if (nx) msgs.push(await bookingFlex(nx, cfg, 'next'));
      return reply(rt, msgs);
    }
    if (d.a === 'noshow' || d.a === 'release') {
      if (b.status !== 'confirmed') return reply(rt, [state()]);
      Object.assign(b, { status: 'noshow', lastAction: Object.assign({ act: d.a }, by) });
      if (d.a === 'release') { b.released = now(); if (b.pay && b.pay.status === 'paid' && !b.noRefund) b.credit = b.pay.amount; }
      if (!await save(b, { expectStatus: 'confirmed' })) return reply(rt, [state()]); await custEvent(prevB, b, cfg);
      msgs.push(textMsg((d.a === 'release' ? '🔓 ปล่อยคิว ' : 'บันทึกว่าไม่มา: ') + b.name + ' (' + fmt(b.start) + ') แล้ว ช่วงนี้ลูกค้าคนอื่นจองได้' + (b.credit ? '\nลูกค้าโอนแล้ว ' + b.credit + ' ฿ เก็บเป็นเครดิตให้' : '')));
      const nx = await nextFor(b.barberId, b.date, nm, b.id); if (nx) msgs.push(await bookingFlex(nx, cfg, 'next'));
      return reply(rt, msgs);
    }
    if (d.a === 'claimok' || d.a === 'claimno') {
      if (b.status !== 'claim') return reply(rt, [state()]);
      if (me.staffId !== b.barberId) return reply(rt, [textMsg('คิวนี้' + bname(b.barberId, cfg) + 'เป็นคนตัด เฉพาะ' + bname(b.barberId, cfg) + 'กดยืนยันแต้มได้')]);
      if (d.a === 'claimok') { Object.assign(b, { status: 'done', doneAt: b.start + (b.dur || 30), lastAction: Object.assign({ act: 'claimok' }, by) }); Object.assign(b.pay, { status: 'paid', paidAt: now() }); }
      else Object.assign(b, { status: 'cancelled', claimRejected: true, lastAction: Object.assign({ act: 'claimno' }, by) });
      if (!await save(b, { expectStatus: 'claim' })) return reply(rt, [state()]); await custEvent(prevB, b, cfg);
      const x = d.a === 'claimok' ? await extrasFor(b, cfg).catch(() => ({})) : {};
      return reply(rt, [textMsg(d.a === 'claimok' ? '✅ ยืนยันแล้ว ' + b.name + ' ได้ 1 แต้ม' + (x.loy ? '\nตอนนี้ ' + loyTxt(x.loy) : '') : '❌ แจ้งว่าสลิปของ ' + b.name + ' ไม่ถูกต้องแล้ว ลูกค้าจะเห็นในแอพ')]);
    }
    if (d.a === 'paid') {
      // the barber of this queue or the owner/admins (checked above) can lock it once the slip looks right
      if (!b.pay) return reply(rt, [textMsg('คิวนี้ไม่มีการชำระล่วงหน้า')]);
      if (b.pay.status === 'paid') return reply(rt, [textMsg('สลิปนี้ยืนยันไปแล้ว')]);
      Object.assign(b.pay, { status: 'paid', paidAt: now() }); b.lastAction = Object.assign({ act: 'paid' }, by);
      await save(b); await custEvent(prevB, b, cfg);
      return reply(rt, [textMsg('🔒 ยืนยันสลิป ' + b.name + ' แล้ว คิวถูกล็อก')]);
    }
    return reply(rt, [textMsg('ไม่รู้จักคำสั่งนี้')]);
  }

  /* ---------- sending ---------- */
  async function notify(b, kind, cfg) {
    const st = await db.listStaff(), to = [];
    const br = st.find(s => s.staffId === b.barberId && s.lineUserId); if (br) to.push(br.lineUserId);
    const ows = st.filter(s => s.role === 'owner' && s.lineUserId);
    if (cfg.ownerCopy || !br) for (const ow of ows) if (!to.includes(ow.lineUserId)) to.push(ow.lineUserId);
    const msg = await bookingFlex(b, cfg, kind), mode = cfg.notifyTo || 'group', g = await db.getKv('lineGroup');
    if (g && g.id && mode !== 'personal') { await push(g.id, [msg]); if (mode === 'group') return; }
    for (const u of to) await push(u, [msg]);
  }
  // a customer sent a transfer slip: tell the shop where it reads LINE (group and/or owner), never silently drop it
  async function notifySlip(b, cfg) {
    const card = await slipFlex(b, cfg), mode = cfg.notifyTo || 'group', g = await db.getKv('lineGroup');
    const img = slipImage(b), msg = img ? [card, img] : [card]; // the slip itself as a photo: tap to zoom and check the amount
    const st = await db.listStaff(), ows = st.filter(s => s.role === 'owner' && s.lineUserId), br = st.find(s => s.staffId === b.barberId && s.lineUserId);
    let sent = false;
    if (g && g.id && mode !== 'personal') { await push(g.id, msg); sent = true; }
    if (mode !== 'group' || !sent) for (const ow of ows) { await push(ow.lineUserId, msg); sent = true; }
    if (!sent && br) await push(br.lineUserId, msg);
  }
  // new month / LINE quota back: one summary of every upcoming queue (cheap on quota) instead of replaying old cards
  async function lineResend(body) {
    requireStaff(body.key);
    const cfg = await getCfg(), t = todayKey();
    const rows = (await db.listBookings({ fromDate: t })).filter(b => b.date >= t && (b.status === 'confirmed' || b.status === 'inprogress' || b.status === 'claim'))
      .sort((a, b) => a.date.localeCompare(b.date) || a.start - b.start);
    const head = '📋 รายการคิวที่จองไว้ ' + rows.length + ' คิว\n(ส่งใหม่ เผื่อแจ้งเตือนช่วงโควตา LINE หมดไม่เข้า)';
    if (!rows.length) { const sent0 = await sendShop([textMsg(head.replace(/ \d+ คิว/, '') + '\n\nตอนนี้ยังไม่มีคิวค้าง 🎉')], cfg); return { ok: sent0.ok, count: 0, sent: sent0 }; }
    const lines = []; let day = '';
    for (const b of rows) {
      if (b.date !== day) { day = b.date; lines.push('', '📅 ' + (b.date === t ? 'วันนี้ ' : '') + thaiDate(b.date)); }
      const tag = b.status === 'claim' ? ' 🧾รอยืนยันแต้ม' : b.status === 'inprogress' ? ' ✂️กำลังตัด' : b.pay && b.pay.status === 'review' ? ' 💸รอตรวจสลิป' : b.pay && b.pay.status === 'paid' ? ' 🔒โอนแล้ว' : '';
      lines.push('• ' + fmt(b.start) + ' ' + b.name + ' · ' + bname(b.barberId, cfg) + ' · ' + svcName(b, cfg) + (b.accepted ? ' ✅' : '') + tag + (b.phone ? ' · ' + b.phone : ''));
    }
    const chunks = []; let cur = head;
    for (const l of lines) { if ((cur + '\n' + l).length > 4800) { chunks.push(cur); cur = '(ต่อ)'; } cur += '\n' + l; }
    chunks.push(cur);
    const sent = await sendShop(chunks.slice(0, 5).map(textMsg), cfg);
    return { ok: sent.ok, count: rows.length, sent };
  }
  async function sendShop(messages, cfg) {
    const mode = cfg.notifyTo || 'group', g = await db.getKv('lineGroup');
    if (g && g.id && mode !== 'personal') { const r = await push(g.id, messages); if (r.ok || mode === 'group') return Object.assign({ to: 'group' }, r); }
    const ows = (await db.listStaff()).filter(x => x.role === 'owner' && x.lineUserId); let r = { ok: false, error: 'ยังไม่มีกลุ่มหรือเจ้าของร้านที่เชื่อม LINE' };
    for (const ow of ows) r = await push(ow.lineUserId, messages);
    return Object.assign({ to: 'owner' }, r);
  }
  async function notifyOwner(msg) {
    const ows = (await db.listStaff()).filter(s => s.role === 'owner' && s.lineUserId); if (ows.length) { for (const ow of ows) await push(ow.lineUserId, [msg]); return; }
    const g = await db.getKv('lineGroup'); if (g && g.id) return push(g.id, [msg]); // no owner LINE linked: fall back to the staff group
  }
  const push = (to, messages) => lineApi('https://api.line.me/v2/bot/message/push', { to, messages });
  const reply = (token, messages) => token ? lineApi('https://api.line.me/v2/bot/message/reply', { replyToken: token, messages: messages.slice(0, 5) }) : null;
  async function lineApi(url, payload) {
    if (!env.LINE_TOKEN) { log('no LINE_TOKEN'); return { ok: false, error: 'ยังไม่ได้ใส่ LINE_TOKEN' }; }
    try {
      const r = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LINE_TOKEN }, body: JSON.stringify(payload) });
      const kind = /reply/.test(url) ? 'reply' : 'push', at = new Date(now() + 7 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
      const to = String(payload.to || ''), toType = to[0] === 'C' ? 'group' : to[0] === 'U' ? 'person' : kind;
      const rec = async e => { try { const h = (await db.getKv('lineLog')) || []; h.unshift(Object.assign({ at, to: toType }, e)); await db.setKv('lineLog', h.slice(0, 8)); await db.setKv('lineLast', Object.assign({ kind, at, to: toType }, e)); } catch (_) {} };
      if (!r.ok) { const t = await r.text(); log('LINE', r.status, t.slice(0, 300)); await rec({ ok: false, status: r.status, error: t.slice(0, 160) }); return { ok: false, error: 'LINE ' + r.status + ': ' + t.slice(0, 200) }; }
      if (kind === 'push') await rec({ ok: true });
      return { ok: true };
    } catch (e) { log('LINE fetch', e.message); await db.setKv('lineLast', { ok: false, error: e.message, at: new Date(now() + 7 * 3600e3).toISOString().slice(0, 16) }).catch(() => {}); return { ok: false, error: e.message }; }
  }
  const textMsg = t => ({ type: 'text', text: t });

  /* ---------- Flex ---------- */
  const bname = (id, cfg) => ((cfg.barbers || []).find(x => x.id === id) || {}).name || 'ช่าง';
  const svcName = (b, cfg) => (b.services && b.services.length ? b.services : [b.serviceId]).map(id => ((cfg.services || []).find(x => x.id === id) || {}).name || id).join(' + ');
  const priceOf = (b, cfg) => Math.max(0, (b.services && b.services.length ? b.services : [b.serviceId]).reduce((a, id) => a + (+((cfg.services || []).find(x => x.id === id) || {}).price || 0), 0) - (b.discount || 0) - (b.prepayOff || 0));
  const payTxt = b => !b.pay ? (b.pkgUse ? '🎟 ใช้แพคเกจ' + (b.pkgTitle ? ' ' + b.pkgTitle : '') : b.payAtShop ? 'จ่ายที่ร้าน' : '-') : (b.pay.status === 'paid' ? '🔒 โอนแล้ว ' + b.pay.amount + ' ฿' : b.pay.status === 'review' ? 'รอตรวจสลิป' : 'ยังไม่ชำระ') + (b.noRefund ? ' · ไม่คืนเงิน' : '');
  const row = (label, value, bold) => ({ type: 'box', layout: 'baseline', spacing: 'md', contents: [{ type: 'text', text: label, size: 'sm', color: C.gray, flex: 2 }, { type: 'text', text: String(value || '-'), size: 'sm', color: '#0B1220', flex: 5, wrap: true, weight: bold ? 'bold' : 'regular' }] });
  const cut20 = t => { const a = Array.from(String(t)); return a.length <= 20 ? String(t) : a.slice(0, 19).join('') + '…'; };
  const btn = (label, act, id, style, color) => Object.assign({ type: 'button', style: style || 'primary', height: 'sm', action: { type: 'postback', label: cut20(label), data: pb(act, id), displayText: String(label).slice(0, 300) } }, color ? { color } : {});
  function bubble(head, color, sub, rows, buttons, note, photo) {
    const body = { type: 'box', layout: 'vertical', spacing: 'sm', contents: rows.slice() };
    if (note) body.contents.push({ type: 'text', text: note, size: 'xs', color: C.gray, wrap: true, margin: 'md' });
    const texts = [{ type: 'text', text: head, color: '#FFFFFF', weight: 'bold', size: 'md', wrap: true }, { type: 'text', text: sub, color: '#FFFFFFCC', size: 'xs', wrap: true, margin: 'xs' }];
    const hc = photo ? [{ type: 'box', layout: 'horizontal', spacing: 'md', alignItems: 'center', contents: [
      { type: 'box', layout: 'vertical', width: '48px', height: '48px', cornerRadius: '24px', borderWidth: '2px', borderColor: '#FFFFFF', flex: 0, contents: [{ type: 'image', url: photo, size: 'full', aspectMode: 'cover', aspectRatio: '1:1' }] },
      { type: 'box', layout: 'vertical', flex: 1, contents: texts }] }] : texts;
    const b = { type: 'bubble', size: 'kilo', header: { type: 'box', layout: 'vertical', backgroundColor: color, paddingAll: '14px', contents: hc }, body };
    if (buttons && buttons.length) b.footer = { type: 'box', layout: 'vertical', spacing: 'sm', contents: buttons };
    return b;
  }
  /* barber photo for LINE cards: the owner's app settings hold it; LINE needs a public https URL */
  async function photoUrl(barberId, cfg) {
    try {
      if (!cfg.appUrl || !/^https:\/\//.test(cfg.appUrl)) return '';
      const app = await db.getKv('appcfg'), br = app && app.cfg && (app.cfg.barbers || []).find(x => String(x.id) === String(barberId));
      if (!br || !/^data:image\/(jpeg|png);base64,/.test(br.photo || '')) return '';
      return new URL(cfg.appUrl).origin + '/api/app?a=photo&id=' + encodeURIComponent(barberId) + '&v=' + (app.at || 0);
    } catch (e) { return ''; }
  }
  async function photo(q) {
    const app = await db.getKv('appcfg'), br = app && app.cfg && (app.cfg.barbers || []).find(x => String(x.id) === String(q.id || ''));
    const m = br && /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(br.photo || ''); if (!m) return null;
    return { type: m[1], bytes: Buffer.from(m[2], 'base64') };
  }
  /* queue number of the day + loyalty stamps, shown on every LINE card */
  async function extrasFor(b, cfg) {
    const out = {};
    try {
      const day = (await db.bookingsForDate(b.date)).filter(x => x.status !== 'cancelled').sort((x, y) => x.start - y.start || String(x.id).localeCompare(String(y.id)));
      const i = day.findIndex(x => x.id === b.id); if (i >= 0) { out.qno = i + 1; out.qtot = day.length; }
    } catch (e) { log('qno', e.message); }
    const L = cfg.loyalty || {}, pk = normPhone(b.phone);
    if (L.active !== false && pk.length >= 9 && L.need > 0) {
      try {
        const svcs = L.services || ['cut', 'cutwash', 'fade'], ids = x => (x.services && x.services.length ? x.services : [x.serviceId]);
        const mine = await db.bookingsByPhone(pk);
        const earned = mine.filter(x => x.status === 'done' && !x.loyaltyRedeem && !x.pkgUse && ids(x).some(id => svcs.includes(id))).length;
        const used = mine.filter(x => x.loyaltyRedeem && ['confirmed', 'inprogress', 'done'].includes(x.status)).length;
        const bal = Math.max(0, earned - used * L.need);
        out.loy = { stamps: bal % L.need, need: L.need, rewards: Math.floor(bal / L.need), visits: mine.filter(x => x.status === 'done').length, redeem: !!b.loyaltyRedeem };
      } catch (e) { log('loy', e.message); }
    }
    return out;
  }
  const qTxt = x => x.qno ? 'คิวที่ ' + x.qno + (x.qtot ? ' จาก ' + x.qtot + ' คิววันนี้' : '') : '';
  const loyTxt = l => !l ? '' : (l.redeem ? 'ใช้สิทธิ์ตัดฟรีครั้งนี้ 🎁' : 'สะสม ' + l.stamps + '/' + l.need + ' แต้ม' + (l.rewards ? ' · มีสิทธิ์ตัดฟรี ' + l.rewards + ' ครั้ง' : '') + (l.visits ? ' · มาแล้ว ' + l.visits + ' ครั้ง' : ' · ลูกค้าใหม่'));
  const telBtn = b => normPhone(b.phone).length >= 9 ? [{ type: 'button', style: 'link', height: 'sm', action: { type: 'uri', label: 'โทรหา ' + cut20(b.name), uri: 'tel:' + normPhone(b.phone) } }] : [];
  function rowsFor(b, cfg, x = {}) {
    const r = [row('คิว', (qTxt(x) || '-') + ' · #' + b.id, true), row('ลูกค้า', b.name, true), row('เบอร์', b.phone || '-')];
    if (x.loy) r.push(row('แต้ม', loyTxt(x.loy)));
    if (b.note) r.push(row('หมายเหตุ', '📝 ' + b.note, true));
    if (b.refBy) r.push(row('เพื่อนชวนมา', b.refBy + ' (คนชวนได้ส่วนลดหลังตัดเสร็จ)'));
    if (b.refUse) r.push(row('ส่วนลด', 'ชวนเพื่อน -' + (b.discount || 0) + ' ฿'));
    if (b.accepted) r.push(row('สถานะ', '✅ รับคิวแล้ว' + (b.acceptedBy ? ' (' + b.acceptedBy + ')' : '')));
    r.push(row('บริการ', svcName(b, cfg)), row('เวลา', (b.date === todayKey() ? 'วันนี้ ' : thaiDate(b.date) + ' ') + fmt(b.start) + '–' + fmt(b.start + b.dur)), row('ราคา', priceOf(b, cfg) + ' ฿' + (b.discount ? ' (' + (b.promoTitle || 'โปร') + ')' : '')), row('ชำระ', payTxt(b)));
    return r;
  }
  async function bookingFlex(b, cfg, kind) {
    const x = await extrasFor(b, cfg);
    const bn = bname(b.barberId, cfg), late = cfg.lateMin != null ? cfg.lateMin : 15, nm = nowMin(), today = b.date === todayKey();
    let head, color, sub, buttons = [], note = '';
    if (kind === 'new') { head = '📅 คิวใหม่ ' + fmt(b.start) + ' ' + b.name; color = C.blue; sub = bn + ' · ' + (today ? 'วันนี้' : thaiDate(b.date)); if (!b.accepted && b.status === 'confirmed') buttons.push(btn('✅ รับคิว', 'accept', b.id, 'primary', C.green)); if (today && b.start - nm <= 30) buttons.push(btn('เริ่มตัด', 'start', b.id, b.accepted ? 'primary' : 'secondary', C.blue)); }
    else if (kind === 'due') { head = '⏰ ถึงคิว ' + fmt(b.start) + ' · ' + b.name; color = C.orange; sub = bn + (b.start > nm ? ' · อีก ' + (b.start - nm) + ' นาที' : ' · ถึงเวลาแล้ว'); buttons = [btn('เริ่มตัด', 'start', b.id, 'primary', C.blue), btn('ลูกค้าไม่มา', 'noshow', b.id, 'secondary')]; if (late > 0) note = 'ถ้าลูกค้ามาช้าเกิน ' + late + ' นาที (' + fmt(b.start + late) + ') ปล่อยคิวให้คนอื่นได้'; }
    else if (kind === 'late') { head = '⚠️ ' + b.name + ' เลยเวลา ' + late + ' นาที'; color = C.red; sub = bn + ' · นัด ' + fmt(b.start) + ' ยังไม่เริ่มตัด'; buttons = [btn('มาแล้ว เริ่มตัด', 'start', b.id, 'primary', C.blue), btn('ปล่อยคิวให้คนอื่น', 'release', b.id, 'primary', C.red)]; if (b.pay && b.pay.status === 'paid') note = 'ลูกค้าโอนแล้ว ถ้าปล่อยคิว ยอดจะเก็บเป็นเครดิตให้'; }
    else if (kind === 'next') { head = '➡️ คิวถัดไป ' + fmt(b.start) + ' · ' + b.name; color = C.blue; sub = bn + (b.start > nm ? ' · อีก ' + (b.start - nm) + ' นาที' : ' · ถึงเวลาแล้ว'); buttons = [btn('เริ่มตัด', 'start', b.id, 'primary', C.blue), btn('ลูกค้าไม่มา', 'noshow', b.id, 'secondary')]; }
    else { head = '❌ ลูกค้ายกเลิก ' + fmt(b.start) + ' ' + b.name; color = C.gray; sub = bn + ' · ช่วงนี้ว่างแล้ว'; }
    if (kind !== 'cancel') buttons.push(...telBtn(b));
    if (cfg.appUrl && /^https:\/\//.test(cfg.appUrl)) buttons.push({ type: 'button', style: 'link', height: 'sm', action: { type: 'uri', label: 'เปิดแอพ', uri: cfg.appUrl } });
    const qa = x.qno ? '[คิว ' + x.qno + '] ' : '', ph = await photoUrl(b.barberId, cfg);
    return { type: 'flex', altText: (qa + head + ' (' + svcName(b, cfg) + ')').slice(0, 400), contents: bubble(head, color, sub, rowsFor(b, cfg, x), buttons, note, ph) };
  }
  async function cutFlex(b, cfg, title) {
    const st = b.startedAt != null ? b.startedAt : nowMin(), x = await extrasFor(b, cfg);
    const rows = [row('คิว', (qTxt(x) || '-') + ' · #' + b.id, true), row('เบอร์', b.phone || '-')].concat(b.note ? [row('หมายเหตุ', '📝 ' + b.note, true)] : [], x.loy ? [row('แต้ม', loyTxt(x.loy) + (x.loy.redeem ? '' : ' (ตัดเสร็จได้ +1)'))] : [], [row('บริการ', svcName(b, cfg)), row('ราคา', priceOf(b, cfg) + ' ฿'), row('ชำระ', payTxt(b))]);
    return { type: 'flex', altText: 'กำลังตัด ' + b.name, contents: bubble(title || '✂️ เริ่มตัด ' + b.name, C.green, bname(b.barberId, cfg) + ' · เริ่ม ' + fmt(st) + ' · เสร็จประมาณ ' + fmt(st + b.dur),
      rows, [btn('ตัดเสร็จ', 'done', b.id, 'primary', C.green)], 'ตัดเสร็จแล้วกดปุ่มนี้ ระบบจะเปิดช่วงว่างให้ลูกค้าจองคิวด่วนทันที', await photoUrl(b.barberId, cfg)) };
  }
  // walk-in slip -> the barber who cut (or the owner/admins) confirms in LINE; follows the shop's group/personal setting
  async function notifyClaim(b, cfg) {
    const card = await slipFlex(b, cfg), img = slipImage(b), msg = img ? [card, img] : [card];
    card.altText = '🧾 ลูกค้าหน้าร้านส่งสลิป ' + b.name + ' ขอรับแต้ม'; setHead(card, '🧾 ตัดหน้าร้าน ส่งสลิป ' + ((b.pay && b.pay.amount) || '') + ' ฿');
    card.contents.body.contents.push({ type: 'text', text: 'เฉพาะ' + bname(b.barberId, cfg) + ' (ช่างที่ตัด) กดยืนยันได้', size: 'xs', color: C.gray, wrap: true, margin: 'md' });
    card.contents.footer.contents = [btn('ยืนยัน ลูกค้าได้แต้ม', 'claimok', b.id, 'primary', C.green), btn('สลิปไม่ถูกต้อง', 'claimno', b.id, 'secondary')].concat(telBtn(b));
    const mode = cfg.notifyTo || 'group', g = await db.getKv('lineGroup'), st = await db.listStaff();
    const br = st.find(s => s.staffId === b.barberId && s.lineUserId), ows = st.filter(s => s.role === 'owner' && s.lineUserId);
    let sent = false;
    if (g && g.id && mode !== 'personal') { await push(g.id, msg); sent = true; }
    if (mode !== 'group' || !sent) { const to = [br && br.lineUserId].concat(ows.map(o => o.lineUserId)).filter((v, i, a) => v && a.indexOf(v) === i); for (const u of to) { await push(u, msg); sent = true; } }
  }
  // the header's first text is nested inside a row when the barber has a photo: find the real text node
  function setHead(m, text) {
    const find = n => n && (n.type === 'text' ? n : (n.contents || []).reduce((f, c) => f || find(c), null));
    const t = find(m.contents.header); if (t) t.text = text;
  }
  function slipImage(b) {
    const u = b.pay && b.pay.slip;
    return /^https:\/\/.+\.(jpe?g|png)$/i.test(u || '') ? { type: 'image', originalContentUrl: u, previewImageUrl: u } : null;
  }
  async function slipFlex(b, cfg) {
    const m = await bookingFlex(b, cfg, 'new'), amt = (b.pay && b.pay.amount) || '';
    m.altText = '🧾 สลิปใหม่ ' + b.name + ' ' + amt + ' ฿';
    m.contents.header.backgroundColor = C.orange; setHead(m, '🧾 ลูกค้าส่งสลิป ' + amt + ' ฿');
    const fb = [btn('ยอดถูกต้อง ล็อกคิว', 'paid', b.id, 'primary', C.green)].concat(telBtn(b));
    if (b.pay && /^https:\/\//.test(b.pay.slip || '')) { fb.unshift({ type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: 'ดูสลิป', uri: b.pay.slip } }); if (/\.(jpg|png)$/i.test(b.pay.slip)) m.contents.hero = { type: 'image', url: b.pay.slip, size: 'full', aspectRatio: '3:4', aspectMode: 'fit', backgroundColor: '#F2EFEA' }; }
    m.contents.footer = { type: 'box', layout: 'vertical', spacing: 'sm', contents: fb };
    return m;
  }
  async function queueFlex(me, cfg) {
    const nm = nowMin();
    const mine = (await db.bookingsForDate(todayKey())).filter(b => (me.role === 'owner' || b.barberId === me.staffId) && blocking(b)).sort((a, b) => a.start - b.start);
    if (!mine.length) return textMsg('วันนี้ไม่มีคิวค้างแล้ว 🎉');
    const cut = mine.find(b => b.status === 'inprogress'), nx = mine.find(b => b.status === 'confirmed');
    const rows = mine.slice(0, 12).map(b => row(fmt(b.start), (b.status === 'inprogress' ? '✂️ ' : '') + b.name + ' · ' + svcName(b, cfg) + (me.role === 'owner' ? ' (' + bname(b.barberId, cfg) + ')' : '')));
    const buttons = cut && me.role !== 'owner' ? [btn('ตัดเสร็จ ' + cut.name, 'done', cut.id, 'primary', C.green)] : nx ? [btn('เริ่มตัด ' + nx.name + ' ' + fmt(nx.start), 'start', nx.id, 'primary', C.blue)] : [];
    return { type: 'flex', altText: 'คิววันนี้ ' + mine.length + ' คิว', contents: bubble('📋 คิววันนี้ ' + mine.length + ' คิว', C.blue, (me.role === 'owner' ? 'ทั้งร้าน' : me.name) + ' · ตอนนี้ ' + fmt(nm), rows, buttons) };
  }

  /* ---------- routing ---------- */
  async function appGet(q, ctx = {}) {
    if (q.a === 'list') return list(q);
    if (q.a === 'ping') return { ok: true, version: VERSION, staff: isStaff(q.key), line: !!env.LINE_TOKEN };
    if (q.a === 'health') return health(ctx);
    if (q.a === 'appcfg') return { ok: true, app: (await db.getKv('appcfg')) || null };
    if (q.a === 'members') return memberCounts();
    if (q.a === 'gfx_idx') return gfxIdx();
    if (q.a === 'gfx_get') return gfxGet(q);
    if (q.a === 'tick') { requireStaff(q.key); return tick(); }
    return { ok: true, name: 'DI-CUT booking backend', version: VERSION };
  }
  /* ---------- AI hairstyle try-on: the customer's selfie + a style -> a realistic photo of them with that cut (nothing is stored) ---------- */
  const TRYON_MODELS = { fast: 'google/gemini-2.5-flash-image', sharp: 'google/gemini-3.1-flash-image' };
  async function tryOn(body, ctx = {}) {
    const cfg = await getCfg(), T = cfg.tryon || {};
    if (T.on === false) return { ok: false, why: 'off' };
    const photo = String(body.photo || ''), ref = String(body.ref || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/.test(photo) || photo.length > 2.6e6) return { ok: false, why: 'photo' };
    if (ref && (!/^data:image\/(jpeg|png|webp);base64,/.test(ref) || ref.length > 2.6e6)) return { ok: false, why: 'photo' };
    const style = String(body.style || '').trim().slice(0, 300);
    if (!style && !ref) return { ok: false, why: 'style' };
    const key = env.AI_GATEWAY_API_KEY || ctx.oidc || env.VERCEL_OIDC_TOKEN;
    if (!key) return { ok: false, why: 'nokey' };
    // fair use: a few tries per person per day, and a cap for the whole shop per day
    const day = todayKey(), who = normPhone(body.phone) || String(body.dev || '').replace(/[^\w-]/g, '').slice(0, 40) || 'anon';
    const isStaffReq = isStaff(body.key), per = +T.perDay > 0 ? +T.perDay : 3, cap = +T.daily > 0 ? +T.daily : 40;
    const use = (await db.getKv('tryon:' + day)) || { n: 0, by: {} };
    if (!isStaffReq && (use.by[who] || 0) >= per) return { ok: false, why: 'limit', per };
    if (use.n >= cap) return { ok: false, why: 'cap' };
    const keepColour = /สี|color|colour|ทำสี|ย้อม|blonde|บลอนด์/i.test(style) ? '' : ' Keep the natural hair colour.';
    const prompt = 'Edit the FIRST photo. Change ONLY the hairstyle of the person' + (style ? ' to: ' + style + '.' : '.') +
      (ref ? ' Copy the haircut from the SECOND photo exactly (cut shape, length on top and sides, fade or taper, fringe, parting, texture and volume). Use the second photo only for the hair; never copy that person\'s face.' : '') +
      ' Keep everything else identical: the same person with the same face, facial features, eyes, nose, mouth, skin tone, age, expression, head shape, ears, facial hair, glasses, clothes, background, lighting and camera angle.' + keepColour +
      ' The result must look like a real, unedited phone photo: natural hairline, realistic individual strands, correct shadows on the forehead and ears. Do not beautify, do not change the face, no text, no watermark. Return one image.';
    const content = [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: photo } }];
    if (ref) content.push({ type: 'image_url', image_url: { url: ref } });
    let r, j;
    try {
      r = await fetchImpl('https://ai-gateway.vercel.sh/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: TRYON_MODELS[T.model] || TRYON_MODELS.fast, messages: [{ role: 'user', content }], modalities: ['text', 'image'], stream: false }) });
      j = await r.json().catch(() => ({}));
    } catch (e) { log('tryon', e.message); return { ok: false, why: 'fail' }; }
    if (!r.ok) { log('tryon', r.status, JSON.stringify(j).slice(0, 300)); const em = String((j && j.error && (j.error.message || j.error)) || '').slice(0, 200); return { ok: false, why: r.status === 401 || r.status === 403 ? (/credit|card|payment|billing/i.test(em) ? 'credit' : 'auth') : r.status === 402 ? 'credit' : r.status === 429 ? 'busy' : 'fail', status: r.status, msg: em }; }
    const msg = ((j.choices || [])[0] || {}).message || {}, img = ((msg.images || [])[0] || {}).image_url;
    if (!img || !img.url) return { ok: false, why: 'noimage', note: String(msg.content || '').slice(0, 200) };
    use.n++; use.by[who] = (use.by[who] || 0) + 1; await db.setKv('tryon:' + day, use);
    return { ok: true, image: img.url, left: isStaffReq ? null : Math.max(0, per - use.by[who]) };
  }
  async function tryOnStats(body) { requireStaff(body.key); const u = (await db.getKv('tryon:' + todayKey())) || { n: 0, by: {} }; return { ok: true, today: u.n, people: Object.keys(u.by).length }; }
  async function appPost(body, ctx = {}) {
    switch (body.a) {
      case 'create': return create(body);
      case 'put': return put(body);
      case 'cancel': return cancel(body);
      case 'slip': return slip(body);
      case 'mine': return mine(body);
      case 'review': return review(body);
      case 'reviews': return reviews(body);
      case 'join': return join(body);
      case 'refcheck': return refCheck(body);
      case 'refbal': return refBalance(body.phone);
      case 'pushkey': return pushKey();
      case 'pushsub': return pushSub(body);
      case 'pushoff': return pushOff(body);
      case 'pushsubstaff': return pushSubStaff(body);
      case 'lineresend': return lineResend(body);
      case 'tryon': return tryOn(body, ctx);
      case 'tryonstats': return tryOnStats(body);
      case 'pkbuy': return pkBuy(body);
      case 'pksell': return pkSell(body);
      case 'pkconfirm': return pkConfirm(body);
      case 'pklist': return pkList(body);
      case 'pkpending': return pkPending(body);
      case 'pkredeem': return pkRedeem(body);
      case 'vclaim': return vClaim(body);
      case 'vlist': return vList(body);
      case 'vcheck': return vCheck(body);
      case 'vuse': return vUse(body);
      case 'members_list': requireStaff(body.key); return { ok: true, members: await db.listMembers() };
      case 'login': return login(body);
      case 'gfx_put': return gfxPut(body);
      case 'chat_send': return chatSend(body);
      case 'chat_get': return chatGet(body);
      case 'chat_list': return chatList(body);
      case 'chat_read': return chatRead(body);
      case 'chat_reply': return chatReply(body);
      case 'config': return config(body);
      case 'staff': requireStaff(body.key); return { ok: true, staff: await staffPublic(), group: await groupInfo() };
      case 'group': return group(body);
      case 'test': return test(body);
      case 'unlink': return unlink(body);
      case 'appcfg': return saveAppCfg(body);
      default: throw httpErr('unknown action');
    }
  }
  return { photo, appGet, appPost, handleLine, verifyLine, tick, health, sign, isCron: k => !!env.CRON_SECRET && safeEq(k, env.CRON_SECRET), todayKey, nowMin };
}

export function httpErr(msg, status = 400) { const e = new Error(msg); e.status = status; return e; }

/* ---------- Web handler wrappers (used by api/*.mjs) ---------- */
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store' };
export const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS) });
export const preflight = () => new Response(null, { status: 204, headers: CORS });
export async function guard(fn) {
  try { return json(await fn()); }
  catch (e) { const st = e.status || 500; if (st >= 500 && st !== 503) console.error(e); return json({ ok: false, error: st === 503 || st < 500 ? e.message : 'server error' }, st >= 500 ? st : 200); }
}
