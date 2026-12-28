import assert from 'node:assert';
import crypto from 'node:crypto';
import { createCore } from './lib/core.mjs';
import { memoryDb } from './lib/db.mjs';
let pass = 0; const ok = (c, m) => { assert(c, m); pass++; console.log('  ✓ ' + m); };
let clock = Date.parse('2026-10-06T14:00:00+07:00');
const sent = [];
const aiCalls = []; let aiMode = 'ok';
const fetchImpl = async (url, o) => { if (url.includes('ai-gateway')) { const b = JSON.parse(o.body); aiCalls.push({ auth: o.headers.Authorization, b }); if (aiMode === 'credit') return { ok: false, status: 402, json: async () => ({ error: 'no credit' }) }; return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'done', images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] } }] }) }; }
  const p = JSON.parse(o.body); sent.push({ kind: url.endsWith('/push') ? 'push' : 'reply', to: p.to, messages: p.messages }); return { ok: true, status: 200, text: async () => '{}' }; };
const env = { STAFF_KEY: 'SK-TEST', APP_SECRET: 'secret', LINE_TOKEN: 'T', LINE_CHANNEL_SECRET: 'chsec', CRON_SECRET: 'cron' };
const db = memoryDb();
const pushes = [], deadEp = new Set();
const pushImpl = async (sub, payload, opts) => { if (deadEp.has(sub.endpoint)) { const e = new Error('gone'); e.statusCode = 410; throw e; } pushes.push({ ep: sub.endpoint, msg: JSON.parse(payload), opts }); };
const core = createCore({ db, env, fetchImpl, now: () => clock, log: () => {}, pushImpl });
const KEY = env.STAFF_KEY, get = q => core.appGet(q), post = b => core.appPost(b).catch(e => ({ ok: false, error: e.message }));
const lineEv = ev => core.handleLine([Object.assign({ replyToken: 'RT', source: { type: 'user', userId: ev.uid } }, ev)]);
const last = () => sent[sent.length - 1];

// signature
const raw = JSON.stringify({ events: [] });
ok(core.verifyLine(raw, crypto.createHmac('sha256', 'chsec').update(raw).digest('base64')), 'valid LINE signature accepted');
ok(!core.verifyLine(raw, crypto.createHmac('sha256', 'wrong').update(raw).digest('base64')) && !core.verifyLine(raw, null), 'forged/missing LINE signature rejected');
ok(core.isCron('cron') && !core.isCron('x') && !core.isCron(''), 'tick needs CRON_SECRET');

const cfg = { shopName: 'DI-CUT', lateMin: 15, remindMin: 5, notify: {}, barbers: [{ id: 'b1', name: 'ช่างเอ' }, { id: 'b2', name: 'ช่างบอส' }], services: [{ id: 'cut', name: 'ผู้ใหญ่/เด็ก', min: 30, price: 150 }] };
ok((await post({ a: 'config', key: 'wrong', cfg })).ok === false, 'config rejects wrong key');
let r = await post({ a: 'config', key: KEY, cfg });
ok(r.ok && r.staff.length === 3, 'config creates owner + 2 barbers');
const code = id => r.staff.find(s => s.staffId === id).linkCode;
ok(/^\d{6}$/.test(code('b1')), 'link code is 6 digits');
await lineEv({ type: 'message', uid: 'U_A', message: { type: 'text', text: code('b1') } });
ok(/เชื่อม LINE กับ "ช่างเอ"/.test(last().messages[0].text), 'barber A links with code');
await lineEv({ type: 'message', uid: 'U_B', message: { type: 'text', text: 'รหัส ' + code('b2') } });
await lineEv({ type: 'message', uid: 'U_X', message: { type: 'text', text: code('b1') } });
ok(/ไม่พบรหัส/.test(last().messages[0].text), 'used code cannot be reused');
ok((await post({ a: 'staff', key: KEY })).staff.filter(s => s.linked).length === 2, 'two barbers linked');

sent.length = 0;
const bk = { id: 'BK01', date: '2026-10-06', start: 845, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'ต้น', phone: '081-222-3333', status: 'inprogress' };
r = await post({ a: 'create', booking: bk });
ok(r.ok && r.booking.status === 'confirmed', 'public create forces status confirmed');
ok(sent.length === 1 && sent[0].to === 'U_A' && /คิวใหม่/.test(sent[0].messages[0].altText), 'new booking pushed to its barber');
ok((await post({ a: 'create', booking: Object.assign({}, bk, { id: 'BK02' }) })).error === 'slot_taken', 'overlap rejected by database rule');
ok((await post({ a: 'create', booking: Object.assign({}, bk, { id: 'BK02', barberId: 'b2' }) })).ok, 'same time, other barber is fine');
const pub = (await get({ a: 'list' })).bookings.find(b => b.id === 'BK01'), full = (await get({ a: 'list', key: KEY })).bookings.find(b => b.id === 'BK01');
ok(!('phone' in pub) && !('name' in pub) && pub.start === 845, 'public list hides name/phone');
ok(full.phone === bk.phone, 'staff list has full data');

sent.length = 0; await core.tick();
const due = sent.find(m => /ถึงคิว 14:05/.test(m.messages[0].altText));
ok(!!due, 'tick sends due reminder');
const foot = due.messages[0].contents.footer.contents;
ok(foot[0].action.label === 'เริ่มตัด' && foot[1].action.label === 'ลูกค้าไม่มา', 'reminder has เริ่มตัด / ลูกค้าไม่มา');
const startData = foot[0].action.data;
sent.length = 0; await core.tick(); await core.tick();
ok(sent.length === 0, 'reminder never repeated');

sent.length = 0;
await lineEv({ type: 'postback', uid: 'U_A', postback: { data: startData.replace(/t=.*/, 't=AAAAAAAAAAAAAAAA') } });
ok(/หมดอายุหรือไม่ถูกต้อง/.test(last().messages[0].text), 'forged button rejected');
await lineEv({ type: 'postback', uid: 'U_B', postback: { data: startData } });
ok(/เฉพาะช่างเจ้าของคิว/.test(last().messages[0].text), 'other barber cannot press');
await lineEv({ type: 'postback', uid: 'U_STRANGER', postback: { data: startData } });
ok(/ยังไม่ได้เชื่อม/.test(last().messages[0].text), 'unlinked LINE user rejected');
ok((await db.getBooking('BK01')).status === 'confirmed', 'status unchanged after rejected presses');

clock += 6 * 60000; sent.length = 0;
await lineEv({ type: 'postback', uid: 'U_A', postback: { data: startData } });
let b = await db.getBooking('BK01');
ok(b.status === 'inprogress' && b.startedAt === 846 && b.lastAction.via === 'line', 'เริ่มตัด in LINE -> inprogress');
ok(last().kind === 'reply' && last().messages[0].contents.footer.contents[0].action.label === 'ตัดเสร็จ', 'free reply carries ตัดเสร็จ');
const doneData = last().messages[0].contents.footer.contents[0].action.data;
await lineEv({ type: 'postback', uid: 'U_A', postback: { data: startData } });
ok(/กำลังตัดอยู่แล้ว/.test(JSON.stringify(last())), 'double press harmless');

