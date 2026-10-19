#!/usr/bin/env bash
# Respaldo diario de ClaUsina: base 'claude' + material irreemplazable del media store.
# Off-site a un repo privado de GitHub (fmayoran/clausina-backups) — el respaldo tiene que vivir
# FUERA de este disco: si muere el VPS, el dump local se va con él.
#
# Respalda DOS bases, que viven en instancias distintas:
#   - 'claude'    (ClaUsina)  en el contenedor crm_pgvector
#   - 'claulogic' (ClauLogic) en el contenedor claulogic_db
# ClauLogic es una app independiente, pero su respaldo vive acá porque el cron y el off-site ya
# estaban armados. Es la única dependencia operativa entre las dos, y está puesta a propósito:
# una base sin respaldo es peor que una dependencia declarada.
#
# Restaurar la base:
#   docker exec -i <crm_pgvector>  pg_restore -U postgres  -d claude    --clean --if-exists < db/claude_latest.dump
#   docker exec -i <claulogic_db>  pg_restore -U claulogic -d claulogic --clean --if-exists < db/claulogic_latest.dump
# Restaurar el material:
#   cp -r media/* /var/lib/docker/volumes/clausina_panel_clausina-media/_data/
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin"

LOCAL=/root/backups/postgres
OFFSITE=/root/backups/clausina-backups
MEDIA=/var/lib/docker/volumes/clausina_panel_clausina-media/_data
LOG="$LOCAL/backup.log"
mkdir -p "$LOCAL"
ts(){ date -Is; }

CID=$(docker ps -q -f name=crm_pgvector.1.)
[ -z "$CID" ] && { echo "$(ts) ERROR sin contenedor de base" >> "$LOG"; exit 1; }

# --- 0) Higiene: podar tablas de historial ANTES del dump (para no respaldar basura) ---
# Lección del sqlite de n8n (993 MB): toda tabla que sólo crece termina siendo un problema.
# job_runs es historial de diagnóstico; 30 días alcanza de sobra.
PODA=$(docker exec -i "$CID" psql -U postgres -d claude -t -A -q -c \
  "WITH d AS (DELETE FROM contenido.job_runs WHERE creado_en < now()-interval '30 days' RETURNING 1) SELECT count(*) FROM d;" 2>>"$LOG")
[ -n "${PODA:-}" ] && [ "${PODA:-0}" != "0" ] && echo "$(ts) poda job_runs: $PODA fila(s)" >> "$LOG"
PODA_WA=$(docker exec -i "$CID" psql -U postgres -d claude -t -A -q -c \
  "WITH d AS (DELETE FROM contenido.whatsapp_mensaje WHERE creado_en < now()-interval '90 days' RETURNING 1) SELECT count(*) FROM d;" 2>>"$LOG")
[ -n "${PODA_WA:-}" ] && [ "${PODA_WA:-0}" != "0" ] && echo "$(ts) poda whatsapp_mensaje: $PODA_WA fila(s)" >> "$LOG"
# Conversaciones de reserva por WhatsApp: se abandonan a los 30 min, así que a las 24 h no sirven.
PODA_CONV=$(docker exec -i "$CID" psql -U postgres -d claude -t -A -q -c \
  "WITH d AS (DELETE FROM contenido.wa_conversacion WHERE actualizado_en < now()-interval '1 day' RETURNING 1) SELECT count(*) FROM d;" 2>>"$LOG")
[ -n "${PODA_CONV:-}" ] && [ "${PODA_CONV:-0}" != "0" ] && echo "$(ts) poda wa_conversacion: $PODA_CONV fila(s)" >> "$LOG"

# --- 1) Dump de la base ---
TS=$(date +%Y%m%d_%H%M)
F="$LOCAL/claude_$TS.dump"
if docker exec -i "$CID" pg_dump -U postgres -d claude -Fc > "$F" 2>>"$LOG" && [ -s "$F" ]; then
  echo "$(ts) dump OK $(basename "$F") ($(wc -c <"$F") bytes)" >> "$LOG"
else
  echo "$(ts) ERROR dump falló" >> "$LOG"; rm -f "$F"; exit 1
fi

# Retención local: últimos 30 dumps
ls -1t "$LOCAL"/claude_*.dump 2>/dev/null | tail -n +31 | xargs -r rm -f

# --- 1b) Dump de ClauLogic (otra instancia, otro usuario) ---
# Que falle NO aborta el respaldo de ClaUsina: son apps independientes y una no puede dejar a la
# otra sin copia. Se registra fuerte y se sigue.
FL=""
CIDL=$(docker ps -q -f name=claulogic_db.1.)
if [ -z "$CIDL" ]; then
  echo "$(ts) AVISO claulogic: sin contenedor de base, no se respalda" >> "$LOG"
else
  FL="$LOCAL/claulogic_$TS.dump"
  if docker exec -i "$CIDL" pg_dump -U claulogic -d claulogic -Fc > "$FL" 2>>"$LOG" && [ -s "$FL" ]; then
    echo "$(ts) dump OK $(basename "$FL") ($(wc -c <"$FL") bytes)" >> "$LOG"
    ls -1t "$LOCAL"/claulogic_*.dump 2>/dev/null | tail -n +31 | xargs -r rm -f
  else
    echo "$(ts) ERROR claulogic: el dump falló" >> "$LOG"; rm -f "$FL"; FL=""
  fi
fi

# --- 2) Off-site (base + media) ---
if [ ! -d "$OFFSITE/.git" ]; then
  echo "$(ts) ERROR off-site no configurado (falta el clon en $OFFSITE) — EL RESPALDO NO SALE DEL VPS" >> "$LOG"
  exit 1
fi

mkdir -p "$OFFSITE/db" "$OFFSITE/media"
cp "$F" "$OFFSITE/db/claude_latest.dump"
[ -n "$FL" ] && cp "$FL" "$OFFSITE/db/claulogic_latest.dump"

# Media: solo lo IRREEMPLAZABLE (lo subió alguien y no se puede volver a generar).
# grafica/ y manual/ quedan fuera a propósito: el sistema los vuelve a producir.
for d in biblioteca material marca avisos ig referencias; do
  [ -d "$MEDIA/$d" ] && rsync -a --delete "$MEDIA/$d/" "$OFFSITE/media/$d/" 2>>"$LOG"
done

cd "$OFFSITE" || exit 1
git add -A
if git diff --cached --quiet; then
  echo "$(ts) off-site sin cambios" >> "$LOG"
  exit 0
fi

GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=no" \
  git -c user.name="ClaUsina Backup" -c user.email="backup@clausina.local" commit -q -m "respaldo $TS"
if GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=no" git push -q origin main 2>>"$LOG"; then
  # Verificar de VERDAD que llegó: que el remoto tenga el commit que acabamos de hacer.
  # (un push que "no falla" no garantiza que el respaldo esté afuera).
  LOCAL_SHA=$(git rev-parse HEAD)
  REMOTE_SHA=$(GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=no" git ls-remote origin refs/heads/main 2>/dev/null | cut -f1)
  if [ "$LOCAL_SHA" = "$REMOTE_SHA" ]; then
    echo "$(ts) off-site OK (verificado en el remoto: ${LOCAL_SHA:0:8})" >> "$LOG"
  else
    echo "$(ts) ERROR off-site: el push dijo OK pero el remoto NO tiene el commit" >> "$LOG"; exit 1
  fi
else
  echo "$(ts) ERROR off-site push FALLÓ" >> "$LOG"; exit 1
fi
