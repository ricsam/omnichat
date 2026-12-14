# Deploying Omnichat

## Runtime and local containers

Requires Docker Compose v2; image builds use Bun 1.4.2, `bun.lock` and `bun run build` (Vite → `dist/`). Bun runs `backend/index.ts`, serving both SPA and API on port 3000. There is no separate frontend server. The image runs as UID/GID 1000, and only `/data` and `/tmp` need writes. `/data` contains SQLite and uploads; never discard it on upgrade.

```sh
cp .env.example .env
# Edit .env: generate APP_SECRET with `openssl rand -hex 32`, set bootstrap
# email/password. Never commit .env or reuse documentation/example secrets.
docker compose up --build -d
docker compose logs app
```

Open http://localhost:3000. Compose binds to loopback deliberately and overrides `NODE_ENV=development` to permit local HTTP and `ws://` LiveKit; the built image and Helm chart retain production defaults. Do not use this Compose configuration as a public production deployment. `APP_URL` must be the exact browser origin (no trailing slash); deployments accessed remotely require HTTPS. Bootstrap only happens on an empty database. Keep `APP_SECRET` stable: losing/changing it makes encrypted OIDC credentials unreadable. There is no public signup; create further users in administration. After initialization, remove bootstrap credentials from the environment and recreate the app container. Named volume `app-data` survives `docker compose down`; **do not use `down -v`** unless intentionally destroying all data.

Optional local huddles: set the four LiveKit variables as described in `.env.example`, then run `docker compose --profile huddles up --build -d`. This runs LiveKit `--dev` with the documented public development pair `devkey`/`secret` and loopback advertised IP. These are not production secrets. Only browsers on the Docker host are supported by this profile; Docker Desktop/VM networking may require a separately configured LiveKit endpoint. HTTPS remote apps cannot use this insecure local WebSocket endpoint. Do not expose this service to the Internet.

## Kubernetes Helm chart

No cluster changes are performed by building or rendering the chart. Requirements: Kubernetes with an ingress controller, a trusted TLS certificate, a filesystem PVC supporting SQLite locking and `fsGroup: 1000` ownership, and an image registry reachable by the nodes. Prefer block-backed RWO storage; avoid network filesystems with unreliable SQLite locking. The default image `ghcr.io/ricsam/omnichat-server:0.3.0` is public and built for Linux AMD64. See the [standalone chart guide](../charts/omnichat/README.md).

1. Use the published image or build your own from matching source (`docker build -t REGISTRY/omnichat:VERSION .`; `docker push ...`). Override `image.repository` and `image.tag` when using a mirror or another architecture. Pin `image.digest` in production.
2. Provision Secrets in the target namespace using your secret manager. The chart **does not create, generate, or embed secret values**:
   - `omnichat-app`: `APP_SECRET`, a random value at least 32 characters.
   - Optional bootstrap Secret: `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`; optional name key can be configured. Required for first local administrator on an empty DB; omit only when restoring an initialized database.
   - Optional LiveKit Secret: `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, matching your SFU's key pair.
   - TLS Secret for the ingress, provisioned externally or via your certificate controller.
3. Create a deployment values file, containing names/references, **not secret contents**:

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
  storageClass: your-block-storage-class
  size: 10Gi
# imagePullSecrets: [{name: registry-pull}]
ingress:
  className: your-ingress-class
  host: chat.example.com
  tlsSecretName: omnichat-tls
```

```sh
helm lint charts/omnichat -f deployment-values.yaml
helm template omnichat charts/omnichat -f deployment-values.yaml
# Operator action only, after checking rendered manifests and backups:
helm upgrade --install omnichat charts/omnichat -n YOUR_NAMESPACE \
  --create-namespace -f deployment-values.yaml --wait
```

The chart requires exactly one replica and uses `Recreate`; rolling upgrades overlap SQLite writers and are not supported. Upgrades entail a short outage. Do not add an HPA or separately run a second app against this PVC. Scaling to zero manually for backups is possible; chart values require one for normal operation.

A generated PVC has `helm.sh/resource-policy: keep`, so uninstall does not deliberately delete it. Retention is not a backup, and storage-class reclaim policies still matter. To reuse/restore a retained claim, set `persistence.existingClaim`; then the chart emits no PVC. `storageClass: null` uses the cluster default; `storageClass: ""` requests no storage class. Ensure existing storage is writable by 1000:1000; the app has no privileged ownership-fixing init container. Resizing requires storage-class support; do not change immutable PVC fields on an existing release.