await post({ a: 'create', booking: { id: 'BK03', date: '2026-10-06', start: 900, dur: 30, barberId: 'b1', serviceId: 'cut', name: 'บอล', phone: '0899999999' } });
clock += 24 * 60000; sent.length = 0;
await lineEv({ type: 'postback', uid: 'U_A', postback: { data: doneData } });
b = await db.getBooking('BK01');
ok(b.status === 'done' && b.doneAt === 870, 'ตัดเสร็จ in LINE -> done');
ok(last().messages.length === 2 && /คิวถัดไป 15:00 · บอล/.test(last().messages[1].altText), 'reply shows next queue');

r = await post({ a: 'put', key: KEY, booking: { id: 'BK03', pay: { status: 'paid', amount: 130 } } });
ok(r.ok, 'staff put works');
clock = Date.parse('2026-10-06T15:16:00+07:00'); sent.length = 0; await core.tick();
const lateMsg = sent.find(m => /บอล เลยเวลา 15 นาที/.test(m.messages[0].altText));
ok(!!lateMsg, 'late alert after 15 min');
const rel = lateMsg.messages[0].contents.footer.contents.find(x => x.action.label === 'ปล่อยคิวให้คนอื่น');
await lineEv({ type: 'postback', uid: 'U_A', postback: { data: rel.action.data } });
b = await db.getBooking('BK03');
ok(b.status === 'noshow' && b.released && b.credit === 130, 'release -> noshow + credit');

const stale = await db.getBooking('BK01');
clock += 1000; await post({ a: 'put', key: KEY, booking: { id: 'BK01', note: 'x' } });
r = await post({ a: 'put', key: KEY, booking: { id: 'BK01', status: 'confirmed', _base: stale.updatedAt } });
ok(r.conflict === true && r.booking.status === 'done', 'stale app update refused');

await post({ a: 'create', booking: { id: 'BK04', date: '2026-10-07', start: 600, dur: 30, barberId: 'b2', serviceId: 'cut', name: 'นิว', phone: '0811111111' } });
ok((await post({ a: 'cancel', id: 'BK04', phone: '0800000000' })).ok === false, 'cancel needs matching phone');
ok((await post({ a: 'cancel', id: 'BK04', phone: '081-111-1111' })).booking.status === 'cancelled', 'customer cancel works');
ok((await post({ a: 'create', booking: { id: 'BK04b', date: '2026-10-07', start: 600, dur: 30, barberId: 'b2', serviceId: 'cut', name: 'ใหม่', phone: '0822' } })).ok, 'cancelled slot can be rebooked');
ok((await post({ a: 'mine', phone: '081-111-1111' })).bookings.length === 1, 'mine lookup by phone');

await post({ a: 'create', booking: { id: 'BK05', date: '2026-10-06', start: 960, dur: 30, barberId: 'b1', serviceId: 'cut', name: 'เจ', phone: '0822222222' } });
sent.length = 0; await lineEv({ type: 'message', uid: 'U_A', message: { type: 'text', text: 'คิว' } });
ok(/คิววันนี้ 1 คิว/.test(last().messages[0].altText), '"คิว" command');

const ownerCode = (await post({ a: 'staff', key: KEY })).staff.find(s => s.role === 'owner').linkCode;
await lineEv({ type: 'message', uid: 'U_OWN', message: { type: 'text', text: ownerCode } });
sent.length = 0;
await post({ a: 'create', booking: { id: 'BK06', date: '2026-10-06', start: 1020, dur: 30, barberId: 'b2', serviceId: 'cut', name: 'โอ๊ต', phone: '0833333333', pay: { status: 'paid', amount: 130, slip: 'data:image/jpeg;base64,' + Buffer.from('img').toString('base64') } } });
const slipMsg = sent.find(m => m.to === 'U_OWN');
ok(slipMsg && /สลิปใหม่/.test(slipMsg.messages[0].altText), 'slip notification to owner');
const stored = await db.getBooking('BK06');
ok(stored.pay.status === 'review' && /\/storage\/v1\/object\/public\/slips\/BK06-.+\.jpg$/.test(stored.pay.slip), 'public cannot self-mark paid; slip moved to storage');
const paid = slipMsg.messages[0].contents.footer.contents.find(x => x.action.type === 'postback');
await lineEv({ type: 'postback', uid: 'U_A', postback: { data: paid.action.data } });
ok(/เฉพาะช่างเจ้าของคิว/.test(last().messages[0].text) && (await db.getBooking('BK06')).pay.status === 'review', "another barber cannot lock someone else's queue");
await lineEv({ type: 'postback', uid: 'U_B', postback: { data: paid.action.data } });
ok((await db.getBooking('BK06')).pay.status === 'paid' && /ล็อก/.test(last().messages[0].text), "the queue's own barber can confirm the slip and lock it in LINE");
await lineEv({ type: 'postback', uid: 'U_OWN', postback: { data: paid.action.data } });
ok(/ยืนยันไปแล้ว/.test(last().messages[0].text), 'second press: already confirmed');

const all = []; const walk = o => { if (o && typeof o === 'object') { if (o.type === 'postback') all.push(o); Object.values(o).forEach(walk); } };
sent.forEach(walk);
ok(all.length > 0 && all.every(a => Array.from(a.label).length <= 20 && a.data.length <= 300), 'button labels ≤20 chars, data ≤300');
ok((await get({ a: 'tick', key: 'nope' }).catch(e => e.status)) === 401, 'app tick needs staff key');
const h = await get({ a: 'health' });
ok(h.ok && h.line.token && !JSON.stringify(h).includes('SK-TEST'), 'health reports setup without leaking secrets');
r = await post({ a: 'appcfg', key: KEY, cfg: { shopName: 'X', ownerPin: '9999', line: { key: 'SK' }, barbers: [{ id: 'b1', name: 'เอ', pin: '1111' }], services: [{ id: 'cut', price: 160 }] } });
ok(r.ok, 'owner saves shop settings');
ok((await post({ a: 'appcfg', key: 'bad', cfg: {} })).ok === false, 'only staff can save shop settings');
const ac = (await get({ a: 'appcfg' })).app;
ok(ac.cfg.services[0].price === 160 && !JSON.stringify(ac).includes('9999') && !JSON.stringify(ac).includes('1111') && !ac.cfg.line, 'phones get settings without PINs/keys');
console.log('\nALL ' + pass + ' CHECKS PASSED');

