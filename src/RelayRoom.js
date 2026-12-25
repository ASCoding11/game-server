// One RelayRoom per game room code (for example "cl-4821"). It holds the same data the game used to keep under
// rooms/<code> in Firebase and passes every change on to the other players, the way Firebase did, but from a
// server near the players and without per-gigabyte download charges.
//
// Messages from the page (all answered, so the page knows each write landed):
//   op    {o:'s'|'u'|'r', p, v}         set / update / remove at path p (relative to the room)
//   cas   {p, expect, v}                write v only if the value at p is still `expect` (transactions)
//   od    {k:'s'|'u'|'r'|'c', p, v}     on-disconnect writes ('c' cancels the ones at or under p), up to 4 KB each
//   sync  {}                            the whole room again (after a reconnect)
//   time  {}                            the server clock
// Messages to the page:
//   hello {uid, now, tree}              sent once on join
//   x     op                            someone else's write, with server values filled in
import { Room } from '@colyseus/core';
import { splitPath, getAt, applyOp, resolveOp, expand, same, clean, plainValue, goodWrites } from './tree.js';

// A room code: most games use <prefix>-<code> (cl-4821, ss-pub-2); Rumble Karts' codes have no prefix (lobby-2, maple42).
export const ROOM_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,44}$/;
export const live = new Map();          // room code -> RelayRoom, for /peek

const RECONNECT_S = 15;                 // a dropped player has this long to come back before their disconnect writes run
export const MAX_OP_BYTES = 64 * 1024;
const MAX_OD_BYTES = 4 * 1024;          // a disconnect write is held outside the room's data, so it stays small
const MAX_ROOM_BYTES = 2 * 1024 * 1024;
const RATE = 120, BURST = 240;          // writes per second per player (games send 10-20)
const BYTE_RATE = 256 * 1024, BYTE_BURST = 1024 * 1024;   // and bytes per second (the busiest host sends about 60 KB)
const MAX_ROOMS_EACH = 20;              // rooms one player may have opened that are still in memory

const made = new Map();                 // uid -> how many rooms in memory they opened

const bytesOf = v => Buffer.byteLength(JSON.stringify(v === undefined ? null : v));

export class RelayRoom extends Room {
  static lingerMs = 2 * 60 * 1000;      // keep an empty room's data this long, like a refresh or a quick rejoin needs
  static activeMs = 5000;               // a player who wrote their own entry this recently is playing
  maxClients = 40;
  autoDispose = false;

  // Runs before a room is made or joined, so someone who isn't signed in never gets as far as opening one.
  static async onAuth(token, options) {
    if (!RelayRoom.verify) throw new Error('Server not configured');
    const auth = await RelayRoom.verify(options && options.token);
    options.by = auth.uid;              // onCreate only gets the options (this replaces whatever the page put there)
    return auth;
  }

  onCreate(options) {
    const key = options && options.room;
    if (typeof key !== 'string' || !ROOM_KEY.test(key)) throw new Error('Bad room code');
    if (live.has(key)) throw new Error('That room is full');
    const mine = made.get(options.by) || 0;
    if (mine >= MAX_ROOMS_EACH) throw new Error('Too many rooms');
    this.by = options.by;
    made.set(this.by, mine + 1);
    this.key = key;
    this.tree = null;
    this.od = new Map();                // sessionId -> Map(path -> op)
    this.size = 0; this.added = 0; this.sizedAt = 0;   // see hasRoomFor
    live.set(key, this);
    this.setMetadata({ room: key });
    this.linger();                      // in case whoever opened it never arrives

    this.onMessage('op', (client, msg) => this.handleOp(client, msg));
    this.onMessage('cas', (client, msg) => this.handleCas(client, msg));
    this.onMessage('od', (client, msg) => this.handleOd(client, msg));
    this.onMessage('sync', client => this.handleSync(client));
    this.onMessage('time', () => Date.now());
  }

