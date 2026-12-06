// node:crypto 的最小替身：moejs 里没有 node 模块，只有 host.crypto 的
// randomHex / md5。这里补齐 openfanqie 用到的 hash 与 AES-CBC。
import md5 from 'js-md5';
import { sha512 } from 'js-sha512';
import aesjs from 'aes-js';
import { Buffer } from 'buffer';

function bytesOf(data) {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  return Buffer.from(data);
}

function concat(chunks) {
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

export function createHash(algorithm) {
  const alg = String(algorithm).toLowerCase();
  if (alg !== 'md5' && alg !== 'sha512') throw new Error('unsupported hash: ' + algorithm);
  const chunks = [];
  return {
    update(data) {
      chunks.push(bytesOf(data));
      return this;
    },
    digest(encoding) {
      const data = concat(chunks);
      const out =
        alg === 'md5' ? Buffer.from(md5.array(data)) : Buffer.from(sha512.array(data));
      return encoding ? out.toString(encoding) : out;
    },
  };
}

// host.crypto.randomHex 固定返回 32 字节，按需截断或拼接。
export function randomBytes(size) {
  const need = Number(size) || 0;
  if (need <= 0) return Buffer.alloc(0);
  let out = Buffer.alloc(0);
  while (out.length < need) {
    out = Buffer.concat([out, Buffer.from(host.crypto.randomHex(), 'hex')]);
  }
  return out.subarray(0, need);
}

export function randomUUID() {
  const b = Buffer.from(randomBytes(16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 10
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function pkcs7Pad(data) {
  const pad = 16 - (data.length % 16);
  return Buffer.concat([data, Buffer.alloc(pad, pad)]);
}

function pkcs7Unpad(data) {
  if (data.length === 0) return data;
  const pad = data[data.length - 1];
  // 只接受合法填充，避免把明文里的巧合字节当填充吃掉。
  if (pad < 1 || pad > 16 || pad > data.length) return data;
  for (let i = data.length - pad; i < data.length; i++) {
    if (data[i] !== pad) return data;
  }
  return data.subarray(0, data.length - pad);
}

function cbc(algorithm, key, iv, decrypting) {
  if (!/^aes-(128|192|256)-cbc$/.test(String(algorithm))) {
    throw new Error('unsupported cipher: ' + algorithm);
  }
  const op = new aesjs.ModeOfOperation.cbc(new Uint8Array(key), new Uint8Array(iv));
  let autoPadding = true;
  const chunks = [];
  let finished = false;

  return {
    setAutoPadding(on) {
      autoPadding = on !== false;
      return this;
    },
    update(data) {
      chunks.push(bytesOf(data));
      return Buffer.alloc(0); // CBC 需要整块，统一在 final 输出
    },
    final() {
      if (finished) throw new Error('cipher already finalized');
      finished = true;
      let data = concat(chunks);
      if (decrypting) {
        if (data.length % 16 !== 0) throw new Error('ciphertext length is not a multiple of 16');
        let out = Buffer.from(op.decrypt(data));
        if (autoPadding) out = pkcs7Unpad(out);
        return out;
      }
      if (autoPadding) data = pkcs7Pad(data);
      if (data.length % 16 !== 0) throw new Error('plaintext length is not a multiple of 16');
      return Buffer.from(op.encrypt(data));
    },
  };
}

export function createCipheriv(algorithm, key, iv) {
  return cbc(algorithm, key, iv, false);
}

export function createDecipheriv(algorithm, key, iv) {
  return cbc(algorithm, key, iv, true);
}
