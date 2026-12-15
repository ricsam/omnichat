# Encrypted push protocol (version 1)

This is the contract between an Omnichat server, the push relay and the native apps. It covers how a phone registers for push, what the server encrypts, what the relay accepts and what reaches the phone. Operators only need [native push](push.md).

```
   phone (official app)                Omnichat server                 push relay                 APNs / FCM
   ────────────────────                ───────────────                 ──────────                 ──────────
1. seal {tokens, server key, iat}
   for the relay's public key
   + random content key
        ── PUT /api/push/device ──►    stores both
2.                                     encrypts the notification
                                       for the content key
                                       ── signed POST /v1/push ──►     opens the registration,
                                                                       checks the signature
                                                                       ── generic envelope ──►    ──► phone
3. decrypts and shows "Alice: …"
```

The two ends are the server and the phone. The relay, Apple and Google never see message content, names or Omnichat identifiers. The relay never learns a phone's IP address, because phones don't contact it. Servers never learn a phone's provider token.

## Keys

| Key                | Made by                   | Held by                              | Use                              |
| ------------------ | ------------------------- | ------------------------------------ | -------------------------------- |
| Relay key          | Relay operator            | Relay (private), app builds (public) | Phones seal registrations for it |
| Server signing key | Derived from `APP_SECRET` | Server                               | Signs requests to the relay      |
| Content key        | Phone, at random          | Phone and its server                 | Encrypts notifications           |

- **Relay key:** a P-256 key pair. App builds carry the public key as `<key ID>:<base64url of the 65-byte uncompressed point>`. A key ID matches `[A-Za-z0-9_-]{1,16}`. The relay may hold an old and a new key during a rotation. The official relay's key is under [official values](#official-values).
- **Server signing key:** Ed25519. Its 32-byte seed is HKDF-SHA256 with input keying material the UTF-8 bytes of `APP_SECRET`, an empty salt, the info `omnichat push relay signing key v1`, and length 32. Restoring a backup under the same `APP_SECRET` keeps every registration valid. The public key is the raw 32 bytes in base64url (43 characters), published as `push.relay.serverKey` in `GET /api/config`.
- **Content key:** 32 random bytes, with a random key ID (the apps use 8 base64url characters). A phone makes a new key for each new opt-in, session, account or server. It may keep its key while it refreshes the same registration. When it replaces a key, it keeps the previous one for 24 hours, so that notifications already on their way still decrypt. Sign-out and opt-out delete all of them.

Binary values are base64url without padding, unless stated otherwise.

## What a server advertises

`GET /api/config` has:

```json
"push": {
  "ios": false,
  "android": false,
  "rings": true,
  "encrypted": true,
  "relay": { "url": "https://push.omnichat.fyi", "serverKey": "<base64url>" },
  "apns": { "topic": "org.example.chat", "environment": "production" },
  "fcm": { "packageName": "org.example.chat" }
}
```

- `relay` is present when the server delivers through a relay. It is on by default (`PUSH_RELAY_ENABLED`, `PUSH_RELAY_URL`).
- `ios`/`android` are true when the server has its own APNs key or Firebase account. Then `apns`/`fcm` name the only app it can reach.
- `encrypted` means the server accepts content keys. Servers before 0.5.0 leave out `encrypted`, `relay`, `apns` and `fcm`.

An app picks the first of these that applies:

1. **Direct, encrypted:** `apns.topic` equals the app's bundle ID and `apns.environment` its APNs environment (iOS), or `fcm.packageName` equals its package (Android), and `encrypted` is true.
2. **Relay:** `relay.url` equals the relay URL compiled into the app, character for character, and the app has a relay key. The app uses only its compiled-in relay and key, never ones a server names.
3. **Legacy:** a server without `encrypted` that reports `ios` or `android`. Register the raw tokens as before 0.5.0 (plaintext generic payloads).
4. Otherwise the server can't reach this app: don't offer push.

## Registering

### Sealed registration (relay mode)

The phone builds these claims, as a JSON object:

```json
{
  "v": 1,
  "app": "io.github.ricsam.omnichat",
  "platform": "ios",
  "environment": "production",
  "token": "<APNs token, lowercase hex>",
  "voipToken": "<PushKit token, lowercase hex>",
  "server": "<push.relay.serverKey>",
  "iat": 1765800000
}
```

- `app` is the iOS bundle ID or the Android package. `iat` is the sealing time in Unix seconds.
- iOS adds `environment`: `production` for TestFlight and App Store builds, `sandbox` for development-signed ones. It adds `voipToken` only when it registers to ring (see `rings` below).
- Android: `{"v":1,"app":"…","platform":"android","token":"<FCM registration token>","server":"…","iat":…}`.

