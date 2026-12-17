# Libraries

The public Node build API for exact source identity.

## Public build API

The library API is a Node build and operations tool, not an API for the running app. Import its
explicit subpath `@andornaut/delivery-kit/build/source-identity`.

Delivery Kit exports no registry, transport, accounting or protocol subpaths; they moved to
Coordination Kit in Delivery Kit 5.0
([Upgrading to 5.0](https://github.com/andornaut/delivery-kit/blob/v14.0.0/docs/guides/upgrading.md#upgrading-to-50)).
See the current
[Coordination Kit libraries](https://github.com/andornaut/coordination-kit/blob/main/docs/reference/libraries.md).

There is no root barrel, wildcard export, public runtime API or public test API. Fixtures,
harnesses and private modules are not exported. The `./package.json` export is package metadata,
not an app API. The CLI remains the operator entry point.

## Source identity library

Import `snapshotSourceIdentity`, `restoreSourceIdentity`, `SourceIdentityError` and the
`SourceIdentityManifest`, `SourceIdentityEntry` and `SourceIdentityStatus` types from
`@andornaut/delivery-kit/build/source-identity`. These synchronous helpers preserve an exact Git
commit for an independently copied source tree; they do not copy working files or run a gate.

- `snapshotSourceIdentity({ sourceRoot, artifactDir }, { expectedCommit, approvedPaths })`
  requires the full lowercase 40-character SHA1 HEAD and the complete safety-approved tracked
  file inventory, including `.gitignore` when tracked. Filename checks are defence in depth: callers must
  approve file contents too. Omitted tracked paths, forbidden paths, gitlinks and symbolic links
  fail closed. Regular files, executable files and trees are supported.
- A forbidden path has a component naming Git metadata, agent instructions or a secret file:
  `.env` and `.env.*` except `.env.example`; `credentials` or `secrets` with no extension or a
  data extension such as `.json`; `id_rsa`, `id_ed25519` or `id_ecdsa` keys; and `.pem`,
  `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.crt` or `.cer` files. Source files such as
  `secret-room.ts` or `secrets.ts` are allowed.
- The new artifact directory must not exist, must be outside the source checkout and must have
  a real parent directory, where the snapshot creates its temporary files. It contains `identity.json`
  and `objects.pack`: the exact raw commit, recursive current tree and blobs, without parent
  commit objects, refs, tags, configuration, remote URLs, credentials, source index or alternates.
  The manifest records `schema` (1), `commit`, `tree`, exact `entries` and `objects`,
  `packSha256`, `sourceFingerprint` and `digest`. Source changes during capture invalidate the result.
- `restoreSourceIdentity({ workRoot, artifactDir }, { expectedCommit, expectedTree, expectedDigest })`
  requires an existing isolated writable directory without Git metadata, with a writable parent
  for temporary files. Obtain all three pins
  from the trusted producer receipt, not by trusting the artifact being checked. Restore verifies
  the manifest, pack and exact object inventory, creates real detached Git HEAD with that commit
  as its sole shallow boundary, and reads the index without checking out files. It never repairs
  dirty, missing or extra copied source by overwriting the working copy.

The returned `{ commit, tree, dirty, status }` reports actual porcelain-v1 working-tree status.
Git configuration, hooks, replacement objects and content-normalizing attributes are isolated;
restored Git compares raw file bytes. Dirty copies remain dirty. Any error, including
`SourceIdentityError`, leaves identity unqualified. Do not fall back to a CI label, synthetic
commit, fake Git, skip-worktree or assume-unchanged flags.

Consumers retain their existing read-only source mount, writable scratch, UID, resource limits
and before/after fingerprint checks. They must preserve the complete qualified source copy,
including dirty/untracked source, and independently compare actual restored HEAD with their CI
commit before qualifying build metadata. The API has no CI or build-ID override and does not
claim that excluded source is clean. Consumer bindings and actual build-ID checks require their
own qualification before adoption. Publishing this API changes no consumer pin, runner, gate,
registry, schedule or activation state.
