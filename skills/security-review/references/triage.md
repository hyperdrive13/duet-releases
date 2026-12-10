# Triage and validation

Adapted from Claude-BugHunter `skills/triage-validation` by Sachin Sharma (CC BY 4.0, modified: rewritten for
reviewing our own code in local fixtures; bug-bounty program, platform and submission material removed).

## Is it real?
1. A finding is real only after it reproduces with an actual run (a test, a local request, a function call),
   not from reading code alone. Until then it is a hypothesis.
2. Write the reproduction as exact steps: setup, input, observed result, impact. If you can't write the input,
   it isn't actionable yet.
3. Re-run it from a clean state (fresh temp folder, fresh process) before trusting it.
4. Show the impact itself (the file written outside the folder, the other user's record returned, the command
   that ran), not just a status code or an error.
5. Use a unique canary (random string you planted) for any "data leaked" claim, never a common word.
6. Compare against a control: the same call with ordinary input, so the difference is visible.
7. Timing claims need several interleaved samples against a control, not one measurement.

## Access control
8. Prove cross-principal impact with two identities you control (owner A changes owner B's data). One identity
   changing its own data is not a finding.
9. Layer order: a validation or parser error does not mean the auth check was passed. Use the simplest
   well-formed input first; errors about input shape mean you hit a parser, not business logic.
10. Distinguish a deny-list response (policy) from one that reveals real state (an oracle).

## Severity and confidence
11. Score what you demonstrated, not the top of a hypothetical chain. Only validated stages count.
12. Before calling anything High or Critical, write one concrete sentence: what does an attacker obtain?
    "Could lead to" means downgrade.
13. If another check (signature, origin, governance guard) still blocks the chain, it isn't at its top severity.
14. Record the CVSS 3.1 vector with the score: attack vector (local / adjacent / network), privileges
    required, user interaction, scope change, confidentiality / integrity / availability impact. State and
    justify judgment calls.
15. Confidence: **confirmed** (reproduced twice, evidence kept), **probable** (reproduced once or partly),
    **hypothesis** (not reproduced). Report each at its level, in separate lists.

## Mistakes to check first
16. Non-unique markers; status-code-only evidence; artefacts of normalisation (path case, Unicode, CRLF);
    policy mistaken for state; a test that passes for the wrong reason.

## Retraction
17. A finding that fails reproduction is retracted, not deleted: keep the original signal, the disproving
    evidence, the cause of the false positive and the date.
18. Don't bypass a failed gate. Collect more evidence and run it again.
19. One defect per finding; don't merge separate bugs into one record.
