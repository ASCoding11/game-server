// What a player who doesn't play fair can send: these talk to a real relay directly, without the browser shim, so
// nothing on the way tidies up what they send.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as Colyseus from '@colyseus/sdk';
import { start } from '../src/index.js';
import { RelayRoom, live, MAX_OP_BYTES } from '../src/RelayRoom.js';
import { setAt, getAt, clean, same, applyOp, resolveSentinels, tooDeep } from '../src/tree.js';

const PORT = 2602;
let server;
const rooms = [];
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (fn()) return; await wait(20); }
  throw new Error('timed out waiting');
}
async function join(room, uid) {
  const r = await new Colyseus.Client('ws://localhost:' + PORT).joinOrCreate('relay', { room, token: uid });
  rooms.push(r);
  r.got = [];
  r.onMessage('hello', m => { r.hello = m; });
  r.onMessage('x', op => r.got.push(op));
  await until(() => r.hello);
  return r;
}
const polluted = () => ({}).p !== undefined || ({}).evil !== undefined || [].evil !== undefined;

before(async () => {
  server = await start({ port: PORT, verify: async tok => { if (tok === 'bad') throw new Error('Bad sign-in'); return { uid: String(tok) }; } });
});
afterEach(async () => {
  for (const r of rooms.splice(0)) { r.reconnection.enabled = false; await r.leave(true).catch(() => {}); }
  RelayRoom.lingerMs = 2 * 60 * 1000;
});
after(() => server.gracefullyShutdown(false));

test('__proto__ is never followed or stored, whatever kind of write it comes in', async () => {
  const a = await join('zz-proto', 'mal'), b = await join('zz-proto', 'vic');
  const value = JSON.parse('{"__proto__":{"evil":1},"ok":1}');
  for (const [type, msg] of [
    ['op', { o: 's', p: '__proto__/evil', v: 1 }],
    ['op', { o: 's', p: 'a/__proto__/evil', v: 1 }],
    ['op', { o: 's', p: 'a/__proto__', v: { evil: 1 } }],
    ['op', { o: 'u', p: 'a', v: { '__proto__/evil': 1 } }],
    ['op', { o: 'u', p: '__proto__', v: { evil: 1 } }],
    ['op', { o: 'r', p: '__proto__/toString' }],
    ['op', { o: 's', p: 'constructor/prototype/evil', v: 1 }],
    ['cas', { p: '__proto__/evil', expect: null, v: 1 }],
    ['od', { k: 's', p: '__proto__/evil', v: 1 }],
    ['op', { o: 's', p: 'b', v: value }],
  ]) {
    await a.request(type, msg).catch(() => {});
    assert.equal(polluted(), false, type + ' ' + JSON.stringify(msg));
  }
  assert.equal(typeof ({}).toString, 'function');
  assert.equal(live.get('zz-proto').tree.b.ok, 1);
  assert.equal(live.get('zz-proto').tree.b.evil, undefined);
  assert.ok(!b.got.some(op => /__proto__/.test(op.p + Object.keys(op.v || {}))), 'nothing of it reached the other player');
  await join('zz-after', 'new');   // and new rooms still open
});

test('the tree itself refuses __proto__ and only reads what was stored', () => {
  assert.deepEqual(setAt({ a: 1 }, ['__proto__', 'evil'], 1), { a: 1 });
  assert.equal(getAt({ a: 1 }, ['__proto__']), null);
  assert.equal(getAt({ a: 1 }, ['constructor']), null);
  assert.equal(getAt({ a: 'text' }, ['a', 'length']), null);
  const v = JSON.parse('{"__proto__":{"evil":1},"n":{"__proto__":{"evil":1},"x":1}}');
  assert.equal(Object.getPrototypeOf(clean(v)), Object.prototype);
  assert.equal(clean(v).n.evil, undefined);
  assert.equal(resolveSentinels(v, 1, {}).evil, undefined);
  assert.equal(same({ toString: 1 }, { x: 1 }), false);
  assert.deepEqual(applyOp(null, { o: 's', p: 'constructor/name', v: 'x' }, 0), { constructor: { name: 'x' } });
  assert.equal(polluted(), false);
});

