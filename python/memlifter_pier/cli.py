from __future__ import annotations

import argparse
import asyncio
from pathlib import Path

from .orchestrator import run_l0


def main() -> None:
    parser = argparse.ArgumentParser(prog="memlifter-pier")
    subparsers = parser.add_subparsers(dest="command", required=True)
    run = subparsers.add_parser("run-l0")
    run.add_argument("--root", type=Path)
    run.add_argument("--max-infrastructure-attempts", type=int, default=2)
    args = parser.parse_args()
    if args.command == "run-l0":
        if args.max_infrastructure_attempts < 1:
            parser.error("--max-infrastructure-attempts must be positive")
        raise SystemExit(
            asyncio.run(
                run_l0(args.root, max_infrastructure_attempts=args.max_infrastructure_attempts)
            )
        )


if __name__ == "__main__":
    main()

