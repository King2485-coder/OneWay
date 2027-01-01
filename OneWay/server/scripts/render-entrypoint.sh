#!/bin/sh
set -eu

mkdir -p /app/data /var/lib/oneway/uploads
chown -R oneway:oneway /app/data /var/lib/oneway/uploads

exec su-exec oneway sh -c '
  if echo "$DATABASE_URL" | grep -Eq "^file:"; then
    if [ -s /app/data/dev.db ]; then
      echo "[oneway] Existing SQLite database detected; applying additive domain migrations."
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20260730_shop_messaging_domain/migration.sql
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20260820_storefront_creation_idempotency/migration.sql
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20261110000000_enable_social_service/migration.sql || exit 1
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20261112000000_social_comments/migration.sql || exit 1
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20261113000000_instants/migration.sql || exit 1
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20261113010000_stories_live/migration.sql || exit 1
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20261113020000_communication_hub/migration.sql || exit 1
    else
      echo "[oneway] Initializing the Render persistent database."
      node /app/node_modules/prisma/build/index.js db push --skip-generate
    fi
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20261114000000_recorded_chirps/migration.sql || exit 1
      node /app/node_modules/prisma/build/index.js db execute --schema prisma/schema.prisma --file prisma/migrations/20270101010000_account_business_profiles/migration.sql || exit 1
  else
    node /app/node_modules/prisma/build/index.js migrate deploy
  fi
  if echo "$DATABASE_URL" | grep -Eq "^file:"; then
    node dist/services/security/NativeDeploymentSnapshot.js || exit 1
  fi
  node dist/services/security/NativeE2EEMigration.js
  exec node dist/index.js
'
