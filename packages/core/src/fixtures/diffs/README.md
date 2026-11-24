# Diff fixtures

`git-sample.diff` is real output of `git -c core.quotepath=true diff --cached -M` (git for
Windows, 2026-11-24) from a scratch repository with: a two-hunk modification (`src/app.js`), a
removed SQL comment that appears as `--- old comment` inside a hunk (`db/schema.sql`), a quoted
path with a space and a non-ASCII character (`docs/café menu.md`), a binary change
(`docs/logo.png`), a missing final newline on both sides (`docs/note.txt`), a pure rename
(`src/moved.js` to `lib/moved.js`), a rename with an edit (`lib/renamed.js`), a mode-only change
(`run.sh`), CRLF content lines (`src/crlf.txt`), an added file (`src/new.js`) and a deleted file
(`src/old.js`).

The file is marked `-text` in `.gitattributes` so git keeps its carriage returns byte for byte.
