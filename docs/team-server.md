# The SpecGuard team server: branch routes and runner flags

This page is for an integrator that reads a project's newest remediation plan from the team server, or that publishes to it from somewhere other than hosted CI. The wider tour of the server is the generated [team collaboration guide](guide/team-collaboration.md).

## Reading a branch's plan

Both routes need a token that may read the project (a viewer token is enough) and answer only for that project. Neither can change anything. Responses pass through the server's redaction, are rate-limited and are audited like the other project reads. Neither returns source code, evidence blobs or credential values.

### `GET /api/v1/projects/:project/security/plans/latest?branch=<b>`

Returns the remediation plan held in the newest snapshot of branch `<b>`, with these fields about that snapshot:

| Field | Meaning |
|---|---|
| `branch` | the branch asked for |
| `commit` | the commit the snapshot was made at |
| `runner` | `{ kind, host? }`, where the run happened (see below) |
| `origin` | `local`, `ci` or `server` |
| `receivedAt` | when the server received the snapshot |
| `publishedBy` | who published it |
| the plan | the remediation plan as published |

- Without `branch`, the route behaves as it always has: it serves the default branch's merged plan.
- An empty `branch` (`?branch=`) answers **400**, saying `branch` must name a branch.
- A branch with no snapshot answers **404** naming the branch.

### `GET /api/v1/projects/:project/security/sarif?branch=<b>`

Returns the same plan's unresolved items as SARIF 2.1.0 with content type `application/sarif+json`. The output is byte-identical to the file `specguard security scan --sarif` writes for that plan. Without `branch` it serves the default branch. An empty `branch` answers **400**; no plan answers **404**.

### Which snapshot is newest

Newest means the snapshot **received last** by the server for that branch, not the one with the latest commit date. Two publishes to a branch return the second; a publish to another branch changes nothing here.

## Publishing from anywhere

`specguard ci run` and `specguard publish --push` work with no GitHub Actions environment. Every snapshot records a `runner` object so a reader can tell where it came from.

| Kind | Meaning |
|---|---|
| `github-actions` | a GitHub Actions run (the default when `GITHUB_ACTIONS=true`) |
| `laptop` | a developer's machine (the default otherwise) |
| `cloud-agent` | the coding agent that made the change |
| `command-node` | a scheduled runner on a command node |

A snapshot stored without a runner (from an older client) is returned by the branch routes as `runner: { kind: "unknown" }`.

How a publisher sets it:

- `--runner <kind>` on `specguard publish`, else the `SPECGUARD_RUNNER` environment variable, else the default above. An unknown kind is refused by the CLI before anything is written.
- `SPECGUARD_RUNNER_HOST=<label>` adds an optional host label. A label is a letter or digit followed by up to 63 letters, digits, dots, dashes or underscores: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`.

The kind is declared by whoever publishes. It never changes a snapshot's `origin` or any certification level.

## What the server refuses

`POST /api/v1/projects/:project/snapshots` answers **400**, with the field named in the message, and stores nothing, when:

- `runner.kind` is not one of the four kinds, `runner.host` does not match the label pattern above, or `runner` carries any other key.
- `branch` is not a name git accepts: 1 to 255 characters; no control character, DEL or whitespace; none of `~ ^ : ? * [ \`; no `..` and no `@{`; it does not start with `/`, `.` or `-`, does not end with `/`, `.` or `.lock`, and has no empty `/`-separated part. `branch` itself stays optional.

Every snapshot the CLI produces passes these rules (`main`, `feat/x`, `release-1.2`, `123/merge` and names with non-ASCII letters are all accepted). `specguard publish` checks its own snapshot with the same rule before writing, so a `--branch` the server would refuse is reported by the CLI and nothing is pushed. Snapshots already stored are not re-checked.

A viewer token that tries to publish is answered **403**, nothing is stored, and the refusal is recorded in the audit trail.
