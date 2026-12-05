---
description: "Log a manual human intervention for later harness improvement"
argument-hint: "[what happened]"
---

# /intervention

Arguments: $ARGUMENTS

The human had to step in manually. Record it so the harness can be improved later.

Append to `docs/harness/INTERVENTIONS.md`:

```
## <date time> — <short title>
- What the agent did:
- What I had to do / say:
- Root cause: missing rule | unclear rule | missing command step | missing check | tool limit
- Proposed harness fix: <exact rule/command/file and the line to add>
```

Fill it from the recent conversation, ask the human only for what you can't infer, keep it under 8 lines.
Do NOT change the harness files now — just log. Do not commit. Review flag: 🟢 GLANCE AND APPROVE. End with the "Ready to commit" block, suggested message `chore: log intervention`.
