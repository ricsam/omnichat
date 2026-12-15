import { expect, test } from "bun:test";
import { createECDH, generateKeyPairSync } from "node:crypto";
import {
  decryptPayload,
  encryptPayload,
  fromBase64url,
  hpkeOpen,
  hpkeSeal,
  openRegistration,
  parseRelayPublicKey,
  relayKeyFromPem,
  relayPublicKeyString,
  sealRegistration,
  serverSigningKey,
  signRequest,
  verifyRequest,
  type AeadId,
  type Registration,
} from "../../backend/push-crypto";
import vectors from "../fixtures/push-vectors.json";
import { TEST_CONTENT_KEY, buildVectors, testRelayKey } from "./push-vectors";

const hex = (value: string) => Buffer.from(value, "hex");

test("the shared vectors file matches this implementation", () => {
  expect(JSON.parse(JSON.stringify(buildVectors()))).toEqual(vectors);
});

test("HPKE matches RFC 9180's P-256 vectors, both ways", () => {
  for (const v of vectors.hpke) {
    const aead = v.aead as AeadId;
    const { enc, ciphertext } = hpkeSeal(
      hex(v.pkRm),
      hex(v.info),
      hex(v.aad),
      hex(v.plaintext),
      { aead, ephemeralKey: hex(v.skEm) },
    );
    expect(enc.toString("hex")).toBe(v.enc);
    expect(ciphertext.toString("hex")).toBe(v.ciphertext);
    expect(
      hpkeOpen(
        hex(v.skRm),
        hex(v.enc),
        hex(v.info),
        hex(v.aad),
        hex(v.ciphertext),
        {
          aead,
        },
      ).toString("hex"),
    ).toBe(v.plaintext);
  }
});

test("HPKE rejects tampering, another key, other info and invalid points", () => {
  const relay = testRelayKey();
  const info = Buffer.from("info");
  const { enc, ciphertext } = hpkeSeal(
    relay.publicKey,
    info,
    Buffer.alloc(0),
    Buffer.from("hi"),
  );
  expect(
    hpkeOpen(
      relay.privateKey,
      enc,
      info,
      Buffer.alloc(0),
      ciphertext,
    ).toString(),
  ).toBe("hi");
  const flipped = Buffer.from(ciphertext);
  flipped[0] ^= 1;
  const other = createECDH("prime256v1");
  other.generateKeys();
  for (const open of [
    () => hpkeOpen(relay.privateKey, enc, info, Buffer.alloc(0), flipped),
    () =>
      hpkeOpen(other.getPrivateKey(), enc, info, Buffer.alloc(0), ciphertext),
    () =>
      hpkeOpen(
        relay.privateKey,
        enc,
        Buffer.from("other"),
        Buffer.alloc(0),
        ciphertext,
      ),
    () => hpkeOpen(relay.privateKey, enc, info, Buffer.from("aad"), ciphertext),
    () =>
      hpkeOpen(
        relay.privateKey,
        Buffer.alloc(65, 4),
        info,
        Buffer.alloc(0),
        ciphertext,
      ),
    () =>
      hpkeOpen(
        relay.privateKey,
        enc.subarray(1),
        info,
        Buffer.alloc(0),
        ciphertext,
      ),
  ])
    expect(open).toThrow();
  // A fresh ephemeral key each time.
  expect(
    hpkeSeal(relay.publicKey, info, Buffer.alloc(0), Buffer.from("hi")).enc,
  ).not.toEqual(enc);
});

test("sealed registrations open only with the relay key they name", () => {
  const relay = testRelayKey();
  const keys = new Map([[relay.id, relay]]);
  for (const r of vectors.registrations) {
    expect(openRegistration(keys, r.sealed)).toEqual(r.claims);
    expect(JSON.stringify(r.claims)).toBe(r.plaintext);
  }
  const claims = vectors.registrations[0].claims as Registration;
  const sealed = sealRegistration(relay, claims);
  expect(sealed).toStartWith("test.");
  expect(openRegistration(keys, sealed)).toEqual(claims);
  for (const bad of [
    sealed.replace("test.", "other."),
    sealed.replace("test.", ""),
    `${sealed}A`,
    sealed.slice(0, -4),
    "test.!!!",
  ])
    expect(() => openRegistration(keys, bad)).toThrow();
  // Relay public keys travel as "<id>:<base64url point>".
  const compiled = relayPublicKeyString(relay);
  expect(compiled).toBe(vectors.relayKey.compiled);
  expect(parseRelayPublicKey(compiled).publicKey).toEqual(relay.publicKey);
  for (const bad of [
    "test",
    ":AAAA",
    `x y:${compiled.split(":")[1]}`,
    `${compiled}:x`,
  ])
    expect(() => parseRelayPublicKey(bad)).toThrow();
});