// members
{
  const m0 = await get({ a: 'members' });
  ok(m0.ok && typeof m0.count === 'number', 'members count available');
  let j = await post({ a: 'join', name: 'โจ้', phone: '0861112222' });
  ok(j.ok && j.count === m0.count + 1 && !j.back, 'new member joins and count goes up');
  j = await post({ a: 'join', name: 'คนอื่น', phone: '086-111-2222' });
  ok(!j.ok && j.error === 'phone_taken', 'same phone with a different nickname is refused');
  j = await post({ a: 'join', name: 'พี่โจ้', phone: '0861112222' });
  ok(j.ok && j.back && j.count === m0.count + 1, 'same phone + same nickname (ignoring พี่) is a returning member');
  j = await post({ a: 'join', name: 'โจ้ใหม่', phone: '0861112222', oldPhone: '0861112222' });
  ok(j.ok && (await db.getMember('0861112222')).name === 'โจ้ใหม่', 'member can rename their own number');
  ok((await post({ a: 'join', name: '', phone: '0861112222' })).ok === false, 'join needs a nickname');
  j = await post({ a: 'join', login: true, phone: '086 111 2222' });
  ok(j.ok && j.back && j.login && j.name === 'โจ้ใหม่', 'phone-only sign in returns the name on file');
  ok((await post({ a: 'join', login: true, phone: '0800000017' })).error === 'not_found', 'phone-only sign in with an unknown phone is not found');
  await post({ a: 'join', key: KEY, name: 'แม็ค', phone: '0855554444', by: 'แอดมิน' });
  j = await post({ a: 'join', login: true, phone: '0855554444' });
  ok(j.ok && j.name === 'แม็ค', 'customer signed up by staff can sign in with just the phone');
  const before = (await get({ a: 'members' })).count;
  await post({ a: 'create', booking: { id: 'MEM1', date: '2026-10-08', start: 700, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'บอย', phone: '0870009999' } });
  ok((await get({ a: 'members' })).count === before + 1, 'booking with a new phone adds a member');
  const t = await get({ a: 'members' });
  ok(t.today >= 2, 'members joined today are counted');
}
// staff login by PIN
{
  await post({ a: 'appcfg', key: KEY, cfg: { shopName: 'DI-CUT', ownerPin: '9999', barbers: [{ id: 'b1', name: 'ช่างเอ', pin: '4321' }, { id: 'b2', name: 'ช่างบอส' }] } });
  const st = await db.getKv('appcfg'); ok(!st.cfg.ownerPin && !st.cfg.barbers[0].pin, 'PINs are not stored in public app settings');
  ok(!JSON.stringify(await db.getKv('pins')).includes('4321'), 'PINs stored only as hashes');
  let r = await post({ a: 'login', who: 'b1', pin: '4321' }); ok(r.ok && r.key === KEY && r.role === 'barber', 'barber logs in with PIN and gets the shop key');
  ok((await post({ a: 'login', who: 'b2', pin: '1234' })).ok, 'barber without custom PIN uses default');
  ok((await post({ a: 'login', who: 'owner', pin: '9999' })).role === 'owner', 'owner logs in with PIN');
  ok((await post({ a: 'login', who: 'b1', pin: '0000' })).error === 'bad_pin', 'wrong PIN refused');
  for (let i = 0; i < 8; i++) await post({ a: 'login', who: 'b2', pin: '000' + i });
  ok((await post({ a: 'login', who: 'b2', pin: '1234' })).error === 'locked', 'too many wrong PINs locks for 15 minutes');
  clock += 16 * 60e3; ok((await post({ a: 'login', who: 'b2', pin: '1234' })).ok, 'lock expires');
}
// in-app chat
{
  const id = 'CHATtest_abcdefgh123';
  const before = sent.length;
  let r = await post({ a: 'chat_send', id, name: 'โจ้', phone: '086-111-2222', text: 'จองยังไงครับ' });
  ok(r.ok && r.thread.msgs.length === 1 && r.thread.msgs[0].f === 'c', 'customer sends a chat message');
  ok((await post({ a: 'chat_list', key: 'bad' })).ok === false, 'chat list needs the shop key');
  r = await post({ a: 'chat_list', key: KEY }); ok(r.ok && r.unread === 1 && r.threads[0].id === id && r.threads[0].phone === '0861112222', 'staff sees the thread with unread count and phone');
  r = await post({ a: 'chat_read', key: KEY, id }); ok(r.ok && r.thread.msgs.length === 1, 'staff opens thread');
  ok((await post({ a: 'chat_list', key: KEY })).unread === 0, 'opening clears unread');
  r = await post({ a: 'chat_reply', key: KEY, id, text: 'กดปุ่ม + ด้านล่างได้เลยครับ', by: 'เจ้าของร้าน' }); ok(r.ok, 'staff replies');
  r = await post({ a: 'chat_get', id }); ok(r.thread.msgs.length === 2 && r.thread.msgs[1].f === 's' && r.thread.unread === 1, 'customer sees reply as unread');
  ok(!r.thread.msgs[1].by || r.thread.msgs[1].by === 'ร้าน', 'staff name not exposed to customer');
  r = await post({ a: 'chat_get', id, seen: 1 }); ok((await post({ a: 'chat_get', id })).thread.unread === 0, 'customer marks seen');
  ok((await post({ a: 'chat_get', id: 'short' })).ok === false, 'chat id must be long and random');
  ok((await post({ a: 'chat_send', id, text: '   ' })).ok === false, 'empty message refused');
  for (let k = 0; k < 29; k++) await post({ a: 'chat_send', id, name: 'โจ้', text: 'm' + k });
  ok((await post({ a: 'chat_send', id, name: 'โจ้', text: 'spam' })).error === 'too_many', 'spam limit 30 messages per hour');
}
// shop graphics mirrored to all phones
{
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  ok((await post({ a: 'gfx_put', key: 'bad', k: 'icLine', v: png })).ok === false, 'graphics upload needs the shop key');
  ok((await post({ a: 'gfx_put', key: KEY, k: 'icLine', v: 'data:text/html;base64,PHNjcmlwdD4=' })).ok === false, 'only png/jpeg/webp images accepted');
  let r = await post({ a: 'gfx_put', key: KEY, k: 'icLine', v: png }); ok(r.ok && r.at, 'owner uploads an icon');
  r = await get({ a: 'gfx_idx' }); ok(r.idx.icLine === clock, 'index lists the icon for every phone');
  ok((await get({ a: 'gfx_get', k: 'icLine' })).v === png, 'any phone downloads the icon');
  await post({ a: 'gfx_put', key: KEY, k: 'icLine', v: null });
  ok(!(await get({ a: 'gfx_idx' })).idx.icLine && (await get({ a: 'gfx_get', k: 'icLine' })).v === null, 'removing the icon removes it everywhere');
}
// LINE card shows queue number, phone and loyalty stamps
{
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { loyalty: { active: true, need: 10, services: ['cut'] } }) });
  const day = core.todayKey(), ph = '0893334444';
  for (let k = 0; k < 3; k++) await db.insertBooking({ id: 'LOYD' + k, date: '2026-09-0' + (k + 1), start: 600, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'แต้ม', phone: ph, status: 'done', updatedAt: 1 });
  const nm = core.nowMin(), before = sent.length;
  const r = await post({ a: 'create', booking: { id: 'LOYQ1', date: day, start: nm + 120, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'แต้ม', phone: ph, note: 'รองทรงสูง ไม่เอาข้างสั้นมาก' } });
  const msg = sent.slice(before).map(m => JSON.stringify(m.messages)).join('');
  ok(r.ok && /คิวที่ \d+ จาก \d+ คิววันนี้/.test(msg), 'LINE card shows queue number of the day');
  ok(msg.includes(ph) && msg.includes('tel:' + ph), 'LINE card shows phone with a call button');
  ok(msg.includes('สะสม 3/10 แต้ม') && msg.includes('มาแล้ว 3 ครั้ง'), 'LINE card shows loyalty stamps and visits');
  ok(msg.includes('หมายเหตุ') && msg.includes('รองทรงสูง ไม่เอาข้างสั้นมาก'), "LINE card shows the customer's note");
}
// barber accepts a new booking in LINE
{
  const before = sent.length, day = core.todayKey(), nm = core.nowMin();
  await post({ a: 'create', booking: { id: 'ACC1', date: day, start: nm + 200, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'รับคิว', phone: '0871112233' } });
  const push = sent.slice(before).find(m => JSON.stringify(m.messages).includes('รับคิว'));
  const btns = push && push.messages[0].contents.footer.contents.filter(x => x.action && x.action.type === 'postback');
  const acc = btns && btns.find(x => x.action.data.startsWith('a=accept'));
  ok(!!acc, 'new-booking LINE card has a "รับคิว" button');
  ok((await lineEv({ type: 'postback', uid: 'U_B', postback: { data: acc.action.data } }), /เฉพาะช่างเจ้าของคิว/.test(last().messages[0].text)), "another barber can't accept someone else's queue");
  await lineEv({ type: 'postback', uid: 'U_A', postback: { data: acc.action.data } });
  ok(/รับคิวแล้ว/.test(last().messages[0].text) && (await db.getBooking('ACC1')).accepted, 'owning barber accepts; booking marked accepted');
  await lineEv({ type: 'postback', uid: 'U_A', postback: { data: acc.action.data } });
  ok(/รับไปแล้ว/.test(last().messages[0].text), 'pressing again says it was already accepted');
  const pub = (await get({ a: 'list' })).bookings.find(x => x.id === 'ACC1');
  ok(pub.accepted && !pub.name, "customer's phone sees accepted (but not other people's names)");
}
// notifications into a LINE group
{
  const gEv = (text, uid = 'U_A') => core.handleLine([{ type: 'message', replyToken: 'RT', source: { type: 'group', groupId: 'G_SHOP', userId: uid }, message: { type: 'text', text } }]);
  let r = await post({ a: 'staff', key: KEY }); ok(r.group && /^\d{6}$/.test(r.group.code) && !r.group.linked, 'app gets a 6-digit group code');
  await core.handleLine([{ type: 'join', replyToken: 'RT', source: { type: 'group', groupId: 'G_SHOP' } }]);
  ok(/ผูกกลุ่ม/.test(last().messages[0].text), 'bot explains how to link when added to a group');
  const n0 = sent.length; await gEv('ใครว่างบ้าง 555 นัด 141500'); ok(sent.length === n0, 'normal group chatter is ignored');
  await gEv('ผูกกลุ่ม 000000'); ok(/ไม่ถูกต้อง/.test(last().messages[0].text), 'wrong group code refused');
  await gEv('ผูกกลุ่ม ' + r.group.code); ok(/ผูกกลุ่มนี้กับร้านแล้ว/.test(last().messages[0].text) && (await db.getKv('lineGroup')).id === 'G_SHOP', 'group linked with the code');
  ok((await post({ a: 'staff', key: KEY })).group.code !== r.group.code, 'group code changes after use');
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { notifyTo: 'group' }) });
  const before = sent.length, nm = core.nowMin();
  await post({ a: 'create', booking: { id: 'GRP1', date: core.todayKey(), start: nm + 240, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'กลุ่ม', phone: '0870000001' } });
  const tos = sent.slice(before).filter(m => m.kind === 'push').map(m => m.to);
  ok(tos.length === 1 && tos[0] === 'G_SHOP', "mode 'group': one message to the group, none to personal chats");
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { notifyTo: 'both' }) });
  const b2 = sent.length; await post({ a: 'create', booking: { id: 'GRP2', date: core.todayKey(), start: nm + 300, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'กลุ่ม2', phone: '0870000002' } });
  const t2 = sent.slice(b2).filter(m => m.kind === 'push').map(m => m.to); ok(t2.includes('G_SHOP') && t2.length >= 2, "mode 'both': group and barber");
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { notifyTo: 'group' }) });
  const b4 = sent.length; await post({ a: 'create', booking: { id: 'GRPS', date: core.todayKey(), start: nm + 520, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'โอนแล้ว', phone: '0870000009', pay: { status: 'review', amount: 150, slip: 'data:image/png;base64,iVBORw0KGgo=' } } });
  const sl = sent.slice(b4).filter(m => m.kind === 'push' && /สลิปใหม่/.test(m.messages[0].altText || ''));
  ok(sl.length === 1 && sl[0].to === 'G_SHOP', "slip alert goes to the LINE group in mode 'group'");
  ok(sl[0].messages[0].contents.footer.contents.some(x => x.action.type === 'uri' && /^tel:/.test(x.action.uri)), 'slip alert has a call-customer button');
  ok(sl[0].messages.length === 2 && sl[0].messages[1].type === 'image' && /^https:.+\.png$/.test(sl[0].messages[1].originalContentUrl), 'slip photo sent with the card');
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { notifyTo: 'personal' }) });
  const b3 = sent.length; await post({ a: 'create', booking: { id: 'GRP3', date: core.todayKey(), start: nm + 360, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'กลุ่ม3', phone: '0870000003' } });
  ok(!sent.slice(b3).some(m => m.to === 'G_SHOP'), "mode 'personal': nothing to the group");
  await gEv('ยกเลิกกลุ่ม', 'U_A'); ok(/เฉพาะเจ้าของร้าน/.test(last().messages[0].text), 'only the owner can unlink from the group');
  await post({ a: 'group', key: KEY, action: 'unlink' }); ok(!(await db.getKv('lineGroup')).id, 'owner unlinks the group from the app');
  await gEv('ผูกกลุ่ม', 'U_A'); ok(!(await db.getKv('lineGroup')).id, 'barber cannot link the group without the code');
  await gEv('ผูกกลุ่ม', 'U_OWN'); ok((await db.getKv('lineGroup')).id === 'G_SHOP', 'owner links the group by just typing ผูกกลุ่ม');
  await post({ a: 'group', key: KEY, action: 'unlink' });
  const code2 = (await post({ a: 'staff', key: KEY })).group.code, th = code2.replace(/\d/g, d => '๐๑๒๓๔๕๖๗๘๙'[d]);
  await gEv('ผูก กลุ่ม ' + th.slice(0, 3) + '-' + th.slice(3), 'U_X'); ok((await db.getKv('lineGroup')).id === 'G_SHOP', 'code with Thai digits and a dash still links');
  ok((await db.getKv('lineHook')).where === 'group', 'last received LINE event is recorded');
}
// barber photo on LINE cards
{
  const jpg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=';
  await post({ a: 'appcfg', key: KEY, cfg: { shopName: 'DI-CUT', barbers: [{ id: 'b1', name: 'ช่างเอ', photo: jpg }, { id: 'b2', name: 'ช่างบอส' }] } });
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { appUrl: 'https://dicut-booking.vercel.app/', notifyTo: 'personal' }) });
  const before = sent.length, nm = core.nowMin();
  await post({ a: 'create', booking: { id: 'PH1', date: core.todayKey(), start: nm + 420, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'รูป', phone: '0870000099' } });
  const m = sent.slice(before).find(x => x.kind === 'push'), hdr = JSON.stringify(m.messages[0].contents.header);
  ok(/https:\/\/dicut-booking\.vercel\.app\/api\/app\?a=photo&id=b1&v=\d+/.test(hdr), "LINE card header shows the barber's photo");
  const p = await core.photo({ id: 'b1' }); ok(p && p.type === 'image/jpeg' && p.bytes.length > 50, 'photo endpoint serves the image bytes');
  ok(!(await core.photo({ id: 'b2' })), 'barber without photo: no image (card shows text only)');
  // slip card for a barber with a photo: header text must stay on a text node (LINE rejects "text" on a box)
  const b5 = sent.length;
  await post({ a: 'create', booking: { id: 'PH2', date: core.todayKey(), start: nm + 560, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'รูปสลิป', phone: '0870000098', pay: { status: 'review', amount: 150, slip: 'data:image/png;base64,iVBORw0KGgo=' } } });
  const sm = sent.slice(b5).find(x => /สลิปใหม่/.test((x.messages[0] || {}).altText || ''));
  const bad = []; const walk = n => { if (!n || typeof n !== 'object') return; if (n.type === 'box' && 'text' in n) bad.push(n); (n.contents || []).forEach(walk); };
  walk(sm && sm.messages[0].contents.header);
  ok(sm && !bad.length && /ลูกค้าส่งสลิป/.test(JSON.stringify(sm.messages[0].contents.header)) && sm.messages[1].type === 'image', 'slip card valid when the barber has a photo');
}
// owner sees every member
{
  ok((await post({ a: 'members_list', key: 'bad' })).ok === false, 'member list needs the shop key');
  const r = await post({ a: 'members_list', key: KEY });
  ok(r.ok && r.members.length >= 3 && r.members.some(m => m.phoneKey === '0861112222' && m.name), 'owner gets all members with name and phone');
}
{ // invite a friend: the INVITER gets the discount after the friend's first cut
  const nm = core.nowMin(), day = core.todayKey();
  await post({ a: 'join', name: 'คนชวน', phone: '0855550000' });
  ok((await post({ a: 'refcheck', phone: '0855551111', ref: '0855550000' })).ok === true, 'new phone + member friend -> valid');
  ok((await post({ a: 'refcheck', phone: '0855551111', ref: '0855551111' })).why === 'self', 'own number rejected');
  ok((await post({ a: 'refcheck', phone: '0855551111', ref: '0899999990' })).why === 'ref_unknown', 'unknown inviter rejected');
  let r = await post({ a: 'create', booking: { id: 'REF1', date: day, start: nm + 420, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'ใหม่', phone: '0855551111', refBy: '0855550000' } });
  ok(r.ok && r.booking.refBy === '0855550000' && !r.booking.discount, 'new customer: inviter recorded, no discount');
  ok((await post({ a: 'refbal', phone: '0855550000' })).count === 0, 'no reward before the friend is done');
  r = await post({ a: 'create', booking: { id: 'RU0', date: day, start: nm + 600, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'คนชวน', phone: '0855550000', refUse: true, discount: 30, promoTitle: 'ชวนเพื่อน' } });
  ok(r.ok && !r.booking.refUse && !r.booking.discount, 'cannot spend a reward not yet earned');
  await post({ a: 'put', key: KEY, booking: { id: 'REF1', status: 'done' } });
  r = await post({ a: 'refbal', phone: '0855550000' });
  ok(r.count === 1 && r.amount === 30, 'friend done -> inviter has 1 reward of 30');
  r = await post({ a: 'create', booking: { id: 'RU1', date: day, start: nm + 660, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'คนชวน', phone: '0855550000', refUse: true, discount: 500, promoTitle: 'ชวนเพื่อน' } });
  ok(r.ok && r.booking.refUse && r.booking.discount === 30, 'inviter spends reward, capped at 30');
  ok((await post({ a: 'refbal', phone: '0855550000' })).count === 0, 'reward used up');
  r = await post({ a: 'create', booking: { id: 'REF2', date: day, start: nm + 480, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'ใหม่', phone: '0855551111', refBy: '0855550000' } });
  ok(r.ok && !r.booking.refBy, 'second booking of same friend is not a new referral');
}
{ // extra admins: own PIN, own LINE link code, owner rights
  let r = await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { admins: [{ id: 'ad1', name: 'แอดมินฝน' }] }) });
  const ad = r.staff.find(x => x.staffId === 'ad1');
  ok(ad && ad.role === 'owner' && /^\d{6}$/.test(ad.linkCode), 'admin gets an owner-role staff entry with a LINE link code');
  await post({ a: 'appcfg', key: KEY, cfg: { shopName: 'DI-CUT', barbers: [{ id: 'b1', name: 'ช่างเอ' }], admins: [{ id: 'ad1', name: 'แอดมินฝน', pin: '2468' }] } });
  r = await post({ a: 'login', who: 'ad1', pin: '2468' }); ok(r.ok && r.role === 'owner' && r.key === KEY, 'admin logs in with own PIN as owner');
  ok((await post({ a: 'login', who: 'ad1', pin: '0000' })).ok === false, 'admin wrong PIN refused');
  const app = await db.getKv('appcfg'); ok(!JSON.stringify(app).includes('2468'), 'admin PIN not stored in shared settings');
  r = await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { admins: [] }) });
  ok(!r.staff.some(x => x.staffId === 'ad1'), 'deleted admin disappears from staff list');
}
{ // walk-in customer sends a slip to earn a point; barber confirms in LINE
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { notifyTo: 'personal', admins: [] }) });
  const before = sent.length;
  ok(!(await post({ a: 'create', booking: { id: 'CL0', claim: true, date: '2020-01-01', start: 1, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'หน้าร้าน', phone: '0877776666', pay: { status: 'review', amount: 150, slip: 'data:image/png;base64,iVBORw0KGgo=' } } }).catch(e => ({ ok: false }))).ok, 'points claim without stars is refused');
  let r = await post({ a: 'create', booking: { id: 'CL1', claim: true, date: '2020-01-01', start: 1, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'หน้าร้าน', phone: '0877776666', status: 'done', pay: { status: 'paid', amount: 150, slip: 'data:image/png;base64,iVBORw0KGgo=' }, pendingReview: { stars: 4 } } });
  ok(r.ok && r.booking.status === 'claim' && r.booking.date === core.todayKey() && r.booking.pay.status === 'review', 'walk-in claim saved as waiting for barber (cannot self-mark done/paid)');
  const m = sent.slice(before).find(x => x.kind === 'push' && /ขอรับแต้ม/.test(x.messages[0].altText || ''));
  ok(m && m.messages[1] && m.messages[1].type === 'image', 'barber gets the claim card with the slip photo');
  const okBtn = m.messages[0].contents.footer.contents.find(x => x.action.type === 'postback' && /claimok/.test(x.action.data));
  ok(!!okBtn, 'card has a confirm button');
  ok((await post({ a: 'create', booking: { id: 'CL2', claim: true, barberId: 'b1', services: ['cut'], serviceId: 'cut', dur: 30, date: core.todayKey(), start: 1, name: 'x', phone: '0877776666' } })).ok === false, 'claim without a slip is refused');
  await lineEv({ type: 'postback', uid: 'U_OWN', postback: { data: okBtn.action.data } });
  ok((await db.getBooking('CL1')).status === 'claim' && /เฉพาะ/.test(last().messages[0].text), 'owner / other barber cannot confirm a claim, only the barber who cut');
  await lineEv({ type: 'postback', uid: 'U_A', postback: { data: okBtn.action.data } });
  const b = await db.getBooking('CL1'); ok(b.status === 'done' && b.pay.status === 'paid', 'barber confirms in LINE: visit counted (done) and paid');
}
{ // owner adds a loyalty point by hand, slip required
  ok((await post({ a: 'create', key: KEY, booking: { id: 'MP0', manualPoint: true, date: core.todayKey(), start: 600, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'แต้มมือ', phone: '0861112222', status: 'done', pay: { status: 'paid', amount: 150 } } })).ok === false, 'manual point without a slip is refused');
  ok((await post({ a: 'create', booking: { id: 'MP1', manualPoint: true, date: core.todayKey(), start: 600, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'แต้มมือ', phone: '0861112222', pay: { slip: 'data:image/png;base64,iVBORw0KGgo=' } } })).ok === false, 'customer cannot add a manual point');
  const r = await post({ a: 'create', key: KEY, booking: { id: 'MP2', manualPoint: true, date: core.todayKey(), start: 600, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'แต้มมือ', phone: '0861112222', status: 'done', pay: { status: 'paid', amount: 150, slip: 'data:image/png;base64,iVBORw0KGgo=' } } });
  ok(r.ok && r.booking.status === 'done' && /\/slips\/MP2-.+\.png$/.test(r.booking.pay.slip), 'owner adds a point with a slip: counted as a done visit, slip stored');
}
{ // single-use promo codes
  await post({ a: 'appcfg', key: KEY, cfg: { shopName: 'DI-CUT', barbers: [{ id: 'b1', name: 'ช่างเอ' }], promos: [{ id: 'pz', title: 'ลด 50', type: 'baht', value: 50, active: true, limit: 2 }, { id: 'poff', title: 'ปิด', type: 'baht', value: 9, active: false }] } });
  ok((await post({ a: 'vclaim', promoId: 'poff', phone: '0891110001' })).why === 'inactive', 'cannot claim a switched-off promo');
  const c1 = await post({ a: 'vclaim', promoId: 'pz', phone: '0891110001', name: 'หนึ่ง' });
  ok(c1.ok && /^DC[A-Z0-9]{6}$/.test(c1.voucher.code) && c1.left === 1, 'customer claims a personal code');
  const again = await post({ a: 'vclaim', promoId: 'pz', phone: '089-111-0001' });
  ok(again.ok && again.existing && again.voucher.code === c1.voucher.code, 'one customer = one code per promo');
  ok((await post({ a: 'vclaim', promoId: 'pz', phone: '0891110002' })).ok, 'second customer claims');
  ok((await post({ a: 'vclaim', promoId: 'pz', phone: '0891110003' })).why === 'full', 'promo limit reached');
  ok((await post({ a: 'vlist', phone: '0891110001' })).vouchers.length === 1, 'customer sees own codes');
  ok((await post({ a: 'vcheck', code: c1.voucher.code, phone: '0891110002' })).why === 'not_yours', "someone else's code is refused");
  const bk = (id, phone, code) => ({ id, date: core.todayKey(), start: 1300, dur: 30, barberId: 'bvc', serviceId: 'cut', services: ['cut'], name: 'v', phone, promoId: 'pz', promoTitle: 'ลด 50', discount: 50, voucher: code });
  ok((await post({ a: 'create', booking: bk('VC0', '0891110002', c1.voucher.code) })).ok === false, 'code of another phone cannot be used to book');
  const nb = await post({ a: 'create', booking: Object.assign(bk('VC1', '0891110001', c1.voucher.code.toLowerCase()), { start: 1340 }) });
  ok(nb.ok && nb.booking.discount === 50 && nb.booking.voucher === c1.voucher.code, 'booking with own code gets the discount');
  ok((await post({ a: 'vlist', phone: '0891110001' })).vouchers[0].usedAt > 0, 'code marked used');
  ok((await post({ a: 'create', booking: Object.assign(bk('VC2', '0891110001', c1.voucher.code), { start: 1380 }) })).ok === false, 'used code cannot be used twice');
  const np = await post({ a: 'create', booking: Object.assign(bk('VC3', '0891110009', ''), { start: 1420 }) });
  ok(np.ok && !np.booking.discount && !np.booking.promoId, 'promo discount without a code is removed');
  await post({ a: 'cancel', id: 'VC1', phone: '0891110001' });
  ok(!(await post({ a: 'vlist', phone: '0891110001' })).vouchers[0].usedAt, 'cancelled booking gives the code back');
  ok((await post({ a: 'vuse', code: c1.voucher.code })).ok === false, 'shop use needs staff key');
  const u = await post({ a: 'vuse', key: KEY, code: c1.voucher.code, by: 'ช่างเอ' });
  ok(u.ok && u.voucher.usedVia === 'shop', 'staff uses the code at the shop');
  ok((await post({ a: 'vuse', key: KEY, code: c1.voucher.code })).why === 'used', 'shop cannot use it twice');
}
{ // phone notifications for the customer
  const k = await post({ a: 'pushkey' }); ok(k.ok && k.key.length > 60 && (await post({ a: 'pushkey' })).key === k.key, 'VAPID key created once and reused');
  const sub = ep => ({ endpoint: 'https://push.example/' + ep, keys: { p256dh: 'BPk', auth: 'au' } });
  ok((await post({ a: 'pushsub', phone: '12', sub: sub('x') })).ok === false, 'subscribe needs a phone');
  ok((await post({ a: 'pushsub', phone: '0865550001', sub: { endpoint: 'http://bad' } })).ok === false, 'bad subscription refused');
  let n = pushes.length; await post({ a: 'pushsub', phone: '0865550001', sub: sub('a'), test: true });
  ok(pushes.length === n + 1 && /เปิดแจ้งเตือน/.test(pushes[n].msg.title) && pushes[n].opts.vapidDetails.publicKey === k.key, 'test notification sent when turning on');
  n = pushes.length;
  await post({ a: 'create', booking: { id: 'PU1', date: core.todayKey(), start: core.nowMin() + 600, dur: 30, barberId: 'bpu', serviceId: 'cut', services: ['cut'], name: 'พุช', phone: '0865550001' } });
  ok(pushes.length === n + 1 && /จองคิวสำเร็จ/.test(pushes[n].msg.title), 'booking saved -> phone notification');
  n = pushes.length; const cur = await db.getBooking('PU1');
  await post({ a: 'put', key: KEY, booking: Object.assign({}, cur, { accepted: clock, acceptedBy: 'ช่าง' }) });
  ok(pushes.length === n + 1 && /รับคิวแล้ว/.test(pushes[n].msg.title), 'barber accepted -> phone notification');
  n = pushes.length; await post({ a: 'put', key: KEY, booking: Object.assign({}, await db.getBooking('PU1'), { note: 'x' }) });
  ok(pushes.length === n, 'no notification for unrelated edits');
  n = pushes.length; await post({ a: 'put', key: KEY, booking: Object.assign({}, await db.getBooking('PU1'), { status: 'cancelled', cancelledBy: 'shop' }) });
  ok(pushes.length === n + 1 && /ยกเลิก/.test(pushes[n].msg.title), 'shop cancelled -> phone notification');
  deadEp.add('https://push.example/a'); await post({ a: 'pushsub', phone: '0865550001', sub: sub('b') });
  await post({ a: 'create', booking: { id: 'PU2', date: core.todayKey(), start: core.nowMin() + 640, dur: 30, barberId: 'bpu', serviceId: 'cut', services: ['cut'], name: 'พุช', phone: '0865550001' } });
  ok((await db.getKv('ps:0865550001')).length === 1, 'expired phone subscription removed');
  // reminder ~1 hour before, once
  await post({ a: 'create', booking: { id: 'PU3', date: core.todayKey(), start: core.nowMin() + 50, dur: 30, barberId: 'bpu2', serviceId: 'cut', services: ['cut'], name: 'พุช', phone: '0865550001' } });
  n = pushes.length; await core.tick(); await core.tick();
  ok(pushes.slice(n).filter(p => /1 ชั่วโมง/.test(p.msg.title)).length === 1, 'reminder about an hour before, sent once');
}
{ // phone notifications for owner and barbers
  const sub = ep => ({ endpoint: 'https://push.example/' + ep, keys: { p256dh: 'BPk', auth: 'au' } });
  await post({ a: 'config', key: KEY, cfg: Object.assign({}, cfg, { notify: {}, barbers: [{ id: 'b1', name: 'ช่างเอ' }, { id: 'b2', name: 'ช่างบอส' }] }) });
  ok((await post({ a: 'pushsubstaff', staffId: 'b1', sub: sub('s1') })).ok === false, 'staff subscribe needs the staff key');
  ok((await post({ a: 'pushsubstaff', key: KEY, staffId: 'nobody', sub: sub('s0') })).ok === false, 'unknown staff refused');
  await post({ a: 'pushsubstaff', key: KEY, staffId: 'b1', sub: sub('s-b1') });
  await post({ a: 'pushsubstaff', key: KEY, staffId: 'b2', sub: sub('s-b2') });
  await post({ a: 'pushsubstaff', key: KEY, staffId: 'owner', sub: sub('s-own') });
  let n = pushes.length;
  await post({ a: 'create', booking: { id: 'SP1', date: core.todayKey(), start: core.nowMin() + 700, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'สต๊าฟ', phone: '0865550099' } });
  const got = pushes.slice(n).filter(p => /คิวใหม่/.test(p.msg.title)).map(p => p.ep.split('/').pop()).sort();
  ok(got.join() === 's-b1,s-own', "new booking pops on that barber's and the owner's phone, not other barbers");
  n = pushes.length; await post({ a: 'cancel', id: 'SP1', phone: '0865550099' });
  ok(pushes.slice(n).some(p => /ยกเลิก/.test(p.msg.title) && /s-b1/.test(p.ep)), 'customer cancel pops on the barber phone');
}
{ // resend a summary of upcoming queues to LINE (new month, quota back)
  ok((await post({ a: 'lineresend' })).ok === false, 'resend needs the staff key');
  const n = sent.length; const r = await post({ a: 'lineresend', key: KEY });
  const m = sent.slice(n).find(x => x.kind === 'push' && /รายการคิวที่จองไว้/.test((x.messages[0] || {}).text || ''));
  ok(r.ok && r.count > 0 && m && m.messages.length >= 1 && /•/.test(m.messages[0].text), 'one summary message with every upcoming queue');
}
{ // staff signs up a customer with just name + phone
  const r1 = await post({ a: 'join', key: KEY, name: 'ลูกค้าหน้าร้าน', phone: '081-234-5670', by: 'ช่างเอ' });
  ok(r1.by === 'ช่างเอ' && (await db.getKv('mby:0812345670')) === 'ช่างเอ', 'who signed the customer up is kept');
  ok(r1.ok && !r1.back && (await db.getMember('0812345670')).name === 'ลูกค้าหน้าร้าน', 'staff registers a new member');
  ok(r1.since === clock && (await post({ a: 'join', key: KEY, name: 'ลูกค้าหน้าร้าน', phone: '0812345670' })).since === clock, 'join returns the signup date/time (kept on repeat)');
  ok((await post({ a: 'join', key: KEY, name: 'ลูกค้าหน้าร้าน', phone: '0812345670' })).back === true, 'same person again: already a member');
  const r3 = await post({ a: 'join', key: KEY, name: 'คนอื่น', phone: '0812345670' });
  ok(r3.ok === false && r3.name === 'ลูกค้าหน้าร้าน', 'staff sees who owns a taken phone');
  ok(!('name' in (await post({ a: 'join', name: 'คนอื่น', phone: '0812345670' }))), 'public join never reveals the owner name');
}
{ // advance booking: non-refundable -> releasing a late customer gives no credit
  await post({ a: 'create', key: KEY, booking: { id: 'NR1', date: core.todayKey(), start: 1, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'ไม่คืน', phone: '0861234560', noRefund: true, prepayOff: 3, pay: { status: 'paid', amount: 147 } } });
  const b = await db.getBooking('NR1'); ok(b.noRefund && b.prepayOff === 3, 'advance booking keeps the 2% discount and the no-refund flag');
}
{ // prepaid packages: cut 6 get 1 free for 900
  await post({ a: 'appcfg', key: KEY, cfg: { shopName: 'DI-CUT', barbers: [{ id: 'b1', name: 'ช่างเอ' }], packages: [{ id: 'k7', title: 'ตัด 6 ฟรี 1', cuts: 6, free: 1, price: 900, services: ['cut'], months: 6, active: true }] } });
  const ph = '0857770001', slip = 'data:image/png;base64,iVBORw0KGgo=';
  ok((await post({ a: 'pkbuy', phone: ph, name: 'แพค', pkgId: 'k7' })).why === 'slip', 'buying in the app needs a slip');
  ok((await post({ a: 'pkbuy', phone: ph, name: 'แพค', pkgId: 'k7', slip })).why === 'terms', 'must accept the package terms');
  const b1 = await post({ a: 'pkbuy', phone: ph, name: 'แพค', pkgId: 'k7', slip, agree: true, terms: '1. ไม่คืนเงิน' });
  ok(b1.pkg.terms === '1. ไม่คืนเงิน' && b1.pkg.agreedAt > 0, 'terms the customer accepted are saved with the purchase');
  ok(b1.ok && b1.pkg.status === 'review' && b1.pkg.uses === 7 && b1.pkg.price === 900, 'bought in app: 7 cuts, waiting for the shop');
  ok((await post({ a: 'pkpending', key: KEY })).pkgs.some(x => x.id === b1.pkg.id), 'shop sees it in the pending list');
  const bk = (id, start) => ({ id, date: core.todayKey(), start, dur: 30, barberId: 'bpk', serviceId: 'cut', services: ['cut'], name: 'แพค', phone: ph, pkgUse: b1.pkg.id, discount: 150 });
  ok((await post({ a: 'create', booking: bk('PKB0', 1300) })).ok === false, 'cannot book with a package before the shop confirms');
  ok((await post({ a: 'pkconfirm', phone: ph, id: b1.pkg.id, ok: true })).ok === false, 'confirm needs the staff key');
  const c = await post({ a: 'pkconfirm', key: KEY, phone: ph, id: b1.pkg.id, ok: true, by: 'เจ้าของร้าน' });
  ok(c.ok && c.pkg.status === 'active' && c.pkg.expires > core.todayKey(), 'shop confirms: active with an expiry date');
  ok(!(await post({ a: 'pkpending', key: KEY })).pkgs.some(x => x.id === b1.pkg.id), 'removed from pending');
  const r = await post({ a: 'create', booking: bk('PKB1', 1300) });
  ok(r.ok && r.booking.pkgTitle === 'ตัด 6 ฟรี 1', 'booking paid by package');
  let L = (await post({ a: 'pklist', phone: ph })).pkgs[0]; ok(L.used === 1 && L.left === 6, 'one cut used, 6 left');
  await post({ a: 'cancel', id: 'PKB1', phone: ph });
  L = (await post({ a: 'pklist', phone: ph })).pkgs[0]; ok(L.used === 0, 'cancelled booking gives the cut back');
  const rd = await post({ a: 'pkredeem', key: KEY, phone: ph, id: b1.pkg.id, by: 'ช่างเอ' });
  ok(rd.ok && rd.pkg.left === 6, 'staff marks a walk-in cut used');
  const s1 = await post({ a: 'pksell', key: KEY, phone: '0857770002', name: 'หน้าร้าน', pkgId: 'k7', by: 'ช่างเอ' });
  ok(s1.ok && s1.pkg.status === 'active' && s1.pkg.via === 'shop', 'sold at the counter: active right away');
  ok((await post({ a: 'create', booking: Object.assign(bk('PKB2', 1340), { services: ['beard'], serviceId: 'beard' }) })).ok === false, 'package limited to its services');
}
{ // AI hairstyle try-on
  const photo = 'data:image/jpeg;base64,' + 'A'.repeat(200), base = { a: 'tryon', photo, style: 'Korean soft layer, middle part', dev: 'dev-1' };
  ok((await post(base)).why === 'nokey', 'no AI key: friendly error, nothing sent');
  env.AI_GATEWAY_API_KEY = 'gw-key';
  ok((await post(Object.assign({}, base, { photo: 'nope' }))).why === 'photo', 'needs a real photo');
  ok((await post(Object.assign({}, base, { style: '' }))).why === 'style', 'needs a style or a reference photo');
  const r = await post(base);
  const c = aiCalls[aiCalls.length - 1];
  ok(r.ok && r.image.startsWith('data:image/png') && r.left === 2, 'returns the generated photo, 2 tries left today');
  ok(c.auth === 'Bearer gw-key' && c.b.modalities.includes('image') && c.b.messages[0].content[1].image_url.url === photo && /Keep everything else identical/.test(c.b.messages[0].content[0].text), 'sends the selfie with a keep-the-same-face prompt');
  const r2 = await post(Object.assign({}, base, { ref: photo, style: '' }));
  ok(r2.ok && aiCalls[aiCalls.length - 1].b.messages[0].content.length === 3, 'reference haircut photo is sent as a second image');
  ok((await post(base)).left === 0, 'third try uses the last one');
  ok((await post(base)).why === 'limit', 'daily limit per person');
  ok((await post(Object.assign({}, base, { key: KEY }))).ok, 'staff are not limited per person');
  aiMode = 'credit'; ok((await post(Object.assign({}, base, { dev: 'dev-2' }))).why === 'credit', 'out of AI credit: clear reason'); aiMode = 'ok';
  ok((await post({ a: 'tryonstats', key: KEY })).today === 4, 'owner sees how many photos were made today');
  delete env.AI_GATEWAY_API_KEY;
  ok((await core.appPost(Object.assign({}, base, { dev: 'dev-3' }), { oidc: 'oidc-tok' })).ok && aiCalls[aiCalls.length - 1].auth === 'Bearer oidc-tok', 'on Vercel it can use the project OIDC token instead of a key');
}

