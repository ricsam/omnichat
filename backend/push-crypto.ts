// The cryptography of encrypted push (docs/push-protocol.md):
// - HPKE (RFC 9180) base mode with DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and
//   AES-256-GCM seals a phone's push registration for the relay.
// - AES-256-GCM encrypts a notification for the phone's content key.
// - Ed25519, derived from APP_SECRET, signs a server's requests to the relay.
// Only node:crypto is used; the iOS app uses CryptoKit's HPKE, the Android app
// its own implementation, and all three are checked against the same vectors.
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

const text = (value: string) => Buffer.from(value, "utf8");
const empty = Buffer.alloc(0);

function i2osp(value: number, length: number) {
  const out = Buffer.alloc(length);
  out.writeUIntBE(value, 0, length);
  return out;
}

/** Strict base64url (no padding), unlike Buffer's lenient decoder. */
export function fromBase64url(value: string, length?: number): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1)
    throw new Error("Invalid base64url");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value)
    throw new Error("Invalid base64url");
  if (length !== undefined && bytes.length !== length)
    throw new Error("Invalid length");
  return bytes;
}

// HKDF-SHA256 (RFC 5869), split into its two steps as HPKE needs them.
function extract(salt: Uint8Array, ikm: Uint8Array) {
  return createHmac("sha256", salt.length ? salt : Buffer.alloc(32))
    .update(ikm)
    .digest();
}

