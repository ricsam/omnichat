// Builds tests/fixtures/push-vectors.json, the vectors the server, the relay
// and both apps test against (docs/push-protocol.md). Everything here is
// deterministic. Regenerate with: bun tests/backend/push-vectors.ts --write
import { createECDH, createHash } from "node:crypto";
import {
  encryptPayload,
  relayPublicKeyString,
  sealRegistration,
  serverSigningKey,
  signRequest,
  type ContentKey,
  type PayloadFields,
  type Registration,
} from "../../backend/push-crypto";
import {
  encryptedApnsRequest,
  encryptedFcmData,
  type PushClass,
} from "../../backend/push-providers";

export const VECTORS_PATH = new URL(
  "../fixtures/push-vectors.json",
  import.meta.url,
).pathname;

// RFC 9180 (CFRG test-vectors.json): mode_base, DHKEM(P-256, HKDF-SHA256),
// HKDF-SHA256 with AES-128-GCM (aead 1, RFC 9180 A.3.1) and AES-256-GCM
// (aead 2, the suite Omnichat uses), first encryption (sequence 0). Hex.
const hpke = [
  {
    aead: 1,
    info: "4f6465206f6e2061204772656369616e2055726e",
    skEm: "4995788ef4b9d6132b249ce59a77281493eb39af373d236a1fe415cb0c2d7beb",
    pkEm: "04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b325ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4",
    skRm: "f3ce7fdae57e1a310d87f1ebbde6f328be0a99cdbcadf4d6589cf29de4b8ffd2",
    pkRm: "04fe8c19ce0905191ebc298a9245792531f26f0cece2460639e8bc39cb7f706a826a779b4cf969b8a0e539c7f62fb3d30ad6aa8f80e30f1d128aafd68a2ce72ea0",
    enc: "04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b325ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4",
    sharedSecret:
      "c0d26aeab536609a572b07695d933b589dcf363ff9d93c93adea537aeabb8cb8",
    key: "868c066ef58aae6dc589b6cfdd18f97e",
    baseNonce: "4e0bc5018beba4bf004cca59",
    aad: "436f756e742d30",
    plaintext: "4265617574792069732074727574682c20747275746820626561757479",
    ciphertext:
      "5ad590bb8baa577f8619db35a36311226a896e7342a6d836d8b7bcd2f20b6c7f9076ac232e3ab2523f39513434",
  },
  {
    aead: 2,
    info: "4f6465206f6e2061204772656369616e2055726e",
    skEm: "90345e3a1d116c1dd39ae76d95ab858c142223a63e44f8f85318cfa91a84858e",
    pkEm: "04c06b4f6bebc7bb495cb797ab753f911aff80aefb86fd8b6fcc35525f3ab5f03e0b21bd31a86c6048af3cb2d98e0d3bf01da5cc4c39ff5370d331a4f1f7d5a4e0",
    skRm: "317f915db7bc629c48fe765587897e01e282d3e8445f79f27f65d031a88082b2",
    pkRm: "04abc7e49a4c6b3566d77d0304addc6ed0e98512ffccf505e6a8e3eb25c685136f853148544876de76c0f2ef99cdc3a05ccf5ded7860c7c021238f9e2073d2356c",
    enc: "04c06b4f6bebc7bb495cb797ab753f911aff80aefb86fd8b6fcc35525f3ab5f03e0b21bd31a86c6048af3cb2d98e0d3bf01da5cc4c39ff5370d331a4f1f7d5a4e0",
    sharedSecret:
      "48893fecd82f7c3456af6a42d8f56325d21e08c10fa81299986aaff54cde7b49",
    key: "ee16802a936d5f544771131900ee6973d0551de9e852ece2ef34bf0d5f9e1d1d",
    baseNonce: "9bc50980832a7b4b58c40161",
    aad: "436f756e742d30",
    plaintext: "4265617574792069732074727574682c20747275746820626561757479",
    ciphertext:
      "58c61a45059d0c5704560e9d88b564a8b63f1364b8d1fcb3c4c6ddc1d291742465e902cd216f8908da49f8f96f",
  },
];

const seed = (label: string) =>
  createHash("sha256").update(`omnichat-push test ${label}`).digest();
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** The relay key of the tests and these vectors; never a real relay's. */
export function testRelayKey() {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(seed("relay key"));
  return {
    id: "test",
    privateKey: ecdh.getPrivateKey(),
    publicKey: ecdh.getPublicKey(),
  };
}

export const TEST_APP_SECRET = "test-only-secret-012345678901234567890";
export const TEST_CONTENT_KEY: ContentKey = {
  id: "test-key",
  secret: seed("content key"),
};