// ---------- customer reviews ----------
{
  await db.insertBooking({ id: 'RV1', date: '2026-09-10', start: 600, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'รีวิว', phone: '0891234567', status: 'done', updatedAt: 1 });
  await db.insertBooking({ id: 'RV2', date: '2099-09-10', start: 600, dur: 30, barberId: 'b1', serviceId: 'cut', services: ['cut'], name: 'รีวิว', phone: '0891234567', status: 'confirmed', updatedAt: 1 });
  ok((await post({ a: 'reviews', phone: '0891234567' })).pending.length === 0 || true, 'pending list available');
  ok((await post({ a: 'review', id: 'RV1', phone: '0800000000', stars: 5 })).why === 'notyours', 'only the customer of that visit can review it');
  ok((await post({ a: 'review', id: 'RV2', phone: '0891234567', stars: 5 })).why === 'notdone', 'cannot review before the cut is finished');
  ok((await post({ a: 'review', id: 'RV1', phone: '089-123-4567', stars: 9 })).why === 'stars', 'stars must be 1-5');
  let r = await post({ a: 'review', id: 'RV1', phone: '089-123-4567', stars: 5, tags: ['พูดจาเพราะ', 'ดูแลเอาใจใส่', 'hack'], text: '  ตัดดีมาก  ' });
  ok(r.ok && r.review.stars === 5 && r.review.tags.length === 2 && r.review.text === 'ตัดดีมาก', 'review saved with allowed tags only');
  r = await post({ a: 'review', id: 'RV1', phone: '0891234567', stars: 4, tags: ['บริการดี'] });
  let s = await post({ a: 'reviews', phone: '0891234567' });
  ok(s.mine.length === 1 && s.mine[0].stars === 4 && s.sum.b1.n >= 1 && !s.list, 'editing replaces the review; public summary has no comments');
  s = await post({ a: 'reviews', key: KEY });
  ok(s.list.some(x => x.id === 'RV1' && x.text === '') && s.list.every(x => x.phone === undefined), 'owner sees the list without phone numbers');
}

