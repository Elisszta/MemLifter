#!/usr/bin/env bash
set -euo pipefail

command_name="${1:-}"
run_id="${2:-}"

if [[ "${WSL_DISTRO_NAME:-}" != "Ubuntu-24.04" ]]; then
  echo "MemLifter requires WSL distro Ubuntu-24.04" >&2
  exit 2
fi
if [[ "$(node --version)" != "v22.21.1" ]]; then
  echo "MemLifter requires Node v22.21.1" >&2
  exit 2
fi
if [[ "$(python3 --version)" != "Python 3.12.3" ]]; then
  echo "MemLifter requires Python 3.12.3" >&2
  exit 2
fi

mkdir -p .cache/bin .cache/uv-bootstrap
corepack enable --install-directory "$PWD/.cache/bin" pnpm >/dev/null
export PATH="$PWD/.cache/bin:$PATH"
if [[ "$(pnpm --version)" != "11.7.0" ]]; then
  echo "MemLifter requires pnpm 11.7.0" >&2
  exit 2
fi
CI=true pnpm install --frozen-lockfile --prod=false

if [[ ! -x .cache/uv-bootstrap/bin/uv ]]; then
  python3 -m venv .cache/uv-bootstrap
  .cache/uv-bootstrap/bin/python -m pip install --disable-pip-version-check --quiet 'uv==0.8.13'
fi
.cache/uv-bootstrap/bin/uv sync --frozen --all-groups --python python3
export MEMLIFTER_PYTHON="$PWD/.venv/bin/python"

case "$command_name" in
  preflight)
    pnpm exec tsx packages/core/src/cli.ts preflight
    ;;
  run-l0)
    pnpm exec tsx packages/core/src/cli.ts preflight
    .venv/bin/python -m memlifter_pier.cli run-l0 --root "$PWD"
    ;;
  replay)
    if [[ ! "$run_id" =~ ^[A-Za-z0-9._-]+$ ]]; then
      echo "replay requires a safe run ID" >&2
      exit 2
    fi
    pnpm exec tsx packages/core/src/cli.ts replay "$PWD/runs/$run_id" --output "$PWD/runs/$run_id/replay"
    ;;
  verify-l0)
    pnpm exec tsx packages/core/src/cli.ts verify-l0 "$PWD/runs"
    ;;
  *)
    echo "usage: memlifter-wsl.sh preflight|run-l0|replay <run>|verify-l0" >&2
    exit 2
    ;;
esac