  // Close the room after a while with nobody in it.
  linger() {
    if (this.lingerT) this.lingerT.clear();
    this.lingerT = this.clock.setTimeout(() => this.disconnect(), RelayRoom.lingerMs);
  }

  onJoin(client, options, auth) {
    if (this.lingerT) { this.lingerT.clear(); this.lingerT = null; }
    client.userData = { uid: auth.uid, bucket: BURST, bytes: BYTE_BURST, at: Date.now(), wrote: 0 };
    client.send('hello', { uid: auth.uid, now: Date.now(), tree: this.tree });
  }

  onDrop(client) {
    // Brief Wi-Fi drops shouldn't count as leaving: hold the seat and the disconnect writes for a few seconds.
    this.allowReconnection(client, RECONNECT_S);
  }

  onReconnect(client) {
    client.send('hello', { uid: client.userData.uid, now: Date.now(), tree: this.tree });
  }

  onLeave(client) {
    const ops = this.od.get(client.sessionId);
    this.od.delete(client.sessionId);
    // Checked again now: it may have been allowed, or have fitted, when it was left with us and not any more.
    if (ops) for (const op of ops.values()) {
      if (this.allowed(client.userData.uid, op) && this.takeRoom(op, bytesOf(op))) this.commit(op, null);
    }
    if (this.clients.length === 0) this.linger();
  }

  onDispose() {
    if (live.get(this.key) === this) live.delete(this.key);
    const n = (made.get(this.by) || 0) - 1;
    if (n > 0) made.set(this.by, n); else made.delete(this.by);
  }

  // ---- writes ----

  allowed(uid, op) {
    // A player may only write their own players/<uid> entry. Anyone may remove the entry of someone who has gone or
    // gone quiet, and the whole room once nobody else is playing in it (games clean up after each other). Anything
    // else in the room is shared, as it was in Firebase.
    const writes = expand(op);
    if (!goodWrites(this.tree, writes)) return false;
    for (const [segs, v] of writes) {
      const removing = clean(v) === null;
      if (segs.length === 0 || (segs[0] === 'players' && segs.length === 1)) {
        if (!removing || this.playing(u => u !== uid)) return false;
      } else if (segs[0] === 'players' && segs[1] !== uid) {
        if (!removing || this.playing(u => u === segs[1])) return false;
      }
    }
    return true;
  }

  // Is anyone who matches here and playing? (Someone whose connection has dropped isn't in this.clients.)
  playing(match) {
    const since = Date.now() - RelayRoom.activeMs;
    return this.clients.some(c => c.userData && c.userData.wrote > since && match(c.userData.uid));
  }

  // Makes room for an op of `bytes`, or says there is none. Removing always fits: it's how a full room shrinks.
  takeRoom(op, bytes) {
    if (!expand(op).some(w => clean(w[1]) !== null)) return true;
    if (!this.hasRoomFor(bytes)) return false;
    this.added += bytes;
    return true;
  }

  // Would `bytes` more still fit? Measuring a big room takes a few milliseconds, so it's only done once what has been
  // written since the last time could have filled it, and at most four times a second.
  hasRoomFor(bytes) {
    if (this.size + this.added + bytes <= MAX_ROOM_BYTES) return true;
    const t = Date.now();
    if (t - this.sizedAt < 250) return false;
    this.size = bytesOf(this.tree);
    this.added = 0;
    this.sizedAt = t;
    return this.size + bytes <= MAX_ROOM_BYTES;
  }

  // Fills a player's allowance up again for the time that has passed. False while they have used it all.
  mayTalk(u) {
    const t = Date.now();
    u.bucket = Math.min(BURST, u.bucket + (t - u.at) * RATE / 1000);
    u.bytes = Math.min(BYTE_BURST, u.bytes + (t - u.at) * BYTE_RATE / 1000);
    u.at = t;
    if (u.bucket < 1 || u.bytes <= 0) return false;
    u.bucket -= 1;
    return true;
  }

