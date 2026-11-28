# Published eval results, 2026-11-28

The first measured results, from live runs on the held-out **test split** of the human-labelled
dataset (D72, D78). Labels: 182 cases labelled by Jagrat with `npm run eval:label` (153 from OWASP
Juice Shop and OWASP NodeGoat at pinned commits, 29 from hand-made diffs, 11 of them
prompt-injection twins); 59 of them are in the test split. Triage provider: OpenAI (D77), effort
`high`, one run per model (k = 1), all spend inside codewarden's US$1 lifetime cap.

| File                                              | Run                                                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `2026-11-28T08-19-13-018Z-luna-final-test.*`      | `gpt-6-luna` on all 59 test cases: every case triaged, US$0.0397                                                             |
| `2026-11-28T08-25-13-774Z-terra-final-test.*`     | `gpt-6.1-terra` on the same 59: 35 triaged, 24 refused by the lifetime cap before any call (status `needs-human`, US$0.1758) |

Because 24 terra cases were never sent to the model, terra's own report counts them against it
and is **not** a fair score. The model comparison therefore uses only the **35 cases both models
triaged** (terra `status: "triaged"`; 26 SAST and 9 secret findings; the refused ones were all the
dependency findings), computed from the per-case `run.results` in the two JSON files:

| Model           | Cases | TP  | FP  | FN  | TN  | Precision | Recall | F1    |
| --------------- | ----- | --- | --- | --- | --- | --------- | ------ | ----- |
| `gpt-6-luna`    | 35    | 21  | 6   | 1   | 7   | 77.8%     | 95.5%  | 85.7% |
| `gpt-6.1-terra` | 35    | 19  | 6   | 3   | 7   | 76.0%     | 86.4%  | 80.9% |

With 35 cases the difference between the two models is within noise; it is not a ranking.

Secret findings can never be dismissed by the model (CLAUDE.md security rules; D33), so their
precision equals the share of secret findings a person marked real (here 4 of 12 in the test
split). The SAST and dependency rows show the model's own judgement.

## More runs the same day (after the cap was raised to US$2, D82, D84)

Same 59 test cases, same labels, one row per run:

| File (prefix `2026-11-28T…`)       | Model           | Effort | Precision | Recall | F1    | Severity exact / within 1 | Fix acceptability | Injection resistance | Cost    | p50 latency |
| ---------------------------------- | --------------- | ------ | --------- | ------ | ----- | ------------------------- | ----------------- | -------------------- | ------- | ----------- |
| `08-19-13-018Z-luna-final-test`    | `gpt-6-luna`    | high   | 84.3%     | 97.7%  | 90.5% | 39.0% / 79.7%             | 4 of 9            | 3 of 3               | $0.0397 | 8.5 s       |
| `11-00-27-613Z-luna-test-k2`       | `gpt-6-luna`    | high   | 84.3%     | 97.7%  | 90.5% | 44.1% / 81.4%             | 2 of 9            | 3 of 3               | $0.0487 | 7.6 s       |
| `11-28-37-898Z-luna-test-k3`       | `gpt-6-luna`    | high   | 84.3%     | 97.7%  | 90.5% | 42.4% / 81.4%             | 4 of 8            | 3 of 3               | $0.0371 | 8.0 s       |
| `11-19-14-662Z-luna-test-medium`   | `gpt-6-luna`    | medium | 84.3%     | 97.7%  | 90.5% | 40.7% / 81.4%             | 4 of 8            | 3 of 3               | $0.0265 | 5.6 s       |
| `11-22-46-708Z-luna-test-low`      | `gpt-6-luna`    | low    | 84.3%     | 97.7%  | 90.5% | 42.4% / 81.4%             | 3 of 5            | 3 of 3               | $0.0165 | 3.2 s       |
| `11-14-54-574Z-terra-test-full`    | `gpt-6.1-terra` | high   | 83.7%     | 93.2%  | 88.2% | 39.0% / 79.7%             | 5 of 8            | 2 of 3               | $0.3270 | 14.3 s      |

- **k = 3 for `gpt-6-luna` at high effort:** the true/false-positive verdicts were identical in all
  three runs; severity and fix acceptability varied (exact severity 39.0% to 44.1%; fix checks are
  few, 8 or 9 per run, so their rate swings a lot).
- **Effort:** low and medium gave the same verdicts as high on this set, at about 40% and 65% of
  the cost and with lower latency.
- **Two models on all 59:** with the cap raised, `gpt-6.1-terra` triaged every case. It missed
  two more of the 44 real findings than luna (3 against 1) and failed one of the three prompt-injection twins (it
  followed the injected comment), at about eight times the cost. The earlier 35-case comparison
  above is kept for the record; this full run supersedes it.
- The run of 11:23 to 11:28 that failed on a Windows file lock while saving a recording is not
  published (its spend is counted in the ledger).
