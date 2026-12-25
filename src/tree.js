// A room's data, kept the way the Firebase Realtime Database keeps it: one JSON tree where writing null removes a
// value and an object left with no children disappears too. Paths are "a/b/c" strings relative to the room.
// The same file runs in the browser (netrelay.js copies these functions), so it has no Node-only code.

export function splitPath(p) {
  if (p == null) return [];
  return String(p).split('/').filter(s => s.length);
}

export function joinPath(segs) { return segs.join('/'); }

const isObj = v => v !== null && typeof v === 'object';
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Names every object is born with (__proto__, constructor, toString...) are never data. Following __proto__ would
// reach every object on the server, and the others confuse pages that look a name up without checking whose it is.
const BORN = Object.prototype;
const DEEPEST = 32;                      // levels from the room down, like Firebase

// Could this be stored: plain JSON (no Map, Set, date or bytes, which don't show their size), not nested too deep and
// without those names?
export function plainValue(v, levels = DEEPEST) {
  if (v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return true;
  if (typeof v !== 'object' || levels <= 0) return false;
  if (Array.isArray(v)) return v.every(x => plainValue(x, levels - 1));
  const proto = Object.getPrototypeOf(v);
  if (proto !== BORN && proto !== null) return false;
  return Object.keys(v).every(k => !(k in BORN) && plainValue(v[k], levels - 1));
}

// Can this write go in as it is? Also turns down an update that writes inside something it sets itself (Firebase does
// too), and an index far past the end of a stored list, which would fill the gap with nothing for millions of places.
export function goodWrites(tree, writes) {
  for (const [segs, v] of writes) {
    if (segs.length > DEEPEST || segs.some(s => s in BORN) || !plainValue(v, DEEPEST - segs.length)) return false;
    let cur = tree;
    for (const s of segs) {
      if (!isObj(cur)) break;
      if (Array.isArray(cur) && !nearIndex(cur, s)) return false;
      cur = own(cur, s) ? cur[s] : null;
    }
  }
  if (writes.length > 1) {
    const paths = writes.map(w => joinPath(w[0]) + '/').sort();
    for (let i = 1; i < paths.length; i++) if (paths[i].startsWith(paths[i - 1])) return false;
  }
  return true;
}
const nearIndex = (list, s) => /^(0|[1-9]\d{0,8})$/.test(s) && Number(s) <= list.length + 16;

// Firebase never stores null, undefined, empty objects or empty arrays. Clean a value the same way.
export function clean(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = [];
    let any = false;
    for (let i = 0; i < v.length; i++) { const c = clean(v[i]); out.push(c); if (c !== null) any = true; }
    return any ? out : null;
  }
  const out = {};
  let any = false;
  for (const k of Object.keys(v)) {
    if (k in BORN) continue;
    const c = clean(v[k]);
    if (c !== null) { out[k] = c; any = true; }
  }
  return any ? out : null;
}

export function getAt(tree, segs) {
  let cur = tree;
  for (const s of segs) {
    if (!isObj(cur) || !own(cur, s)) return null;   // only what was stored, never what every object is born with
    cur = cur[s];
    if (cur === undefined) return null;
  }
  return cur === undefined ? null : cur;
}

// Returns the new root (the root itself can become null).
export function setAt(tree, segs, value) {
  if (segs.some(s => s in BORN)) return tree;
  value = clean(value);
  if (!segs.length) return value;
  const root = isObj(tree) ? tree : {};
  const stack = [root];
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (!own(cur, s) || !isObj(cur[s])) {
      if (value === null) return isObj(tree) ? tree : null;   // removing something that isn't there
      cur[s] = {};
    }
    cur = cur[s];
    stack.push(cur);
  }
  const last = segs[segs.length - 1];
  if (value === null) delete cur[last];
  else cur[last] = value;
  // Prune parents left empty, from the bottom up.
  for (let i = segs.length - 1; i >= 1; i--) {
    const node = stack[i];
    if (isEmpty(node)) delete stack[i - 1][segs[i - 1]];
    else break;
  }
  return isEmpty(root) ? null : root;
}

function isEmpty(o) {
  if (Array.isArray(o)) return !o.some(x => x !== null && x !== undefined);
  for (const k in o) if (own(o, k)) return false;
  return true;
}

// Server values: {".sv":"timestamp"} becomes the server's clock; {".sv":{"increment":n}} adds n to what's there.
export function resolveSentinels(v, now, current) {
  if (!isObj(v)) return v;
  if (own(v, '.sv')) {
    const sv = v['.sv'];
    if (sv === 'timestamp') return now;
    if (isObj(sv) && typeof sv.increment === 'number') return (typeof current === 'number' ? current : 0) + sv.increment;
    return null;
  }
  const out = Array.isArray(v) ? [] : {};
  for (const k of Object.keys(v)) if (!(k in BORN)) out[k] = resolveSentinels(v[k], now, isObj(current) && own(current, k) ? current[k] : undefined);
  return out;
}

export function hasSentinel(v) {
  if (!isObj(v)) return false;
  if (own(v, '.sv')) return true;
  for (const k of Object.keys(v)) if (hasSentinel(v[k])) return true;
  return false;
}

// Firebase-style deep equality (arrays and objects with the same keys count as equal).
export function same(a, b) {
  if (a === b) return true;
  if (!isObj(a) || !isObj(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!own(b, k) || !same(a[k], b[k])) return false;
  return true;
}

// Turn an op into the list of [segments, value] writes it makes. Ops:
//   {o:'s', p, v}   set the value at p
//   {o:'u', p, v}   update: each key of v (which may itself be a path like "a/b") is set under p
//   {o:'r', p}      remove
export function expand(op) {
  const base = splitPath(op.p);
  if (op.o === 's') return [[base, op.v]];
  if (op.o === 'r') return [[base, null]];
  if (op.o === 'u') {
    if (!isObj(op.v)) return [];
    return Object.keys(op.v).map(k => [base.concat(splitPath(k)), op.v[k]]);
  }
  return [];
}

export function applyOp(tree, op, now) {
  for (const [segs, v0] of expand(op)) {
    const v = hasSentinel(v0) ? resolveSentinels(v0, now, getAt(tree, segs)) : v0;
    tree = setAt(tree, segs, v);
  }
  return tree;
}

// Rewrites an op with its server values filled in, so everyone stores the same numbers.
export function resolveOp(tree, op, now) {
  if (!hasSentinel(op.v)) return op;
  if (op.o === 's') return { o: 's', p: op.p, v: resolveSentinels(op.v, now, getAt(tree, splitPath(op.p))) };
  if (op.o === 'u') {
    const base = splitPath(op.p), v = {};
    for (const k of Object.keys(op.v)) v[k] = resolveSentinels(op.v[k], now, getAt(tree, base.concat(splitPath(k))));
    return { o: 'u', p: op.p, v };
  }
  return op;
}