  // The limits every message has to pass: { err } if it doesn't, { size } in bytes if it does. What it weighs comes out
  // of the player's allowance either way, because a message that is refused has been read too.
  check(client, msg) {
    const u = client.userData;
    if (!this.mayTalk(u)) return { err: 'Too many writes' };
    if (!msg || typeof msg !== 'object') return { err: 'Bad write' };
    if (typeof msg.p !== 'string' || msg.p.length > 512) return { err: 'Bad path' };
    if (!plainValue(msg.v) || !plainValue(msg.expect)) { u.bytes -= MAX_OP_BYTES; return { err: 'Bad value' }; }
    const size = bytesOf(msg);
    u.bytes -= size;
    return size > MAX_OP_BYTES ? { err: 'Write too large' } : { size };
  }

  // Turns a write down with what the room holds there instead, so the page can put that back. That comes out of the
  // same allowance, or a few bytes could ask for a whole room over and over.
  refuse(client, err, p) {
    const u = client.userData;
    if (u.bytes <= 0) return { err: 'Too many writes' };
    const cur = getAt(this.tree, splitPath(p));
    u.bytes -= bytesOf(cur);
    return { err, cur };
  }

  handleSync(client) {
    if (!this.mayTalk(client.userData)) throw new Error('Too many requests');
    client.userData.bytes -= bytesOf(this.tree);
    return { now: Date.now(), tree: this.tree };
  }

  validOp(msg) {
    return msg && (msg.o === 's' || msg.o === 'u' || msg.o === 'r') && typeof msg.p === 'string';
  }

  // Applies an op, tells everyone except `from`, and returns the op with server values filled in.
  commit(op, from) {
    const now = Date.now();
    const resolved = resolveOp(this.tree, { o: op.o, p: op.p, v: op.v }, now);
    this.tree = applyOp(this.tree, resolved, now);
    this.broadcast('x', resolved, from ? { except: from } : undefined);
    return resolved;
  }

  // A player's write that has passed check(): is it allowed, and does it fit? Then it goes in.
  write(client, op, size) {
    const u = client.userData;
    if (!this.allowed(u.uid, op)) return this.refuse(client, 'permission_denied', op.p);
    if (!this.takeRoom(op, size)) return { err: 'Room is full of data' };
    // (An entry under players that isn't being removed can only be their own, see allowed.)
    if (expand(op).some(([segs, v]) => segs[0] === 'players' && clean(v) !== null)) u.wrote = Date.now();
    const r = this.commit(op, client);
    return { ok: 1, v: r.v };
  }

  handleOp(client, msg) {
    const { err, size } = this.check(client, msg);
    if (err) return { err };
    if (!this.validOp(msg)) return { err: 'Bad write' };
    const r = this.write(client, msg, size);
    if (r.ok && r.v === msg.v) delete r.v;   // nothing was filled in, so the page already has it
    return r;
  }

  handleCas(client, msg) {
    const { err, size } = this.check(client, msg);
    if (err) return { err };
    if (!same(clean(getAt(this.tree, splitPath(msg.p))), clean(msg.expect))) return this.refuse(client, 'conflict', msg.p);
    return this.write(client, { o: 's', p: msg.p, v: msg.v }, size);
  }

  handleOd(client, msg) {
    const { err, size } = this.check(client, msg);
    if (err) return { err };
    if (size > MAX_OD_BYTES) return { err: 'Write too large' };
    let ops = this.od.get(client.sessionId);
    if (!ops) this.od.set(client.sessionId, ops = new Map());
    const p = splitPath(msg.p).join('/');
    if (msg.k === 'c') {
      for (const k of [...ops.keys()]) if (k === p || k.startsWith(p + '/') || p === '') ops.delete(k);
      return { ok: 1 };
    }
    const op = { o: msg.k, p, v: msg.v };
    if (!this.validOp(op)) return { err: 'Bad write' };
    if (!this.allowed(client.userData.uid, op)) return { err: 'permission_denied' };
    if (ops.size >= 32 && !ops.has(p)) return { err: 'Too many disconnect writes' };
    ops.set(p, op);
    return { ok: 1 };
  }
}
