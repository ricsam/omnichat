#!/usr/bin/env bash
set -euo pipefail
# Offline checks only: no cluster, registry, or plugins required.
HELM_BIN="${HELM_BIN:-helm}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
chart="$root/charts/omnichat"

fail() { printf '%s\n' "$*" >&2; exit 1; }
"$HELM_BIN" lint --strict "$chart"
metadata=$("$HELM_BIN" show chart "$chart")
[[ $metadata == *'artifacthub.io/license: AGPL-3.0-only'* ]] || fail 'Missing chart license metadata'
version=$(awk '$1 == "version:" {print $2}' <<<"$metadata")
app_version=$(awk '$1 == "appVersion:" {print $2}' <<<"$metadata")
stage=$(mktemp -d "${TMPDIR:-/tmp}/omnichat-helm-$$.XXXXXXXX")
package="$stage/omnichat-$version.tgz"
trap 'rm -f -- "$package"; rmdir -- "$stage"' EXIT
"$HELM_BIN" package "$chart" --destination "$stage"
"$HELM_BIN" lint --strict "$package"
[[ ! -L "$chart/LICENSE" ]] || fail 'The chart needs its own copy of LICENSE'
cmp "$root/LICENSE" "$chart/LICENSE"
for file in LICENSE README.md templates/NOTES.txt values.schema.json; do
  tar -xOzf "$package" "omnichat/$file" | cmp - "$chart/$file"
done

# Exercise the actual archive, not just the working directory.
render() { manifests=$("$HELM_BIN" template check "$package" "$@"); }
expect() {
  local text
  for text in "$@"; do
    [[ $manifests == *"$text"* ]] || fail "Missing from rendered chart: $text"
  done
}
exclude() {
  local text
  for text in "$@"; do
    [[ $manifests != *"$text"* ]] || fail "Unexpected in rendered chart: $text"
  done
}
reject() {
  local field=$1 error
  shift
  if error=$("$HELM_BIN" template check "$package" "$@" 2>&1); then
    fail "Expected chart to reject: $*"
  fi
  [[ $error == *"$field"* ]] || fail "Expected error about $field; got: $error"
}

source_render=$("$HELM_BIN" template check "$chart")
render
[[ $manifests == "$source_render" ]] || fail 'Packaged and source manifests differ'
expect "image: \"ghcr.io/ricsam/omnichat-server:$app_version\"" \
  'replicas: 1' 'type: Recreate' 'kind: PersistentVolumeClaim' \
  'helm.sh/resource-policy: keep' '- ReadWriteOnce' 'mountPath: /data' \
  'runAsNonRoot: true' 'readOnlyRootFilesystem: true' 'automountServiceAccountToken: false' \
  'path: /api/health' 'MAX_UPLOAD_BYTES: "26214400"' 'secretKeyRef:' 'key: "APP_SECRET"' \
  'kind: Ingress' 'secretName: "omnichat-tls"'
expect 'PUSH_RELAY_ENABLED: "true"' 'PUSH_RELAY_URL: "https://push.omnichat.fyi"'
exclude 'kind: Secret' 'storageClassName:' 'BOOTSTRAP_ADMIN_' 'LIVEKIT_' 'GIPHY_API_KEY' 'PUSH_APNS_' 'PUSH_FCM_'

# The relay is on by default; turning it off keeps every notification inside.
render --set push.relay.enabled=false
expect 'PUSH_RELAY_ENABLED: "false"'
exclude 'PUSH_RELAY_URL'
render --set push.relay.url=https://push.example.net
expect 'PUSH_RELAY_URL: "https://push.example.net"'

# Opt in independently. Reference only named keys, not every key in the Secret.
render --set secrets.apns.existingSecret=omnichat-apns
expect 'name: "omnichat-apns"' 'key: "PUSH_APNS_TEAM_ID"' 'key: "PUSH_APNS_KEY_ID"' \
  'key: "PUSH_APNS_BUNDLE_ID"' 'key: "PUSH_APNS_ENVIRONMENT"' 'key: "PUSH_APNS_PRIVATE_KEY"'
exclude 'kind: Secret' 'PUSH_FCM_' 'secretRef:'
render --set secrets.fcm.existingSecret=omnichat-fcm
expect 'name: "omnichat-fcm"' 'key: "PUSH_FCM_PACKAGE_NAME"' 'key: "PUSH_FCM_SERVICE_ACCOUNT_JSON"'
exclude 'kind: Secret' 'PUSH_APNS_' 'secretRef:'
render --set secrets.apns.existingSecret=omnichat-apns --set secrets.fcm.existingSecret=omnichat-fcm
expect 'name: PUSH_APNS_PRIVATE_KEY' 'name: PUSH_FCM_SERVICE_ACCOUNT_JSON'
exclude 'kind: Secret' 'secretRef:'