test('a write up to 64 KB arrives, and one over it gets an answer instead of a hang-up', async () => {
  const a = await join('zz-big', 'al'), b = await join('zz-big', 'bo');
  const paint = 'x'.repeat(MAX_OP_BYTES - 200);
  assert.deepEqual(await a.request('op', { o: 's', p: 'players/al/paint', v: paint }), { ok: 1 });
  await until(() => b.got.length === 1);
  assert.equal(b.got[0].v.length, paint.length);
  assert.equal((await a.request('op', { o: 's', p: 'players/al/paint', v: 'x'.repeat(MAX_OP_BYTES) })).err, 'Write too large');
  // Short decimals take more room on the wire than as text, so the wire's own limit has to be higher.
  const dots = Array.from({ length: 12000 }, (_, i) => i % 10 / 10);
  assert.equal((await a.request('op', { o: 's', p: 'players/al/dots', v: dots })).ok, 1);
  assert.equal((await a.request('op', { o: 's', p: 'players/al/uni', v: 'é'.repeat(40000) })).err, 'Write too large');   // bytes, not letters
  assert.equal(a.connection.isOpen, true);
});

test('nobody can send more than their share of bytes', async () => {
  const a = await join('zz-flood', 'al');
  const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => a.request('op', { o: 's', p: 'players/al/x', v: 'x'.repeat(60000) })));
  const ok = answers.filter(r => r.ok).length;
  assert.ok(ok >= 15 && ok <= 22, ok + ' of 40 went in');
  assert.ok(answers.slice(-1)[0].err === 'Too many writes');
  await wait(400);
  assert.equal((await a.request('op', { o: 's', p: 'players/al/x', v: 'x'.repeat(60000) })).ok, 1);   // and it wears off
});

test('values nested thousands deep are refused, not read', async () => {
  const a = await join('zz-deep', 'al'), b = await join('zz-deep', 'bo');
  const nest = n => { let v = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
  assert.equal(tooDeep(nest(32)), false);
  assert.equal(tooDeep(nest(33)), true);
  assert.equal((await a.request('op', { o: 's', p: 'd', v: nest(200) })).err, 'Bad value');
  assert.equal((await a.request('cas', { p: 'd', expect: nest(200), v: 1 })).err, 'Bad value');
  assert.equal((await a.request('op', { o: 's', p: 'd', v: nest(20) })).ok, 1);
  await until(() => b.got.length === 1);
});

test('a message nested so deep that it can\'t even be unpacked hurts nobody else', async () => {
  const a = await join('zz-raw', 'al'), b = await join('zz-raw', 'bo');
  const sent = [], conn = a.connection, send = conn.send;
  conn.send = d => sent.push(Uint8Array.from(d));
  a.send('op', 1);
  conn.send = send;
  const head = sent[0].slice(0, -1);                          // up to the value, which was the one byte "1"
  for (const depth of [3000, 20000, 200000]) {
    const raw = new Uint8Array(head.length + depth + 1).fill(0x91);   // 0x91: a list of one
    raw.set(head); raw[raw.length - 1] = 1;
    conn.send(raw);
  }
  await wait(300);
  assert.equal((await b.request('op', { o: 's', p: 'x', v: 1 })).ok, 1);
  assert.deepEqual(live.get('zz-raw').tree, { x: 1 });
});

test('someone who fails to sign in never opens a room', async () => {
  for (let i = 0; i < 5; i++) {
    await assert.rejects(new Colyseus.Client('ws://localhost:' + PORT).joinOrCreate('relay', { room: 'zz-bad-' + i, token: 'bad' }));
    await assert.rejects(new Colyseus.Client('ws://localhost:' + PORT).create('relay', { room: 'zz-bad-' + i, token: 'bad' }));
  }
  assert.deepEqual([...live.keys()].filter(k => k.startsWith('zz-bad')), []);
});

test('a room whose player never arrives closes by itself', async () => {
  RelayRoom.lingerMs = 300;
  const res = await fetch('http://localhost:' + PORT + '/matchmake/joinOrCreate/relay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ room: 'zz-ghost', token: 'ghost' }),
  });
  assert.equal(res.status, 200);
  assert.ok(live.has('zz-ghost'));
  await until(() => !live.has('zz-ghost'), 4000);
  const a = await join('zz-stays', 'al');
  await wait(900);
  assert.ok(live.has('zz-stays'), 'one with somebody in it stays');
  assert.ok(a.connection.isOpen);
});

