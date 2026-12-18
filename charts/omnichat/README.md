# Omnichat Helm chart

Run [Omnichat](https://github.com/ricsam/omnichat) on Kubernetes with one application pod, a ClusterIP Service and optional Ingress. SQLite and uploaded files share one persistent volume at `/data`. The Deployment uses `Recreate`: upgrades interrupt service briefly. Do not add a second writer or an autoscaler.

**Version 0.7.0** uses the public Linux AMD64 image `ghcr.io/ricsam/omnichat-server:0.7.0`. No registry credentials are required. If you use another architecture, build from the matching source and override `image.repository` and `image.tag`. Image digest: `sha256:cd30307ac91e09d7547b1313a0e26e5a7af604057b592b9c3109844a04a850c1`.

Add the [Helm repository](https://ricsam.github.io/omnichat/) and fetch the versioned chart:

```sh
helm repo add omnichat https://ricsam.github.io/omnichat/
helm repo update omnichat
helm pull omnichat/omnichat --version 0.7.0
```

## Before installing

Use Helm 3 (tested with 3.17.3). Create the target namespace first, for example `chat`. The cluster needs a filesystem volume with reliable SQLite locking, writable by UID/GID `1000:1000`, and an HTTPS route to the app. The chart assumes a default storage class and a default Ingress controller unless you configure alternatives.

Provision the following **external Secrets** in that namespace using your secret manager. Helm stores values in release history: put only references in your values file, never credentials. The chart neither generates Secrets nor checks whether they exist.

| Secret               | Keys                                                | When needed                                                                                                                                                                                   |
| -------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `omnichat-app`       | `APP_SECRET`                                        | Always. Use at least 32 random characters (for example, generate once with `openssl rand -hex 32`). Back it up separately. Losing or changing it makes encrypted OIDC credentials unreadable. |
| `omnichat-bootstrap` | `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` | **Empty database only.** Use a valid email and a unique password of 12–1024 characters. To supply a display name, also set `secrets.bootstrap.nameKey` to its Secret key.                     |
| `omnichat-tls`       | `tls.crt`, `tls.key`                                | Default Ingress. Use a `kubernetes.io/tls` Secret for the public hostname, or have a certificate controller provision it.                                                                     |

## First install

Save this as `my-values.yaml` **outside the chart directory**. Replace the hostname and any Secret names that differ. `app.url` must be the exact lowercase HTTPS browser origin, without a path, trailing slash or explicit `:443`. With Ingress enabled it must equal `https://<ingress.host>`.

```yaml
app:
  url: https://chat.example.com
  workspaceName: Example Team
secrets:
  app:
    existingSecret: omnichat-app
  bootstrap:
    existingSecret: omnichat-bootstrap
persistence:
  size: 10Gi
  # storageClass: your-block-storage-class
ingress:
  host: chat.example.com
  tlsSecretName: omnichat-tls
  # className: your-ingress-class
```

`app.workspaceName` names the server on the sign-in screen and, on a new or upgraded database, its first workspace. Rename workspaces and create more in the app afterwards.

Run next to the downloaded package or set `chart=./charts/omnichat` from the source root. The first three Helm commands inspect local files only. Review the rendered resources before installing.

```sh
chart=./omnichat-0.7.0.tgz
helm show values "$chart"
helm lint "$chart" -f my-values.yaml
helm template team "$chart" -n chat -f my-values.yaml
helm install team "$chart" -n chat -f my-values.yaml --wait
```

Check `https://chat.example.com/api/health` on your host and sign in at `app.url` with the bootstrap account. There is no default password. Without bootstrap credentials an empty database cannot start; on an initialized database the credentials do not reset existing users.

**After first sign-in**, change `existingSecret: omnichat-bootstrap` to `existingSecret: ""` under `secrets.bootstrap` in your values file. Apply the upgrade below with the same chart and image. Retire the bootstrap Secret only after the new pod is ready and no longer references it. Keep the application Secret.

## Upgrades and recovery

**Upgrading from 0.6.0 or 0.5.0:** Version 0.7.0 adds multiple workspaces with Slack's roles (primary owner, owners, admins, members and guests) and channel management: rename, topic, public or private, posting limited to channel managers, default channels, archive, delete and channel members. On first start the server migrates SQLite to schema version 8 and puts everything that exists into one workspace named after `app.workspaceName`: every account joins it, server administrators as owners and the oldest enabled one as its primary owner, and new accounts, including OIDC sign-ups, keep joining it. Back up `/data` first; to roll back, restore the backup, and don't run an older version on the upgraded database. No new Secrets or values are required. `app.workspaceName` keeps naming the server on the sign-in screen, but renaming it later doesn't rename the workspace: do that in the app. In the web client, the menu behind the workspace name now holds **Workspace administration** (members, channels, settings) and, for server administrators, **Server administration** (accounts, workspaces, authentication). Apps from before this release keep working and list the conversations of all of a person's workspaces together; app builds from this release add a workspace switcher. Channel names are now lowercase and unique in their workspace; names from before stay until someone renames the channel.

**Upgrading from 0.5.0:** Version 0.6.0 lets people start a direct message with themselves, a private conversation for notes, links and files that nobody else can see, and shows in the sidebar when someone is typing in a direct message. The schema stays at version 7, so there is no migration, and no new Secrets or values are required. Back up `/data` first as usual. If you roll back to 0.5.0, existing self-DMs stay readable and show as "Just you". Apps from before this release show them as "Just you" on Android and "Direct message" on iOS.

**Upgrading from 0.4.0:** Version 0.5.0 delivers push to the official iOS and Android apps through the push relay at `push.omnichat.fyi`, which is on by default (`push.relay`). It also encrypts each notification for the phone, so that notifications can show the sender and text. No new Secrets are required, and the server needs outbound HTTPS to the relay. On first start the server migrates SQLite to schema version 7, which records how each registration is delivered. Back up `/data` first; to roll back, restore the backup. Direct APNs and FCM credentials keep working. Apps from before 0.5.0 keep getting the generic plaintext alerts until they update. See [push notifications](#push-notifications).

**Upgrading from 0.3.0:** Version 0.4.0 rings phones for new huddles in direct messages, and the iOS and Android apps of this release join huddles with audio and show threads and huddle state. On first start the server migrates SQLite to schema version 6, which records whether a push registration rings and keeps an iPhone's VoIP token encrypted like its other device token. Existing registrations don't ring until the app registers again. Back up `/data` first; to roll back, restore the backup. No new Secrets or values are required: rings use the existing APNs and FCM credentials, and iOS rings are VoIP pushes to `<bundle ID>.voip` signed with the same key. LiveKit's `wss://` address must be reachable from phones as well as browsers. See [huddle rings](https://github.com/ricsam/omnichat/blob/main/docs/push.md#huddle-rings).

**Upgrading from 0.2.x:** Version 0.3.0 keeps thread replies in their thread unless the sender also sends them to the conversation, ends a huddle once everyone has left, saves the huddle chat in the notice's thread and rings the other members of a direct message huddle. On first start the server migrates SQLite to schema version 5. Replies sent before the upgrade stay in the conversation history, and earlier huddle notices become ended huddles of unknown length. Back up `/data` first: do not roll back to 0.2.x on the migrated database, restore the backup instead. No new Secrets or values are required. With huddles enabled, the server asks LiveKit RoomService who is in a live huddle when people join or leave and every 15 seconds, with the `ListRooms` and `ListParticipants` access that huddle notices already need. If RoomService is unreachable, a huddle stays open until it is reachable again. The iOS and Android apps keep working, but they show huddle notices without their live or ended state and cannot show replies kept in a thread.

**Upgrading from 0.2.0:** Version 0.2.1 adds native browser-based OpenID Connect sign-in. Use an updated iOS or Android build. Keep the existing HTTPS `APP_URL` and provider callback unchanged. Route all `/api/auth/oidc/` traffic to the same backend, including the native exchange endpoint, preserving the `Origin` request header. No new Secret or provider redirect URI is required. The server creates a table for expiring one-time handoff codes on startup.

**Upgrading from 0.1.0:** The first startup migrates SQLite and builds the full-text search index from existing messages. Allow extra free space and startup time for large histories. Existing conversations start caught up. Keep the existing application Secret, database and uploads, and update any explicit image tag or digest. Do not roll back to the old writer with the new schema: restore a pre-upgrade backup first. GIPHY and both mobile push providers are optional and disabled by default; no new Secrets are required to upgrade.

1. Stop the writer and wait for the pod to exit before snapshotting or copying **all of `/data`**, including SQLite sidecar files and uploads. Preserve the matching `APP_SECRET` separately. Confirm you can restore both.
2. Select the new chart and image. `image.digest` (`sha256:` followed by 64 lowercase hex characters) overrides the tag. Keep the release name, namespace, volume binding and name overrides stable. Use a complete values file, not `--reuse-values`.
3. Preview the changes, upgrade and verify login, messages and downloads. The chart specifies one replica and will bring the writer back up.

```sh
helm template team "$chart" -n chat -f my-values.yaml --is-upgrade
helm upgrade team "$chart" -n chat -f my-values.yaml --reset-values --wait
```

A Helm rollback does not undo database migrations. Restore a compatible image, volume and application Secret together. The chart marks a generated claim `helm.sh/resource-policy: keep` so it survives uninstall. Retention is not a backup. Set `persistence.existingClaim` to reuse a retained or restored claim; no PVC will be created. The default claim uses `ReadWriteOnce`; `ReadWriteOncePod` is also supported on compatible CSI storage. `persistence.storageClass: null` uses the cluster default; `""` requests no storage class.

## Routing and optional integrations

- Configure DNS, HTTPS redirection and a trusted certificate. Preserve the browser's `Origin` header and stream `/api/events` without buffering or short timeouts. Allow request bodies larger than `app.maxUploadBytes` (25 MiB by default) for multipart overhead.
- `ingress.tlsAtEdge: true` omits the Ingress TLS section **only** for a trusted HTTPS terminator with a protected internal hop. With `ingress.enabled: false`, route your own HTTPS proxy to the ClusterIP Service (`team-omnichat:80` in this example). The public URL must still use HTTPS.
- Huddles are disabled by default. To enable them, deploy LiveKit separately with public WebSocket signaling, media routes and TURN as needed. Provision `omnichat-livekit` with `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` and add this block to your values. The `wss://` URL must be reachable by browsers. To post huddle notices and close huddles once everyone has left, Bun needs HTTP(S) access to LiveKit RoomService. Set `livekit.internalUrl` if the server cannot use the public host; the chart does not install a media server.

```yaml
livekit:
  enabled: true
  url: wss://calls.example.com
  existingSecret: omnichat-livekit
```

GIFs are disabled by default. To enable them, provision a separate Secret (for example `omnichat-giphy`) containing a [GIPHY Web API key](https://developers.giphy.com/docs/api/) under `GIPHY_API_KEY`. Set `secrets.giphy.existingSecret` to its name and optionally `secrets.giphy.key` to a custom key name. Signed-in users can read this browser key. Their browsers send searches and GIF lookups directly to GIPHY and load images from its media hosts. Leave `secrets.giphy.existingSecret` empty to disable these requests.

### Push notifications

The official Omnichat apps get push through the push relay at `push.omnichat.fyi`, which is on by default. The relay holds the apps' APNs key and Firebase account. The server needs outbound HTTPS to it, but no Secret or account.

- **What leaves your server:** each notification is encrypted for the phone that registered for it. The relay, Apple and Google see an opaque registration, whether it is an alert, a ring or a ring cancel, its size in 256-byte steps and its timing. They see no names, text or Omnichat IDs. The relay sees this server's signing key and IP address.
- **When:** nothing is sent until a user turns on push in the app.
- **Turning it off:** to keep every notification inside your network, turn the relay off. The official apps then get no push from this server.

```yaml
push:
  relay:
    enabled: false
```

If you build and distribute your own app, give the server that app's credentials instead (direct push), or run your own relay (`deploy/relay`) and set `push.relay.url`. For direct push, provision an external Secret with the **exact keys** below and set the corresponding reference in your values file. Leave a reference empty to disable it. Never put provider credentials in Helm values or mobile builds.

- `secrets.apns.existingSecret`: `PUSH_APNS_TEAM_ID`, `PUSH_APNS_KEY_ID`, `PUSH_APNS_BUNDLE_ID`, `PUSH_APNS_ENVIRONMENT` (`sandbox` or `production`) and `PUSH_APNS_PRIVATE_KEY` (Apple `.p8` PEM).
- `secrets.fcm.existingSecret`: `PUSH_FCM_PACKAGE_NAME` (Android application ID) and `PUSH_FCM_SERVICE_ACCOUNT_JSON` (Google service account JSON for the same Firebase project).

Users must opt in on their devices. See the [push guide](https://github.com/ricsam/omnichat/blob/main/docs/push.md) for egress, privacy and signing requirements. Keep `APP_SECRET` stable: it protects device registrations at rest and derives the key that signs requests to the relay. A new `APP_SECRET` means every phone must register again.

ConfigMap changes restart the pod. For externally updated Secret contents, increment `secretRevision` and upgrade. This is not a way to rotate `APP_SECRET` safely.

See the [deployment guide](https://github.com/ricsam/omnichat/blob/main/docs/deployment.md) for networking and storage details. The chart and application are licensed under [AGPL-3.0-only](LICENSE).
