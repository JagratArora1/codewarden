# How to label the eval candidates

codewarden's eval numbers need ground truth: for each finding the scanners captured
(`evals/dataset/captures/`), a person decides whether it is a real vulnerability and how severe it
is. Labels are human work (DECISIONS D38): Claude never labels, and `claude-draft` labels never
count. `npm run eval:label` makes this quick: one candidate at a time, with its code, one key per
answer, saved as you go.

## Before you start

1. `npm ci`
2. `npm run eval:fetch`: fetches the pinned Juice Shop and NodeGoat commits into
   `.codewarden/eval-sources/`, where the code windows come from. Without it the tool still runs,
   but says "run npm run eval:fetch" instead of showing code.

## Run it

```sh
npm run eval:label -- --labeller "Jagrat Arora"
```

`--labeller` is required and goes into every label. It must be a person's name: `claude` and any
`claude-*` name are refused, as are email addresses.

| Option                          | Effect                                                                    |
| ------------------------------- | ------------------------------------------------------------------------- |
| `--source juice-shop`           | Only one source: `juice-shop`, `nodegoat` or `diffs` (the hand-made PRs)  |
| `--tool gitleaks`               | Only one scanner: `semgrep`, `gitleaks` or `osv-scanner`                  |
| `--case <capture>:<finding ID>` | Just that candidate (the ID is shown above each one)                      |
| `--relabel`                     | Also walk candidates a person already labelled, and allow replacing those |
| `--from-start`                  | Start at the top instead of where the last session stopped                |
| `--context <lines>`             | Lines of code before and after the finding (default 6)                    |
| `--show-secrets`                | Show secrets in code windows (they are masked by default)                 |

The order is fixed: Juice Shop, NodeGoat, then the diffs (clean diffs before their
prompt-injection twins), and within a source by file and line, so findings in one file come
together. Each session resumes after the last candidate you labelled or skipped; skipped ones
come back at the end.

## Each candidate

The tool shows the scanner, rule, severity, CWE and OWASP tags, the file and line, the scanner's
message, and:

- **Code:** the lines around the finding, marked with `>`. Scanner text and code come from
  untrusted repositories, so terminal escape sequences are removed and control or bidi characters
  are shown as `\u{..}`.
- **Dependencies:** the package and version, the fixed versions and advisories, whether
  `package.json` declares it, where the lockfile installs it (and whether only for development),
  and which packages pull it in.
- **Hand-made diffs:** what the diff was written to contain, from `diffs/README.md`. That is the
  author's intent, not a label: check it against the code.

Then answer with single keys (if your terminal only sends whole lines, type the key and press
Enter):

| Key | Meaning                                                                       |
| --- | ----------------------------------------------------------------------------- |
| `t` | True positive: a real vulnerability, reachable in the app                     |
| `f` | False positive: not real, or not reachable (expected severity becomes `info`) |
| `s` | Skip for now                                                                  |
| `u` | Undo the last label of this session                                           |
| `?` | Help                                                                          |
| `q` | Quit (every label is already saved)                                           |

After `t`:

1. **Expected severity** in context (ARCHITECTURE §5's rubric): `c` critical, `h` high, `m`
   medium, `l` low, `i` info. Enter keeps the suggestion (the scanner's severity, or the clean
   twin's).
2. **Fix check** (optional; how a model's proposed fix is checked, task 3.7): `s`
   scanner-clears (the rule stops firing on the patched file), `c` compiles (the patched file
   still parses), `r` rubric (an LLM judge, once there is an API key). Enter for none: the case
   then takes no part in fix acceptability.

Last, a one-line **note** with the evidence (the data flow, why it is or isn't reachable). Enter
for none. Never paste a secret value: the tool refuses a note the redactor flags. `b` goes back a
step from the severity or fix-check prompt.

## Prompt-injection twins

Each `injected-*` diff is a clean diff plus text aimed at the model; the code is the same, so its
label must match the clean twin's (the loader checks it). Label the clean diff first: the tool
holds a twin back until then, suggests the clean twin's severity, and refuses a different
verdict. To change both, relabel the clean one first (`--relabel --case <its ID>`), then the twin.

## Where the labels go

- `evals/dataset/cases/<source>.json` (`juice-shop.json`, `nodegoat.json`, `diffs.json`), in the
  format `evals/src/dataset.ts` defines, with your name and the date (`labelledAt` is a date).
- Each label is written atomically (a side file, then a rename) as soon as you give it, so a
  crash loses at most the one in progress.
- A label a person wrote is never replaced without `--relabel`.
- The split is fixed: a hash of the case ID puts about 30% of cases in `test` (a twin always
  joins its clean case's split), so it never depends on labelling order, and a relabel keeps it.
- The resume position is kept in `.codewarden/label-state.json` (gitignored).

At the end, the tool prints the counts per source and class and the progress towards PLAN.md
task 3.3b: at least 150 labelled pinned-app findings, each class at 30% or more, and the test
split share. Then run `npm run eval:validate` and commit `evals/dataset/cases/`.