function expand(prk: Uint8Array, info: Uint8Array, length: number) {
  const blocks: Buffer[] = [];
  let previous: Buffer = empty;
  for (let i = 1; blocks.length * 32 < length; i++) {
    previous = createHmac("sha256", prk)
      .update(Buffer.concat([previous, info, Buffer.from([i])]))
      .digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

/** 1 = AES-128-GCM (only for RFC 9180's own vectors), 2 = AES-256-GCM. */
export type AeadId = 1 | 2;
const aeads = {
  1: { cipher: "aes-128-gcm", keyLength: 16 },
  2: { cipher: "aes-256-gcm", keyLength: 32 },
} as const;
const KEM_ID = 0x0010; // DHKEM(P-256, HKDF-SHA256)
const KDF_ID = 0x0001; // HKDF-SHA256
const kemSuite = Buffer.concat([text("KEM"), i2osp(KEM_ID, 2)]);
const hpkeSuite = (aead: AeadId) =>
  Buffer.concat([
    text("HPKE"),
    i2osp(KEM_ID, 2),
    i2osp(KDF_ID, 2),
    i2osp(aead, 2),
  ]);

function labeledExtract(
  suite: Buffer,
  salt: Uint8Array,
  label: string,
  ikm: Uint8Array,
) {
  return extract(
    salt,
    Buffer.concat([text("HPKE-v1"), suite, text(label), ikm]),
  );
}

function labeledExpand(
  suite: Buffer,
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number,
) {
  return expand(
    prk,
    Buffer.concat([
      i2osp(length, 2),
      text("HPKE-v1"),
      suite,
      text(label),
      info,
    ]),
    length,
  );
}

function sharedSecret(dh: Uint8Array, enc: Uint8Array, publicKey: Uint8Array) {
  const prk = labeledExtract(kemSuite, empty, "eae_prk", dh);
  return labeledExpand(
    kemSuite,
    prk,
    "shared_secret",
    Buffer.concat([enc, publicKey]),
    32,
  );
}

function keySchedule(aead: AeadId, shared: Uint8Array, info: Uint8Array) {
  const suite = hpkeSuite(aead);
  const context = Buffer.concat([
    Buffer.from([0]), // mode_base
    labeledExtract(suite, empty, "psk_id_hash", empty),
    labeledExtract(suite, empty, "info_hash", info),
  ]);
  const secret = labeledExtract(suite, shared, "secret", empty);
  return {
    key: labeledExpand(suite, secret, "key", context, aeads[aead].keyLength),
    nonce: labeledExpand(suite, secret, "base_nonce", context, 12),
  };
}

/** An uncompressed SEC1 P-256 point: 0x04, X and Y. */
function p256Point(value: Uint8Array) {
  if (value.length !== 65 || value[0] !== 4)
    throw new Error("Expected an uncompressed P-256 public key");
  return Buffer.from(value);
}

/** Single-shot HPKE seal. `ephemeralKey` exists for test vectors only. */
export function hpkeSeal(
  recipientPublicKey: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
  options: { aead?: AeadId; ephemeralKey?: Uint8Array } = {},
) {
  const aead = options.aead ?? 2;
  const recipient = p256Point(recipientPublicKey);
  const ecdh = createECDH("prime256v1");
  if (options.ephemeralKey) ecdh.setPrivateKey(options.ephemeralKey);
  else ecdh.generateKeys();
  const enc = ecdh.getPublicKey(); // uncompressed
  const shared = sharedSecret(ecdh.computeSecret(recipient), enc, recipient);
  const { key, nonce } = keySchedule(aead, shared, info);
  const cipher = createCipheriv(aeads[aead].cipher, key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { enc, ciphertext };
}

/** Single-shot HPKE open; throws on any failure. */
export function hpkeOpen(
  recipientPrivateKey: Uint8Array,
  enc: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
  options: { aead?: AeadId } = {},
) {
  const aead = options.aead ?? 2;
  if (ciphertext.length < 16) throw new Error("Ciphertext too short");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(recipientPrivateKey);
  const point = p256Point(enc);
  const shared = sharedSecret(
    ecdh.computeSecret(point),
    point,
    ecdh.getPublicKey(),
  );
  const { key, nonce } = keySchedule(aead, shared, info);
  const decipher = createDecipheriv(aeads[aead].cipher, key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  return Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
}

// ---- Relay keys and sealed registrations ----

export const REGISTRATION_INFO = text("omnichat-push registration v1");
export const KEY_ID = /^[A-Za-z0-9_-]{1,16}$/;

export interface RelayPrivateKey {
  id: string;
  privateKey: Buffer; // the 32-byte P-256 scalar
  publicKey: Buffer; // uncompressed, 65 bytes
}

/** A relay key from a PKCS#8 or SEC1 PEM (literal \n accepted, as for APNs). */
export function relayKeyFromPem(id: string, pem: string): RelayPrivateKey {
  if (!KEY_ID.test(id)) throw new Error("Invalid relay key ID");
  const key = createPrivateKey(pem.replaceAll("\\n", "\n"));
  if (
    key.asymmetricKeyType !== "ec" ||
    key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  )
    throw new Error("Expected a P-256 key");
  const privateKey = fromBase64url(key.export({ format: "jwk" }).d!, 32);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(privateKey);
  return { id, privateKey, publicKey: ecdh.getPublicKey() };
}

/** Phones compile in "<id>:<base64url public key>". */
export const relayPublicKeyString = (key: {
  id: string;
  publicKey: Uint8Array;
}) => `${key.id}:${Buffer.from(key.publicKey).toString("base64url")}`;

export function parseRelayPublicKey(value: string) {
  const [id, encoded, extra] = value.split(":");
  if (!id || !KEY_ID.test(id) || !encoded || extra !== undefined)
    throw new Error("Invalid relay public key");
  return { id, publicKey: p256Point(fromBase64url(encoded, 65)) };
}

/** What a phone seals: the relay reads it, its server never does. */
export interface Registration {
  v: 1;
  app: string;
  platform: "ios" | "android";
  environment?: "production" | "sandbox";
  token: string;
  voipToken?: string;
  server: string; // the server's Ed25519 public key, base64url
  iat: number; // seconds
}

export function sealRegistration(
  relay: { id: string; publicKey: Uint8Array },
  registration: Registration,
  ephemeralKey?: Uint8Array,
) {
  const { enc, ciphertext } = hpkeSeal(
    relay.publicKey,
    REGISTRATION_INFO,
    empty,
    text(JSON.stringify(registration)),
    { ephemeralKey },
  );
  return `${relay.id}.${Buffer.concat([enc, ciphertext]).toString("base64url")}`;
}

/** Throws unless one of `keys` opens it; the caller validates the JSON. */
export function openRegistration(
  keys: ReadonlyMap<string, RelayPrivateKey>,
  sealed: string,
): unknown {
  const dot = sealed.indexOf(".");
  const key = dot > 0 ? keys.get(sealed.slice(0, dot)) : undefined;
  if (!key) throw new Error("Unknown relay key");
  const bytes = fromBase64url(sealed.slice(dot + 1));
  if (bytes.length < 65 + 16) throw new Error("Registration too short");
  const plaintext = hpkeOpen(
    key.privateKey,
    bytes.subarray(0, 65),
    REGISTRATION_INFO,
    empty,
    bytes.subarray(65),
  );
  return JSON.parse(plaintext.toString("utf8"));
}

// ---- Notification payloads ----

export interface ContentKey {
  id: string; // KEY_ID
  secret: Buffer; // 32 bytes
}

/** The notification a phone decrypts: a flat object of strings. */
export type PayloadFields = Record<string, string>;

const PAD_BLOCK = 256;

/**
 * Encrypts `fields` for the phone's content key: base64url of the 12-byte
 * nonce, the AES-256-GCM ciphertext and its 16-byte tag, authenticating the
 * key ID. A "pad" field of spaces rounds the plaintext up to a multiple of 256
 * bytes, so ciphertext sizes don't reveal message lengths.
 */
export function encryptPayload(
  key: ContentKey,
  fields: PayloadFields,
  nonce: Uint8Array = randomBytes(12),
) {
  const bare = JSON.stringify({ ...fields, pad: "" });
  const missing =
    (PAD_BLOCK - (Buffer.byteLength(bare) % PAD_BLOCK)) % PAD_BLOCK;
  const plaintext = text(
    JSON.stringify({ ...fields, pad: " ".repeat(missing) }),
  );
  const cipher = createCipheriv("aes-256-gcm", key.secret, nonce);
  cipher.setAAD(text(key.id));
  return Buffer.concat([
    nonce,
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
}

export function decryptPayload(
  key: ContentKey,
  encoded: string,
): PayloadFields {
  const bytes = fromBase64url(encoded);
  if (bytes.length < 12 + 16) throw new Error("Payload too short");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key.secret,
    bytes.subarray(0, 12),
  );
  decipher.setAAD(text(key.id));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  const plaintext = Buffer.concat([
    decipher.update(bytes.subarray(12, bytes.length - 16)),
    decipher.final(),
  ]);
  const parsed: unknown = JSON.parse(plaintext.toString("utf8"));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== "string")
  )
    throw new Error("Invalid payload");
  const { pad: _, ...fields } = parsed as PayloadFields;
  return fields;
}

// ---- Server signing keys and signed requests ----

const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const SIGNING_INFO = "omnichat push relay signing key v1";

export interface SigningKey {
  privateKey: KeyObject;
  publicKey: string; // raw 32 bytes, base64url
}

/** Deterministic from APP_SECRET: restoring a backup keeps registrations valid. */
export function serverSigningKey(appSecret: string): SigningKey {
  const seed = Buffer.from(
    hkdfSync("sha256", text(appSecret), empty, SIGNING_INFO, 32),
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8, seed]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({
    format: "der",
    type: "spki",
  });
  return { privateKey, publicKey: spki.subarray(-32).toString("base64url") };
}

const signedMessage = (timestamp: string, body: Uint8Array) =>
  Buffer.concat([text(`omnichat-push v1\n${timestamp}\n`), body]);

export function signRequest(key: SigningKey, timestamp: number, body: string) {
  return sign(
    null,
    signedMessage(String(timestamp), text(body)),
    key.privateKey,
  ).toString("base64url");
}

export function verifyRequest(
  serverKey: string,
  timestamp: string,
  body: Uint8Array,
  signature: string,
) {
  try {
    const publicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI, fromBase64url(serverKey, 32)]),
      format: "der",
      type: "spki",
    });
    return verify(
      null,
      signedMessage(timestamp, body),
      publicKey,
      fromBase64url(signature, 64),
    );
  } catch {
    return false;
  }
}