render --set secrets.giphy.existingSecret=omnichat-giphy
expect 'name: GIPHY_API_KEY' 'name: "omnichat-giphy"' 'key: "GIPHY_API_KEY"'
exclude 'kind: Secret'

# The README's first-install and optional LiveKit snippets form a single values file.
example=$("$HELM_BIN" show readme "$package" | awk '/^```yaml$/ {yaml=1; next} /^```/ {yaml=0} yaml')
render -f - <<<"$example"
expect 'image: "ghcr.io/ricsam/omnichat-server:' 'name: "omnichat-bootstrap"' \
  'key: "BOOTSTRAP_ADMIN_EMAIL"' 'key: "BOOTSTRAP_ADMIN_PASSWORD"' \
  'LIVEKIT_URL: "wss://calls.example.com"' 'name: "omnichat-livekit"' 'key: "LIVEKIT_API_SECRET"'
exclude 'kind: Secret' 'BOOTSTRAP_ADMIN_NAME'

# Upgrade with a restored volume and externally managed HTTPS routing.
digest="sha256:$(printf '%064d' 1)"
render --is-upgrade --set ingress.enabled=false --set app.url=https://chat.example.net:8443 \
  --set persistence.existingClaim=restored-data --set secretRevision=2 \
  --set image.repository=registry.example.net:5000/chat --set image.digest="$digest" \
  --set 'imagePullSecrets[0].name=registry-pull' --set-string secrets.app.key=on
expect "image: \"registry.example.net:5000/chat@$digest\"" 'name: registry-pull' \
  'claimName: "restored-data"' 'omnichat/secret-revision: "2"' 'key: "on"'
exclude 'kind: PersistentVolumeClaim' 'kind: Ingress' 'kind: Secret' 'BOOTSTRAP_ADMIN_'

render --set ingress.tlsAtEdge=true --set ingress.tlsSecretName= --set persistence.storageClass=
expect 'kind: Ingress' 'storageClassName: ""'
exclude '  tls:' 'secretName:'
render --set persistence.storageClass=block --set 'persistence.accessModes[0]=ReadWriteOncePod' \
  --set secrets.bootstrap.existingSecret=bootstrap --set secrets.bootstrap.nameKey=display-name
expect 'storageClassName: "block"' '- ReadWriteOncePod' 'name: BOOTSTRAP_ADMIN_NAME' 'key: "display-name"'

reject replicaCount --set replicaCount=2
reject persistence.accessModes --set 'persistence.accessModes[0]=ReadWriteMany'
reject persistence.size --set persistence.size=ten
reject service.port --set service.port=65536
reject image.repository --set image.repository=
reject image.tag --set image.tag=
reject image.digest --set image.digest=sha256:abc
reject app.url --set app.url=http://chat.example.com
reject app.url --set ingress.enabled=false --set app.url=https://chat.example.com/path
reject app.url --set ingress.enabled=false --set app.url=https://chat.example.com:443
reject app.maxUploadBytes --set app.maxUploadBytes=1073741825
reject ingress.host --set ingress.host=other.example.com
reject ingress.tlsSecretName --set ingress.tlsSecretName=
reject secrets.app.existingSecret --set secrets.app.existingSecret=
reject secrets.app.key --set secrets.app.key=bad/key
reject secrets.apns.existingSecret --set secrets.apns.existingSecret=bad/name
reject secrets.fcm.existingSecret --set secrets.fcm.existingSecret=bad/name
reject secrets.apns --set secrets.apns.privateKey=inline
reject secrets.fcm --set secrets.fcm.serviceAccount=inline
reject secrets.bootstrap.passwordKey --set secrets.bootstrap.existingSecret=bootstrap --set secrets.bootstrap.passwordKey=
reject push.relay.url --set push.relay.url=http://push.example.net
reject push.relay.url --set push.relay.url=https://push.example.net/v1
reject push.relay.enabled --set-string push.relay.enabled=yes
reject push.relay --set push.relay.token=inline
reject livekit.url --set livekit.enabled=true --set livekit.url=ws://calls.example.com
reject livekit.url --set livekit.enabled=true --set livekit.url=wss://user@calls.example.com
reject livekit.existingSecret --set livekit.enabled=true --set livekit.url=wss://calls.example.com
reject livekit.apiSecretKey --set livekit.enabled=true --set livekit.url=wss://calls.example.com \
  --set livekit.existingSecret=livekit --set livekit.apiSecretKey=
printf 'Helm source, package, documented values, render variants and rejection checks passed.\n'
