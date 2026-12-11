#!/bin/sh
set -eu
if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is required" >&2
  exit 1
fi
if [ -z "${ENGINE_SESSION_SECRET:-}" ]; then
  echo "ENGINE_SESSION_SECRET is required" >&2
  exit 1
fi
npm run db:push
exec npm run start
