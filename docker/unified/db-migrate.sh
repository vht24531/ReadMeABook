#!/bin/bash
# Applies the database schema and the run-once data migrations of the installed version.
# Used by entrypoint.sh on every start and by the in-place updater (rmab-maint) after it installs
# a new version. Needs DATABASE_URL (from the environment or /etc/environment) and PostgreSQL up.
set -e

# Proxmox LXC from the OCI image: `pct set --env` replaces the image environment, and LXC's default
# PATH has no /usr/local/bin (node, ffmpeg, whisper-cli). Set the image PATH explicitly.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"

if [ -z "$DATABASE_URL" ] && [ -f /etc/environment ]; then
    set -a
    # shellcheck disable=SC1091
    source /etc/environment
    set +a
fi

PRISMA_CLI=/app/node_modules/.bin/prisma
STRICT=${DB_MIGRATE_STRICT:-false}

echo "🔄 Running Prisma migrations..."
cd /app
# A failed db push does NOT stop the container (long-standing behavior, see unified.md); only a
# missing CLI does (entrypoint preflight). The updater runs this strict: a failure rolls back.
if ! su - node -c "cd /app && DATABASE_URL='$DATABASE_URL' $PRISMA_CLI db push --skip-generate --accept-data-loss"; then
    if [ "$STRICT" = "true" ]; then
        echo "❌ Schema update failed" >&2
        exit 1
    fi
    echo "⚠️  Migrations may have failed, continuing..."
fi

# Run data migrations (run-once SQL scripts tracked in _data_migrations table)
echo "🔄 Running data migrations..."

for sql_file in /app/prisma/data-migrations/*.sql; do
    if [ -f "$sql_file" ]; then
        migration_name=$(basename "$sql_file")

        already_run=$(psql "$DATABASE_URL" -tA -c "SELECT 1 FROM _data_migrations WHERE name = '$migration_name' LIMIT 1;")
        if [ "$already_run" = "1" ]; then
            echo "   Skipping $migration_name (already executed)"
            continue
        fi

        echo "   Running $migration_name..."
        if su - node -c "cd /app && DATABASE_URL='$DATABASE_URL' $PRISMA_CLI db execute --schema prisma/schema.prisma --file '$sql_file'"; then
            psql "$DATABASE_URL" -c "INSERT INTO _data_migrations (name) VALUES ('$migration_name');"
            echo "   ✅ $migration_name completed"
        else
            echo "⚠️  Data migration $migration_name failed, will retry on next start"
            if [ "$STRICT" = "true" ]; then
                exit 1
            fi
        fi
    fi
done
