// Canonical JSON: object keys sorted by UTF-16 code units, no insignificant
// whitespace, numbers in ECMAScript shortest form. Values that JSON cannot
// represent exactly (undefined, NaN, Infinity, BigInt, functions, symbols,
// Dates, Maps, class instances, cycles) are refused rather than coerced, so
// two equal values always serialize to the same bytes.

import { createHash } from 'node:crypto';

export class CanonicalJsonError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CanonicalJsonError';
    this.code = 'NOT_CANONICALIZABLE';
  }
}

const MAX_DEPTH = 512;

function enc(value, depth, seen) {
  if (depth > MAX_DEPTH) throw new CanonicalJsonError('value nests deeper than 512 levels');
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError(`non-finite number ${value}`);
      return Object.is(value, -0) ? '0' : JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (seen.has(value)) throw new CanonicalJsonError('cyclic value');
      seen.add(value);
      let out;
      if (Array.isArray(value)) {
        const parts = [];
        for (let i = 0; i < value.length; i++) {
          if (!(i in value)) throw new CanonicalJsonError('sparse array');
          parts.push(enc(value[i], depth + 1, seen));
        }
        out = `[${parts.join(',')}]`;
      } else {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
          throw new CanonicalJsonError(`unsupported object type ${value.constructor?.name ?? 'unknown'}`);
        }
        const keys = Object.keys(value).sort();
        const parts = keys.map((k) => {
          const v = value[k];
          if (v === undefined) throw new CanonicalJsonError(`undefined value at key ${JSON.stringify(k)}`);
          return `${JSON.stringify(k)}:${enc(v, depth + 1, seen)}`;
        });
        out = `{${parts.join(',')}}`;
      }
      seen.delete(value);
      return out;
    }
    default:
      throw new CanonicalJsonError(`unsupported type ${typeof value}`);
  }
}

export function canonicalJson(value) {
  return enc(value, 0, new Set());
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}
