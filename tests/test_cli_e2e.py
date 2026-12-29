"""End-to-end CLI integration tests across Phases 1–4 (`vault` subcommands)."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from refvault.cli import main


class TestCLIEndToEnd(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.vault_dir = self.root / "Reference Vault"
        self.db_path = self.root / "state" / "index.db"
        self.config_path = self.root / "config" / "config.toml"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _run_cli(self, args: list[str]) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = main(args)
        return rc, out.getvalue(), err.getvalue()

    def test_full_cli_workflow_init_add_find_open_import(self) -> None:
        cfg = ["--config", str(self.config_path)]

        # 1. init (creates starter README.txt and _index.md)
        rc, out, err = self._run_cli(
            ["init", "--vault", str(self.vault_dir), "--db", str(self.db_path), *cfg]
        )
        self.assertEqual(rc, 0, err)
        self.assertIn("Initialized Reference Vault", out)
        self.assertTrue((self.vault_dir / "README.txt").is_file())

        # 2. add (writes headerless .txt with inline #tags)
        rc, out, err = self._run_cli(
            [
                "add",
                "Boiler Reset Guide",
                "--folder",
                "Home",
                "--tags",
                "home,boiler",
                "--summary",
                "Reset steps for low pressure.",
                "--body",
                "Hold the reset dial for 5 seconds when pressure drops below 1.0 bar.",
                *cfg,
            ]
        )
        self.assertEqual(rc, 0, err)
        self.assertIn("Home/Boiler Reset Guide.txt", out)
        note_text = (self.vault_dir / "Home" / "Boiler Reset Guide.txt").read_text(encoding="utf-8")
        self.assertFalse(note_text.startswith("---"))
        self.assertIn("#home #boiler", note_text)

        # 3. find (plain & JSON, including punctuation/hyphen query)
        rc, out, err = self._run_cli(["find", "pressure", "--folder", "Home", "--plain", *cfg])
        self.assertEqual(rc, 0, err)
        self.assertIn("Boiler Reset Guide", out)

        rc, out, err = self._run_cli(["find", "boiler", "--tag", "boiler", "--json", *cfg])
        self.assertEqual(rc, 0, err)
        payload = json.loads(out)
        self.assertEqual(payload["count"], 1)
        self.assertEqual(payload["results"][0]["path"], "Home/Boiler Reset Guide.txt")

        # 4. open --dry-run
        rc, out, err = self._run_cli(["open", "boiler", "--dry-run", *cfg])
        self.assertEqual(rc, 0, err)
        self.assertIn("Resolved: Home/Boiler Reset Guide.txt", out)

        # 5. import notion (dry-run default -> writes nothing, flags sensitive note)
        notion_src = self.root / "notion_export"
        (notion_src / "Home 1234567890abcdef1234567890abcdef").mkdir(parents=True)
        (notion_src / "Home 1234567890abcdef1234567890abcdef" / "Paint Codes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.md").write_text(
            "# Paint Codes\nLiving room: Dulux Warm Chalk.\n",
            encoding="utf-8",
        )
        (notion_src / "Taxes").mkdir(parents=True)
        (notion_src / "Taxes" / "IDs.md").write_text(
            "NI number: QQ 12 34 56 C\n",
            encoding="utf-8",
        )

        rc, out, err = self._run_cli(["import", "notion", str(notion_src), *cfg])
        self.assertEqual(rc, 0, err)
        self.assertIn("DRY RUN", out.upper())
        self.assertNotIn("QQ 12 34 56 C", out)  # raw secret must be redacted
        self.assertFalse((self.vault_dir / "Home" / "Paint Codes.txt").exists())

        # Apply import without --allow-sensitive: safe note imported as .txt, sensitive skipped
        rc, out, err = self._run_cli(["import", "notion", str(notion_src), "--apply", *cfg])
        self.assertEqual(rc, 0, err)
        self.assertTrue((self.vault_dir / "Home" / "Paint Codes.txt").is_file())
        self.assertFalse((self.vault_dir / "Taxes" / "IDs.txt").exists())

        # 6. serve rejects non-loopback host cleanly
        rc, out, err = self._run_cli(["serve", "--host", "0.0.0.0", *cfg])
        self.assertEqual(rc, 1)
        self.assertIn("Error:", err)


if __name__ == "__main__":
    unittest.main()
