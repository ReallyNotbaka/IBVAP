---
description: IBVAP-specific local verification commands and repo conventions.
---

# IBVAP Workspace Rules

- **Local checks before pushing:** Run `uv run ruff format --check .`, `uv run ruff check .`, `uv run pyright`, `uv run pytest`, and `frontend/` (`npm run typecheck`, `npm run test:unit`, `npm run build`).
- **Search:** Prefer `git grep` over `Get-ChildItem -Recurse | Select-String` so `.venv` and `node_modules` are skipped.