test("relay keys load from PEM, with literal \\n line breaks", () => {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const key = relayKeyFromPem("k1", pem.replaceAll("\n", "\\n"));
  expect(key.publicKey).toHaveLength(65);
  expect(key.privateKey).toHaveLength(32);
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  expect(() =>
    relayKeyFromPem(
      "k1",
      rsa.export({ type: "pkcs8", format: "pem" }).toString(),
    ),
  ).toThrow();
  expect(() => relayKeyFromPem("bad id", pem)).toThrow();
});

test("payloads decrypt only with their key and key ID, padded to 256 bytes", () => {
  const key = {
    id: vectors.contentKey.id,
    secret: fromBase64url(vectors.contentKey.secret, 32),
  };
  for (const p of vectors.payloads) {
    expect(decryptPayload(key, p.encrypted)).toEqual(
      p.fields as unknown as Record<string, string>,
    );
    const bytes = fromBase64url(p.encrypted);
    expect((bytes.length - 12 - 16) % 256).toBe(0);
  }
  const fields = { kind: "message", body: "x".repeat(300) };
  const encrypted = encryptPayload(TEST_CONTENT_KEY, fields);
  expect(fromBase64url(encrypted).length - 28).toBe(512);
  expect(decryptPayload(TEST_CONTENT_KEY, encrypted)).toEqual(fields);
  expect(encryptPayload(TEST_CONTENT_KEY, fields)).not.toBe(encrypted);
  expect(() =>
    decryptPayload({ ...TEST_CONTENT_KEY, id: "other" }, encrypted),
  ).toThrow();
  expect(() =>
    decryptPayload(
      { ...TEST_CONTENT_KEY, secret: Buffer.alloc(32) },
      encrypted,
    ),
  ).toThrow();
  const nonStrings = encryptPayload(TEST_CONTENT_KEY, {
    kind: 1 as unknown as string,
  });
  expect(() => decryptPayload(TEST_CONTENT_KEY, nonStrings)).toThrow(
    "Invalid payload",
  );
});

test("servers sign requests with a key derived from APP_SECRET", () => {
  const key = serverSigningKey(vectors.server.appSecret);
  expect(key.publicKey).toBe(vectors.server.publicKey);
  expect(
    serverSigningKey("another-secret-0123456789012345678901").publicKey,
  ).not.toBe(key.publicKey);
  const { timestamp, body, signature } = vectors.request;
  expect(signRequest(key, timestamp, body)).toBe(signature);
  const bytes = Buffer.from(body);
  expect(
    verifyRequest(key.publicKey, String(timestamp), bytes, signature),
  ).toBe(true);
  expect(
    verifyRequest(key.publicKey, String(timestamp + 1), bytes, signature),
  ).toBe(false);
  expect(
    verifyRequest(
      key.publicKey,
      String(timestamp),
      Buffer.from(`${body} `),
      signature,
    ),
  ).toBe(false);
  expect(
    verifyRequest("A".repeat(43), String(timestamp), bytes, signature),
  ).toBe(false);
  expect(verifyRequest(key.publicKey, String(timestamp), bytes, "bad")).toBe(
    false,
  );
});

test("base64url decoding is strict", () => {
  expect(fromBase64url("AQID")).toEqual(Buffer.from([1, 2, 3]));
  for (const bad of ["AQID=", "AQ+D", "A", "AQ I", "AR"])
    expect(() => fromBase64url(bad)).toThrow();
  expect(() => fromBase64url("AQID", 4)).toThrow();
});
