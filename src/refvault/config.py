"""Configuration loading and saving for Reference Vault."""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass
from pathlib import Path

DEFAULT_CONFIG_PATH = Path.home() / ".config" / "refvault" / "config.toml"
DEFAULT_DB_PATH = Path.home() / ".local" / "share" / "refvault" / "index.db"
STARTER_FOLDERS: tuple[str, ...] = ("Personal IDs", "Travel", "Home", "Taxes")


@dataclass(frozen=True)
class VaultConfig:
    """Resolved paths for the Reference Vault and its out-of-vault SQLite index."""

    vault_path: Path
    db_path: Path = DEFAULT_DB_PATH


def expand_path(raw: str | Path) -> Path:
    """Expand user home (~) and resolve to an absolute normalized path."""
    return Path(raw).expanduser().resolve()


def is_path_inside(child: Path, parent: Path) -> bool:
    """Return True if *child* is located inside *parent* (or equals *parent*)."""
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def get_config_path(override: str | Path | None = None) -> Path:
    """Resolve the config.toml path from CLI override, env var, or default."""
    if override is not None:
        return expand_path(override)
    env_path = os.environ.get("REFVAULT_CONFIG")
    if env_path:
        return expand_path(env_path)
    return DEFAULT_CONFIG_PATH


def load_config(config_path: Path) -> VaultConfig | None:
    """Load VaultConfig from a TOML file, returning None if the file does not exist."""
    if not config_path.is_file():
        return None
    with config_path.open("rb") as fh:
        data = tomllib.load(fh)
    raw_vault = data.get("vault_path")
    if not raw_vault:
        return None
    raw_db = data.get("db_path")
    return VaultConfig(
        vault_path=expand_path(raw_vault),
        db_path=expand_path(raw_db) if raw_db else DEFAULT_DB_PATH,
    )


def _toml_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def save_config(config: VaultConfig, config_path: Path) -> Path:
    """Persist VaultConfig as clean TOML without external dependencies."""
    config_path.parent.mkdir(parents=True, exist_ok=True)
    content = (
        "# Reference Vault configuration\n"
        f'vault_path = "{_toml_escape(str(config.vault_path))}"\n'
        f'db_path = "{_toml_escape(str(config.db_path))}"\n'
    )
    config_path.write_text(content, encoding="utf-8")
    return config_path


def resolve_config(
    *,
    vault_override: str | Path | None = None,
    db_override: str | Path | None = None,
    config_path: str | Path | None = None,
) -> tuple[VaultConfig, Path]:
    """Resolve effective VaultConfig from CLI overrides, config.toml, and defaults."""
    cfg_path = get_config_path(config_path)
    stored = load_config(cfg_path)

    if vault_override is not None:
        vault_path = expand_path(vault_override)
    elif stored is not None:
        vault_path = stored.vault_path
    else:
        raise ValueError(
            f"Vault path not configured. Pass --vault PATH or run `vault init --vault PATH` "
            f"(checked {cfg_path})."
        )

    if db_override is not None:
        db_path = expand_path(db_override)
    elif stored is not None:
        db_path = stored.db_path
    else:
        db_path = DEFAULT_DB_PATH

    return VaultConfig(vault_path=vault_path, db_path=db_path), cfg_path
