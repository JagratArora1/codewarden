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
