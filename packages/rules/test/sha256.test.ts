import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  sha256,
  u16LeFromBytes,
  u32LeFromBytes,
  u64Le,
  utf8,
} from "../src/index.ts";
import { rngFrom } from "./helpers.ts";

function referenceSha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

test("sha256 matches known vectors and node:crypto across block boundaries", () => {
  assert.equal(
    bytesToHex(sha256(utf8("abc"))),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  );
  assert.equal(
    bytesToHex(sha256(new Uint8Array(0))),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  );
  const lengths = [0, 1, 2, 3, 31, 32, 33, 54, 55, 56, 57, 63, 64, 65, 119, 120, 128, 255, 1024];
  for (const len of lengths) {
    const data = new Uint8Array(len);
    for (let i = 0; i < len; i++) data[i] = (i * 37 + 11) & 0xff;
    assert.equal(bytesToHex(sha256(data)), bytesToHex(referenceSha256(data)), `len ${len}`);
  }
});

test("sha256 matches node:crypto for derived random-looking payloads", () => {
  for (let i = 0; i < 25; i++) {
    const data = rngFrom(`sha256-test-${i}`).slice(0, (i * 13) % 97);
    assert.equal(bytesToHex(sha256(data)), bytesToHex(referenceSha256(data)));
  }
});

test("hex/bytes/endian helpers round trip", () => {
  const bytes = hexToBytes("00ff10ab");
  assert.deepEqual([...bytes], [0, 255, 16, 171]);
  assert.equal(bytesToHex(bytes), "00ff10ab");
  assert.deepEqual([...u64Le(0x0102030405060708n)], [8, 7, 6, 5, 4, 3, 2, 1]);
  assert.deepEqual([...u64Le(5)], [5, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(u32LeFromBytes(Uint8Array.of(1, 2, 3, 4), 0), 0x04030201);
  assert.equal(u16LeFromBytes(Uint8Array.of(0x34, 0x12, 9), 0), 0x1234);
  assert.deepEqual([...concatBytes(Uint8Array.of(1), Uint8Array.of(2, 3))], [1, 2, 3]);
  assert.throws(() => hexToBytes("abc"));
  assert.throws(() => hexToBytes("zz"));
  assert.throws(() => u64Le(-1));
});