The workload drops all capabilities, prohibits privilege escalation, uses RuntimeDefault seccomp, disables service account token mounting, and runs with a read-only root filesystem. Resource requests/limits are configurable. Startup/readiness/liveness probe `/api/health`; these do not establish LiveKit connectivity. ConfigMap changes update the pod checksum. External Secret value changes are not visible to Helm rendering: increment `secretRevision` to roll the pod. Remove bootstrap Secret references after initialization; removing the actual Secret while still referenced prevents startup.

Ingress must pass the browser's Origin and support long-lived SSE at `/api/events` without buffering. Configure HTTPS redirect at your controller and extend its idle/read timeouts (e.g. 3600 seconds). Set proxy body limits above `app.maxUploadBytes` plus multipart overhead (default upload cap 25 MiB; use at least 26 MiB proxy cap). For ingress-nginx, typical annotations are `nginx.ingress.kubernetes.io/ssl-redirect: "true"`, `nginx.ingress.kubernetes.io/proxy-buffering: "off"`, `nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"`, and `nginx.ingress.kubernetes.io/proxy-body-size: "26m"`. Other controllers need their own equivalent settings; the chart does not install controller-specific resources. If ingress is disabled, provide your own HTTPS reverse proxy and keep `app.url` correct.

For an existing trusted HTTPS edge tunnel (such as Cloudflare Tunnel), `ingress.tlsAtEdge: true` omits Kubernetes ingress TLS configuration while retaining an HTTPS `app.url`. Use this only when browsers still reach trusted HTTPS and the internal HTTP leg is protected. The default is false and still requires `ingress.tlsSecretName`.

## Browser routing

Route **all paths** to the Omnichat service, not just `/` and `/api`. A fresh HTML request for `/channels/<id>`, `/dm/<id>`, nested `/messages/<id>` or `/threads/<id>`, or e.g. `/settings/keyboard` must serve the SPA shell. Bun already handles this fallback; keep `/api/*` and missing assets out of any custom HTML rewrite. Links contain IDs, not account credentials. Search queries appear in URLs: avoid logging query strings or retaining sensitive browser history on shared machines.

## Optional GIFs via GIPHY