It seals the UTF-8 JSON with HPKE ([RFC 9180](https://www.rfc-editor.org/rfc/rfc9180)), single shot:

- mode_base, KEM DHKEM(P-256, HKDF-SHA256) `0x0010`, KDF HKDF-SHA256 `0x0001`, AEAD AES-256-GCM `0x0002`
- the recipient key is the relay public key
- `info` is the ASCII `omnichat-push registration v1`, and `aad` is empty

The result is `<relay key ID>.<base64url(enc ‖ ciphertext)>`, where `enc` is the 65-byte uncompressed ephemeral public key.

- **iOS:** CryptoKit `HPKE.Sender(recipientKey:ciphersuite: .P256_SHA256_AES_GCM_256, info:)`. `encapsulatedKey` is `enc` (x9.63); `seal(_:)` with no `authenticating` data gives the ciphertext.
- **Android:** an implementation of the same suite, tested against the RFC 9180 vectors in [push-vectors.json](../tests/fixtures/push-vectors.json).

### Registration request

`PUT /api/push/device`, authenticated and with `Origin` like every API call:

```json
{
  "platform": "ios",
  "relay": "<sealed registration>",
  "tokenHash": "<hex SHA-256 of the UTF-8 token>",
  "rings": true,
  "key": { "id": "<key ID>", "secret": "<base64url, 32 bytes>" }
}
```

- `tokenHash` is the lowercase hex SHA-256 of the provider token exactly as sealed. It lets the server keep one registration per phone, without seeing the token.
- `rings` says whether the phone rings for direct message huddles. iOS sets it only when it sealed a `voipToken`; Android when its FCM build shows incoming huddles.
- In direct mode the body stays as before 0.5.0 (`token`, `voipToken` or `rings`), with `key` added.
- `200 {"ok":true}` on success. `400` for an invalid body. `503` when the relay is turned off on the server, or (direct mode) the platform isn't configured.

`DELETE /api/push/device` with `{"platform":"ios","tokenHash":"…"}`, or the registration body, removes the session's matching registration.

The app registers again with a fresh `iat`:

- at launch, and when it returns to the foreground if its last registration is more than 24 hours old
- whenever a provider token changes
- when the server's `serverKey` changes

The relay refuses registrations older than 60 days, and the server then forgets them.

## Notifications

### Payload

The server renders each notification for its recipient and encrypts a JSON object whose values are all strings:

| Field                         | Value                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `v`                           | `"1"`                                                                                                         |
| `server`                      | the server's exact origin (`APP_URL`)                                                                         |
| `userId`                      | the recipient                                                                                                 |
| `conversationId`, `messageId` | the message; for huddles and rings the huddle notice                                                          |
| `kind`                        | `message`, `mention`, `huddle`, `ring` or `ring-stop`                                                         |
| `threadRootId`                | only for a thread-only reply: open its thread                                                                 |
| `title`                       | e.g. `#general`, `Alice`, `Alice, Carol`, `Thread in #general`. Absent for `ring-stop`                        |
| `body`                        | e.g. `Alice: Are we shipping today?`. In one-to-one direct messages, without the name. Absent for `ring-stop` |
| `caller`                      | only for `ring`: the call screen's name (`Alice`, or `Huddle with Alice, Carol`)                              |
| `sentAt`                      | milliseconds since the epoch, by the server's clock                                                           |
| `pad`                         | spaces, to ignore                                                                                             |

Ignore unknown fields. Mentions read `@Name`, and attachments `📎 report.pdf`. `body` is at most 1000 characters, and shorter when needed to fit.

The server pads the JSON to a multiple of 256 bytes, at most 2816. It encrypts it with AES-256-GCM under the content key: a random 12-byte nonce, and the UTF-8 key ID as additional authenticated data. The payload is `base64url(nonce ‖ ciphertext ‖ 16-byte tag)`.

On the phone:

1. Decrypt with the key whose ID is `k`.
2. Act only if `server` and `userId` are the signed-in origin and user, as before.
3. Fetch anything else through the authenticated API, and never follow a URL from a notification.
4. If decryption fails, keep the generic text: the extension can't drop an alert.

### Envelopes

APNs. `apns-expiration` is `0` for all three:

| Class    | Kinds                    | Headers                                                                     | Payload                                                                                                                                 |
| -------- | ------------------------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `alert`  | message, mention, huddle | `apns-topic: <bundle ID>`, `apns-push-type: alert`                          | `{"aps":{"alert":{"title":"Omnichat","body":"New notification"},"sound":"default","mutable-content":1},"k":"<key ID>","e":"<payload>"}` |
| `call`   | ring                     | `apns-topic: <bundle ID>.voip`, `apns-push-type: voip`, `apns-priority: 10` | `{"aps":{},"k":"…","e":"…"}` (PushKit)                                                                                                  |
| `cancel` | ring-stop                | `apns-topic: <bundle ID>`, `apns-push-type: background`, `apns-priority: 5` | `{"aps":{"content-available":1},"k":"…","e":"…"}`                                                                                       |

The Notification Service Extension replaces the alert's title and body with the decrypted ones. FCM gets a data-only message `{"c":"alert|call|cancel","k":"…","e":"…"}` with `android.priority: HIGH`, `ttl: 0s` and `restrictedPackageName`.

[push-vectors.json](../tests/fixtures/push-vectors.json) has a content key, encrypted payloads and their exact envelopes. Apps must decrypt them.

Registrations without a content key (apps before 0.5.0, direct mode only) keep the plaintext envelopes of [push.md](push.md#privacy-and-lifecycle).

## The relay

### `POST /v1/push`

```
Content-Type: application/json
Omnichat-Push-Timestamp: 1765800000
Omnichat-Push-Signature: <base64url Ed25519 signature>

{"registration":"<sealed registration>","class":"alert","key":"<key ID>","payload":"<payload>"}
```

The server signs the ASCII bytes `omnichat-push v1\n<timestamp>\n`, followed by the exact body bytes.

The relay checks, in this order:

1. The body is at most 8 KiB.
2. The timestamp is within 300 seconds of the relay's clock.
3. The body is valid, with no other fields.
4. One of the relay's keys opens the registration, and its claims are valid (else `410`).
5. The registration is at most 60 days old, and its `iat` is at most a day ahead of the relay's clock (phones' clocks can run fast).
6. The signature verifies with the claims' `server` key.
7. The request isn't a replay.
8. Rate limits allow it.
9. The relay serves the claims' `app` (and APNs environment).

Then it builds the envelope itself, so no server chooses the text of an alert.

| Status            | Meaning                                                                                                                                                               | The server                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `200 {"ok":true}` | Accepted by APNs or FCM                                                                                                                                               |                                                   |
| `400`             | Invalid request                                                                                                                                                       | keeps it                                          |
| `401`             | Missing or wrong signature, or a clock off by more than 5 minutes                                                                                                     | keeps it                                          |
| `403`             | The registration expired                                                                                                                                              | deletes it; the app registers again when it opens |
| `409`             | Replayed request                                                                                                                                                      |                                                   |
| `410`             | The phone can't be reached: token unregistered, a registration the relay can't open (an old relay key, or corrupt), or an app or environment this relay doesn't serve | deletes it                                        |
| `413`             | Body too large                                                                                                                                                        |                                                   |
| `429`             | Rate limited: per phone 60 alerts, 10 calls and 30 cancels a minute; per server key 6000 a minute                                                                     | drops it                                          |
| `502`, `503`      | APNs or FCM failed, or the relay is busy                                                                                                                              | drops it                                          |

Delivery is best effort: there is no retry, as with direct push.

`GET /v1/keys` lists the relay's public keys and the apps it serves, and `GET /healthz` answers `ok`.

## Who sees what

|                                                               | Server             | Relay | Apple/Google |
| ------------------------------------------------------------- | ------------------ | ----- | ------------ |
| Message text, names, conversation                             | yes                | no    | no           |
| Omnichat IDs (user, conversation, message)                    | yes                | no    | no           |
| Provider token                                                | no (only its hash) | yes   | yes          |
| The server's signing key and IP address                       | yes                | yes   | no           |
| Class (alert, call, cancel), size (in 256-byte steps), timing | yes                | yes   | yes          |

The relay is open, without server registration. A registration works only for the server whose key the phone sealed into it. A copied database is useless without that server's `APP_SECRET`. A server can push only to people who signed in there and turned push on.

A party that knows a phone's raw provider token could seal its own registration for it. It could then send that phone generic, rate-limited alerts that don't decrypt. Servers never see raw tokens.

The relay holds no state beyond memory: rate limits, replay protection, and a cache of opened registrations.

## Official values

|                  |                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------- |
| Relay URL        | `https://push.omnichat.fyi`                                                                  |
| Relay public key | `1:BP_HqEVT_f5_XYSfrTIzOCjuYEr02MtQVZUDP_yFqlmP_pCvCvSjvLxGxX7Nv6-fnW5fG7YDn4Pf8ATlgeBuSJs`  |
| iOS bundle ID    | `io.github.ricsam.omnichat` (APNs `production`; VoIP topic `io.github.ricsam.omnichat.voip`) |
| Android package  | `io.github.ricsam.omnichat`                                                                  |

If you build your own app, use your own bundle ID or package, and either configure direct push on your servers or run your own relay (`deploy/relay/`) with your own relay key. The official relay can't reach other apps.