test('one player can open 20 rooms, not more, and closing them gives the room back', async () => {
  const made = [];
  for (let i = 0; i < 20; i++) made.push(await join('zz-many-' + i, 'greedy'));
  await assert.rejects(join('zz-many-20', 'greedy'));
  assert.equal(live.has('zz-many-20'), false);
  await join('zz-many-20', 'other');                         // someone else still can
  await join('zz-many-20', 'greedy');                        // and joining an open room is always fine
  RelayRoom.lingerMs = 50;
  await made[0].leave(true);
  await until(() => !live.has('zz-many-0'));
  await join('zz-many-21', 'greedy');
});

test('a full room takes no more of any kind of write, but still lets go', async () => {
  const uids = ['f1', 'f2', 'f3', 'f4'], rs = [];
  for (const u of uids) rs.push(await join('zz-full', u));
  const chunk = 'x'.repeat(60000), room = live.get('zz-full');
  let refused = 0;
  for (let i = 0; i < 48; i++) {
    const r = await rs[i % 4].request(i % 2 ? 'op' : 'cas', i % 2 ? { o: 's', p: 'blob/' + i, v: chunk } : { p: 'blob/' + i, expect: null, v: chunk });
    if (r.err === 'Room is full of data') refused++;
  }
  const size = JSON.stringify(room.tree).length;
  assert.ok(size <= 2 * 1024 * 1024, 'never over 2 MB: ' + size);
  assert.ok(size > 1.9 * 1024 * 1024, 'and nearly all of it can be used: ' + size);
  assert.ok(refused > 5);
  await wait(300);
  assert.equal((await rs[0].request('cas', { p: 'more', expect: null, v: chunk })).err, 'Room is full of data');
  assert.equal((await rs[0].request('op', { o: 'u', p: 'blob', v: { 0: null, 1: null, 2: null } })).ok, 1);
  await wait(300);
  assert.equal((await rs[1].request('op', { o: 's', p: 'more', v: chunk })).ok, 1);
});

test('a busy room that only overwrites itself never counts as full', async () => {
  const a = await join('zz-busy', 'al'), room = live.get('zz-busy');
  room.added = 2 * 1024 * 1024 - 100;                         // as after a few minutes of positions
  room.sizedAt = Date.now() - 1000;
  assert.equal((await a.request('op', { o: 'u', p: 'players/al', v: { x: 1.25, y: 3 } })).ok, 1);
  assert.ok(room.size < 200);
});

test("players who are playing can't be thrown out, one by one or all at once", async () => {
  const a = await join('zz-kick', 'mal'), b = await join('zz-kick', 'vic');
  await a.request('op', { o: 's', p: 'players/mal', v: { x: 1 } });
  await b.request('op', { o: 's', p: 'players/vic', v: { x: 1 } });
  await a.request('od', { k: 'r', p: 'players/vic' });
  for (const msg of [{ o: 'r', p: 'players/vic' }, { o: 'r', p: 'players/vic/x' }, { o: 's', p: 'players/vic', v: null }, { o: 'u', p: 'players', v: { vic: null } }, { o: 'r', p: 'players' }, { o: 'r', p: '' }])
    assert.equal((await a.request('op', msg)).err, 'permission_denied', JSON.stringify(msg));
  assert.equal((await a.request('cas', { p: 'players/vic/x', expect: 1, v: null })).err, 'permission_denied');
  assert.equal((await a.request('op', { o: 'r', p: 'players/mal' })).ok, 1);      // your own entry is yours to take away
  // Someone who has gone, or whose tab has stopped, can be cleared away as before.
  b.reconnection.enabled = false;
  await b.leave(true);
  assert.equal((await a.request('op', { o: 'r', p: 'players/vic' })).ok, 1);
  assert.equal((await a.request('op', { o: 'r', p: '' })).ok, 1);
});

test('a disconnect write left while it was allowed is checked again when it runs', async () => {
  const a = await join('zz-od', 'mal');
  assert.equal((await a.request('od', { k: 'r', p: 'players/vic' })).ok, 1);      // nobody of that name here yet
  const b = await join('zz-od', 'vic');
  await b.request('op', { o: 's', p: 'players/vic', v: { x: 1 } });
  a.reconnection.enabled = false;
  await a.leave(true);
  await wait(100);
  assert.deepEqual(live.get('zz-od').tree.players.vic, { x: 1 });
  assert.equal((await b.request('od', { k: 's', p: 'players/vic/note', v: 'x'.repeat(5000) })).err, 'Write too large');
});
