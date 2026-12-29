"""Allow running the CLI via `python -m cdp_brain`."""

from cdp_brain.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
