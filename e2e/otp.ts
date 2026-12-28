import { createHmac } from "node:crypto";

export function otp(secret: string, step = Math.floor(Date.now() / 30000)) {
  const bits = [...secret].map(c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(counter).digest();
  return String(digest.readUInt32BE(digest[19]! & 15) & 0x7fffffff).padStart(6, "0").slice(-6);
}
