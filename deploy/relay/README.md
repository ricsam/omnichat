# Running a push relay

The push relay delivers end-to-end encrypted notifications from any Omnichat server to one app build: the one whose APNs key and Firebase account it holds. The official apps use the publisher's relay at `https://push.omnichat.fyi`, and Omnichat servers use it by default. Run your own only for your own build of the apps. The protocol is in [docs/push-protocol.md](../../docs/push-protocol.md).

The relay is the server image with another command: `bun backend/relay/main.ts`. It stores nothing: rate limits, replay protection and a cache of opened registrations live in memory. It listens on `PORT` (default 3000) and answers `POST /v1/push`, `GET /v1/keys` and `GET /healthz`.

## Keys and settings

1. **Make a relay key** (P-256) and keep it secret. Losing it means every phone must re-register with an app build that carries a new public key.

   ```sh
   umask 077
   openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out relay-key.pem
   ```

   Apps compile in its public key as `<key ID>:<base64url point>`. The relay prints its keys at `GET /v1/keys`. Offline:

   ```sh
   KEYFILE=relay-key.pem bun -e '
   import { relayKeyFromPem, relayPublicKeyString } from "./backend/push-crypto";
   console.log(relayPublicKeyString(relayKeyFromPem("1", await Bun.file(process.env.KEYFILE).text())))'
   ```

2. **Settings**, all from the environment:

   | Variable | |
   | --- | --- |
   | `RELAY_HPKE_KEY_ID`, `RELAY_HPKE_PRIVATE_KEY` | Key ID (`[A-Za-z0-9_-]{1,16}`) and PEM contents (literal `\n` accepted). Required. |
   | `RELAY_HPKE_PREVIOUS_KEY_ID`, `RELAY_HPKE_PREVIOUS_PRIVATE_KEY` | The previous key, during a rotation. |
   | `PUSH_APNS_TEAM_ID`, `PUSH_APNS_KEY_ID`, `PUSH_APNS_BUNDLE_ID`, `PUSH_APNS_ENVIRONMENT`, `PUSH_APNS_PRIVATE_KEY` | The iOS app's APNs token key, as for [direct push](../../docs/push.md#ios--apns). |
   | `PUSH_FCM_PACKAGE_NAME`, `PUSH_FCM_SERVICE_ACCOUNT_JSON` | The Android app's Firebase service account, as for [direct push](../../docs/push.md#android--fcm-http-v1). |
   | `RELAY_REGISTRATION_MAX_AGE_DAYS` | Default 60. |
   | `RELAY_DEVICE_ALERTS_PER_MINUTE`, `RELAY_DEVICE_CALLS_PER_MINUTE`, `RELAY_DEVICE_CANCELS_PER_MINUTE`, `RELAY_SERVER_PUSHES_PER_MINUTE` | Defaults 60, 10, 30 and 6000. |

   At least one of APNs and FCM is required. The relay serves exactly those apps and answers `410` for registrations of any other app or APNs environment.

3. **Build the apps** with your relay's URL and public key ([iOS](../../mobile/ios/README.md), [Android](../../mobile/android/README.md)). Point your servers at it with `PUSH_RELAY_URL` or the chart's `push.relay.url`.

## Kubernetes

[relay.yaml](relay.yaml) is the official instance: two replicas of the server image, an Ingress for `push.omnichat.fyi` behind Traefik, and a NetworkPolicy that only lets Traefik in. Change the host and image for your own. Create the Secret first, from files, so that no value lands in shell history:

```sh
kubectl create namespace omnichat-push
kubectl -n omnichat-push create secret generic omnichat-push-relay \
  --from-literal=RELAY_HPKE_KEY_ID=1 \
  --from-file=RELAY_HPKE_PRIVATE_KEY=relay-key.pem \
  --from-literal=PUSH_APNS_TEAM_ID=<team> --from-literal=PUSH_APNS_KEY_ID=<key ID> \
  --from-literal=PUSH_APNS_BUNDLE_ID=<bundle ID> --from-literal=PUSH_APNS_ENVIRONMENT=production \
  --from-file=PUSH_APNS_PRIVATE_KEY=AuthKey.p8 \
  --from-literal=PUSH_FCM_PACKAGE_NAME=<package> \
  --from-file=PUSH_FCM_SERVICE_ACCOUNT_JSON=service-account.json
kubectl apply -f deploy/relay/relay.yaml
```

After changing the Secret, bump `omnichat/secret-revision` in the Deployment and apply again. Check the relay:
- `curl https://<host>/healthz` answers `ok`.
- `GET /v1/keys` lists your key and apps.
- The pods' logs show `relay: started` with the same.

Every ten minutes the relay logs only outcome counts, never tokens or payloads.

## Rotating the relay key

1. Add the new key as `RELAY_HPKE_KEY_ID`/`RELAY_HPKE_PRIVATE_KEY` and move the current one to `RELAY_HPKE_PREVIOUS_*`.
2. Ship app builds with the new public key. They seal new registrations for it; old ones keep working until they expire (60 days).
3. Drop the previous key once every supported app version has the new one.
