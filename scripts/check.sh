#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

STATIC_ONLY=false
for arg in "$@"; do
  case "$arg" in
    --static-only)
      STATIC_ONLY=true
      ;;
    -h|--help)
      echo "Usage: ./scripts/check.sh [--static-only]"
      echo "  --static-only  Run only fast static checks (invariants, shell/XML, Biome lint+format)"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

echo "==> 1. Custom invariant rules (self-test + scan)"
bun scripts/check-invariants.mjs --self-test
bun scripts/check-invariants.mjs

echo "==> 2. Shell scripts & Unraid XML validation"
sh -n docker-entrypoint.sh
sh -n scripts/container-smoke.sh
bash -n scripts/check.sh
xmllint --noout unraid/my-bro-watch.xml

echo "==> 3. Strict Biome lint & format check (server + web, error-only)"
bunx --bun biome check

if [ "$STATIC_ONLY" = true ]; then
  echo "All static checks passed (--static-only)."
  exit 0
fi

echo "==> 4. Server typecheck"
(cd server && bun run typecheck)

echo "==> 5. Web spec typecheck & production build"
(cd web && bunx --bun tsc -p tsconfig.spec.json --noEmit && bunx --bun ng build)

echo "==> 6. Server tests"
(cd server && bun test)

echo "==> 7. Web tests"
(cd web && bun test)

echo "All checks passed."
