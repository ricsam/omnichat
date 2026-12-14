{{- define "omnichat.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- define "omnichat.fullname" -}}
{{- default (printf "%s-%s" .Release.Name (include "omnichat.name" .)) .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- define "omnichat.selectorLabels" -}}
app.kubernetes.io/name: {{ include "omnichat.name" . | quote }}
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}
{{- define "omnichat.labels" -}}
{{ include "omnichat.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
{{- end -}}
{{- define "omnichat.validate" -}}
{{- if ne (toString .Values.replicaCount) "1" -}}
{{- fail "replicaCount must be exactly 1: SQLite and local uploads require a single writer" -}}
{{- end -}}
{{- $port := regexFind `:[0-9]+$` .Values.app.url | trimPrefix ":" | int -}}
{{- if or (not (regexMatch `^https://([a-z0-9][a-z0-9.-]*|\[[a-f0-9:]+\])(:[1-9][0-9]{0,4})?$` .Values.app.url)) (eq $port 443) (gt $port 65535) -}}
{{- fail "app.url must be an exact HTTPS origin (lowercase host, no :443, path or trailing slash)" -}}
{{- end -}}
{{- if and .Values.ingress.enabled (ne .Values.app.url (printf "https://%s" .Values.ingress.host)) -}}
{{- fail "app.url must equal https://<ingress.host>" -}}
{{- end -}}
{{- if .Values.livekit.enabled -}}
{{- if not (regexMatch `^wss://([^/@?#:\s]+|\[[0-9a-fA-F:]+\])(:[0-9]{1,5})?([/?][^\s#]*)?$` (default "" .Values.livekit.url)) -}}
{{- fail "livekit.url must be a browser-reachable wss:// URL without credentials" -}}
{{- end -}}
{{- $_ := required "livekit.existingSecret is required when LiveKit is enabled" .Values.livekit.existingSecret -}}
{{- end -}}
{{- end -}}