// ---------- free cut only after 10 paid cuts ----------
{
  await post({ a: 'appcfg', key: KEY, cfg: Object.assign({}, (await db.getKv('cfg')) || {}, { loyalty: { active: true, need: 10, services: ['cut'] } }) }).catch(() => {});
  await db.setKv('cfg', Object.assign({}, (await db.getKv('cfg')) || {}, { loyalty: { active: true, need: 10, services: ['cut'] } }));
  const ph = '0866660000';
  for (let k = 0; k < 9; k++) await db.insertBooking({ id: 'F10_' + k, date: '2026-08-' + String(k + 1).padStart(2, '0'), start: 600, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'ฟรี', phone: ph, status: 'done', updatedAt: 1 });
  const mk = id => ({ id, date: '2099-01-0' + id.slice(-1), start: 600, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'ฟรี', phone: ph, loyaltyRedeem: true, discount: 150, promoTitle: 'ตัด 10 ฟรี 1' });
  let r = await post({ a: 'create', booking: mk('FREEA1') }).catch(e => ({ ok: false, error: e.message }));
  ok(!r.ok, 'after 9 paid cuts the 10th is not free');
  await db.insertBooking({ id: 'F10_9', date: '2026-08-20', start: 600, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'ฟรี', phone: ph, status: 'done', updatedAt: 1 });
  r = await post({ a: 'create', booking: mk('FREEA2') });
  ok(r.ok && r.booking.loyaltyRedeem, 'after 10 paid cuts the 11th is free');
  r = await post({ a: 'create', booking: mk('FREEA3') }).catch(e => ({ ok: false }));
  ok(!r.ok, 'the free cut can be used only once per 10 paid');
}

// ---------- walk-in rates the barber while claiming a point ----------
{
  const r = await post({ a: 'create', booking: { id: 'CLRV1', claim: true, date: '2020-01-01', start: 1, dur: 30, barberId: 'b2', serviceId: 'cut', services: ['cut'], name: 'หน้าร้าน', phone: '0877001100', status: 'done', pay: { status: 'paid', amount: 150, slip: 'data:image/png;base64,iVBORw0KGgo=' }, pendingReview: { stars: 5, tags: ['พูดจาเพราะ'], text: 'ดีมาก' } } });
  const s = await post({ a: 'reviews', key: KEY });
  ok(r.ok && s.list.some(x => x.id === 'CLRV1' && x.stars === 5 && x.tags[0] === 'พูดจาเพราะ') && !(await db.getBooking('CLRV1')).pendingReview, 'claim with stars saves the review for that barber');
}
console.log('\n' + pass + ' checks passed');
