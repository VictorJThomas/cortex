# UI components

Copied from the author's Design Intelligence library at commit `b8fb94d` on 2026-12-23. The library is not published, so the files live here.

Changes from the source: import paths have no file extension, `"use client"` marks the interactive components, and one linter comment was reworded. Stories, tests and contracts were not copied.

`table` has additions of its own: a pinned first column (`pinned`), a header `hint`, row headers (`rowHeader`), a positioned scroll region, and focus is scrolled clear of the sticky cells.

Tokens are in `../../styles/tokens.css`. Project decisions are in `apps/web/DESIGN.md`.