Leave `GIPHY_API_KEY` unset to disable the picker and all GIPHY connections, including previously posted GIFs. To enable it, create a dedicated **Web API** key in the [GIPHY developer dashboard](https://developers.giphy.com/dashboard/) and set `GIPHY_API_KEY` in the server environment before restarting. For Helm, put that key in an existing Secret and set `secrets.giphy.existingSecret` to its name. Do not put the value in Git. Signed-in users can see this browser key. Review GIPHY’s [integration terms and quota](https://developers.giphy.com/docs/api/) before enabling it. GIF searches, previews and viewing posted GIFs contact GIPHY from each browser, including on private conversations. No proxy or media cache is used.

## Self-hosted LiveKit: separate official chart recommended

Omnichat issues short-lived room tokens; **it does not relay media**. Deploy the [official LiveKit server chart](https://github.com/livekit/livekit-helm/tree/master/livekit-server) separately, following [Kubernetes deployment](https://docs.livekit.io/transport/self-hosting/kubernetes/) and [production networking](https://docs.livekit.io/transport/self-hosting/deployment/). Inspect and pin a chart/server version appropriate to your cluster. This app chart intentionally contains no SFU resources or Redis: media scheduling, public IP allocation, and TURN cannot be safely inferred from an ordinary ingress host.

Production checklist:

- Use a distinct DNS name such as `calls.example.com`. Terminate trusted TLS and proxy WebSocket signaling to LiveKit TCP 7880, publishing `wss://calls.example.com`. Preserve WebSocket upgrades and long timeouts. `LIVEKIT_URL` is returned to browsers and the iOS and Android apps, so it must not be a cluster-only service address. The apps require `wss://` with a certificate the phone trusts.
- To post huddle notices and close huddles when everyone has left, Bun must be able to call LiveKit RoomService (`ListRooms` and `ListParticipants`) over HTTP(S). It does so when browsers join or leave and every 15 seconds while a huddle is live. Use `LIVEKIT_INTERNAL_URL` (Helm: `livekit.internalUrl`) for a private endpoint or allow access to the HTTP(S) equivalent of `LIVEKIT_URL`. A verification failure does not interrupt the call, but no chat notice, ring or notification sound will be sent, and a live huddle stays open until RoomService is reachable again.
- Configure each SFU's **actual publicly reachable advertised IP** (external-IP discovery or explicit node IP per official deployment instructions). Dedicated public-IP nodes and host networking are a common choice. Private pod addresses or a generic HTTP ingress address will not route ICE media. Allocate nodes/ports to avoid conflicts; the official chart's host networking requirements may limit one LiveKit pod per node.
- Open/directly route RTC TCP 7881 and the configured UDP media port range (commonly 50000–60000), or explicitly configure a UDP mux port (commonly 7882) and expose that exact port. Firewall/NAT/load-balancer mappings must preserve the advertised addresses and ports. Do not assume exposing 7880 is sufficient.
- Provide TURN for restrictive networks. Use a separate TURN DNS name/certificate and dedicated layer-4 TCP/TLS listener, ideally externally reachable on 443. Configure the server's advertised TURN port consistently with its listener/L4 mapping; without an L4 load balancer the listener must itself use 443. TURN/UDP (often 3478 or 443) needs its own UDP route when enabled. TURN/TLS is **not HTTP**; ordinary HTTP ingress cannot proxy it. Avoid conflict with signaling HTTPS on the same IP:443 by allocating another IP or explicitly configuring compatible L4 routing. Do not put media/TURN behind a normal CDN HTTP proxy.
- Use strong generated API credentials, injected according to the pinned official chart's supported Secret/config interface; avoid committing its key map. Configure Redis as recommended by LiveKit for production/distributed coordination and protect it from public access.
- Enable Omnichat integration only after the SFU is ready:

```yaml
livekit:
  enabled: true
  url: wss://calls.example.com
  # Reserved server-only control-plane address; currently unused by token issuance.
  internalUrl: http://livekit-server.livekit.svc.cluster.local:7880
  existingSecret: omnichat-livekit
```

Test a call with two authenticated members on **different external networks**, camera/microphone permissions, and screen share in a secure browser context. Confirm actual audio/video and reconnection, not merely a successful token response. Test a restrictive network or forced relay separately to validate TURN. This repository's local profile and Helm rendering tests cannot prove Internet media reachability.

## Backup, restore, and upgrades

Before upgrading, stop the app (scale its Deployment to zero and wait for the pod to terminate), snapshot/copy the **entire `/data` filesystem** including SQLite sidecars and uploads, and securely back up `APP_SECRET` separately. This avoids inconsistent live file copies. Restore into an empty writable claim, with the matching secret and application version; then start one replica. Check login, conversations, attachment downloads, and OIDC credentials after restoring. Do not run two restored copies sharing writable data. Helm rollback only rolls back manifests/images, not database migrations: use a tested data restore when downgrading schemas.

## Packaging verification evidence

Locally verified with Helm v3.17.3 (download checksum verified): `helm lint charts/omnichat` succeeds; default manifests render; external PVC + ingress disabled + LiveKit + bootstrap/name variants render; explicit empty/named storage classes and pinned image digest render. Parsed YAML assertions confirm Recreate/single replica, non-root/read-only configuration, no generated Secrets, and correct PVC/ingress omission with existing storage. Invalid replica count, HTTP public origin, missing LiveKit Secret, and empty TLS Secret name are rejected. `docker compose --profile huddles config -q` passes with a non-secret validation-only APP_SECRET. Registry manifests for both pinned base/service image tags resolve. Full `docker build` succeeds with frozen dependencies and Vite build. A production-mode container smoke passes on Bun 1.4.2 with UID 1000, read-only root, all capabilities dropped, and a fresh named `/data` volume: health, SPA response, bootstrap/admin login, authenticated `/api/me`, conversation creation, and conversation/session persistence across restart. The smoke used a generated random credential pair and an ephemeral loopback host port; its container and volume were removed afterward. Separately, `bun run test:media` passes using three real browser sessions with synthetic devices and a local LiveKit v1.9.9 SFU: audio/video RTP reception and decoded frames, mute/unmute, screen-share decoding, and leaving. No cluster deployment, ingress-controller integration, physical-device, cross-network NAT/TURN, or public LiveKit connectivity test was performed.
