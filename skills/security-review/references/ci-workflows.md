# Reviewing our own CI workflows (GitHub Actions)

Adapted from the defensive parts of Claude-BugHunter `skills/hunt-cicd` by Sachin Sharma (CC BY 4.0, modified:
only review guidance for our own repositories is kept).

1. List every workflow; flag `pull_request_target`, `workflow_run`, and any trigger that runs with write tokens
   or secrets on events from forks.
2. In those privileged workflows, never check out the PR's code and run its scripts, install hooks or build files
   while secrets are present. Split: an unprivileged build that uploads artefacts, a privileged job that treats
   those artefacts as untrusted input.
3. No untrusted event text (PR title/body, branch names, labels, commit messages, issue text) inside `run:` via
   `${{ … }}`. Pass it through `env:` and use it as a quoted shell variable.
4. Any `${{ }}` inside a shell script is a review flag unless the value is a constant.
5. Explicit minimal `permissions:` per workflow or job; read-only by default.
6. Third-party actions pinned to a full commit SHA; updates reviewed.
7. OIDC trust policies match `sub` exactly (repo, branch/environment) and check the audience; no wildcards.
8. No self-hosted runners for public repos or fork events; if unavoidable, ephemeral and isolated.
9. Cache keys scoped so untrusted branches can't seed caches that privileged jobs restore.
10. Secrets never printed, even in debug steps; masking only hides exact values, not encoded or derived ones.
11. Artefacts never include `.env` files, environment dumps, kubeconfigs or builds with embedded secrets.
12. Workflow file changes need review (branch protection / CODEOWNERS).
13. Run `actionlint` and `zizmor` on our workflows when they are installed locally (installing them is a
    system install and needs an owner); fix findings or record an accepted-risk note.