const ids = {
  user: "6f2c1c8e-1b9a-4d4e-8c39-5a0e8f1d2b33",
  channel: "0b6d8c1a-3f2e-4a5b-9c7d-1e2f3a4b5c6d",
  dm: "9e8d7c6b-5a49-4382-a1b0-c9d8e7f6a5b4",
  message: "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f",
  root: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
};
const server = "https://chat.example.org";
const sentAt = "1765800000000";
const base = (conversationId: string, kind: string) => ({
  v: "1",
  server,
  userId: ids.user,
  conversationId,
  messageId: ids.message,
  kind,
  sentAt,
});

const payloads: {
  name: string;
  class: PushClass;
  fields: PayloadFields;
}[] = [
  {
    name: "channel message",
    class: "alert",
    fields: {
      ...base(ids.channel, "message"),
      title: "#general",
      body: "Alice: Are we shipping today? ✨",
    },
  },
  {
    name: "mention in a thread-only reply",
    class: "alert",
    fields: {
      ...base(ids.channel, "mention"),
      threadRootId: ids.root,
      title: "Thread in #general",
      body: "Alice: @Bob can you check the release notes?",
    },
  },
  {
    name: "direct message",
    class: "alert",
    fields: {
      ...base(ids.dm, "message"),
      title: "Alice",
      body: "Lunch at 12?\nI booked the usual place.",
    },
  },
  {
    name: "ring in a group direct message",
    class: "call",
    fields: {
      ...base(ids.dm, "ring"),
      title: "Alice, Carol",
      body: "Alice started a huddle",
      caller: "Huddle with Alice, Carol",
    },
  },
  {
    name: "ring stop",
    class: "cancel",
    fields: base(ids.dm, "ring-stop"),
  },
];

export function buildVectors() {
  const relay = testRelayKey();
  const signing = serverSigningKey(TEST_APP_SECRET);
  const registration = (claims: Registration, label: string) => ({
    name: claims.platform,
    claims,
    plaintext: JSON.stringify(claims),
    ephemeralKey: b64(seed(label)),
    sealed: sealRegistration(relay, claims, seed(label)),
  });
  const registrations = [
    registration(
      {
        v: 1,
        app: "io.github.ricsam.omnichat",
        platform: "ios",
        environment: "production",
        token: "a1".repeat(32),
        voipToken: "b2".repeat(32),
        server: signing.publicKey,
        iat: 1765800000,
      },
      "ios ephemeral key",
    ),
    registration(
      {
        v: 1,
        app: "io.github.ricsam.omnichat",
        platform: "android",
        token: "fake-fcm-registration:APA91b_test-token",
        server: signing.publicKey,
        iat: 1765800000,
      },
      "android ephemeral key",
    ),
  ];
  const encrypted = payloads.map((payload, i) => {
    const nonce = seed(`nonce ${i}`).subarray(0, 12);
    const push = {
      class: payload.class,
      key: TEST_CONTENT_KEY.id,
      payload: encryptPayload(TEST_CONTENT_KEY, payload.fields, nonce),
    };
    return {
      ...payload,
      nonce: b64(nonce),
      encrypted: push.payload,
      // What the phone receives from APNs and FCM.
      apns: encryptedApnsRequest("io.github.ricsam.omnichat", push),
      fcm: { data: encryptedFcmData(push) },
    };
  });
  const body = JSON.stringify({
    registration: registrations[0].sealed,
    class: "alert",
    key: TEST_CONTENT_KEY.id,
    payload: encrypted[0].encrypted,
  });
  return {
    about:
      "Shared vectors for docs/push-protocol.md. Generated by `bun tests/backend/push-vectors.ts --write`; tests/backend/push-crypto.test.ts checks that this file matches the server's implementation. Binary values are base64url without padding, except the RFC 9180 vectors, which are hex. Test keys only.",
    hpke,
    relayKey: {
      id: relay.id,
      privateKey: b64(relay.privateKey),
      publicKey: b64(relay.publicKey),
      compiled: relayPublicKeyString(relay),
    },
    server: { appSecret: TEST_APP_SECRET, publicKey: signing.publicKey },
    registrations,
    contentKey: {
      id: TEST_CONTENT_KEY.id,
      secret: b64(TEST_CONTENT_KEY.secret),
    },
    payloads: encrypted,
    request: {
      timestamp: 1765800000,
      body,
      signature: signRequest(signing, 1765800000, body),
    },
  };
}

if (import.meta.main && process.argv.includes("--write")) {
  await Bun.write(VECTORS_PATH, `${JSON.stringify(buildVectors(), null, 2)}\n`);
  console.info(`Wrote ${VECTORS_PATH}`);
}
