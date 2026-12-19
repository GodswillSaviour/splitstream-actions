# Action release checklist

Use this checklist when publishing a new version of the GitHub Action.

## Before tagging

- [ ] Confirm the release changes are merged to `main`.
- [ ] Use Node 24 and install the locked dependencies with `npm ci`.
- [ ] Run `npm run check` and confirm typechecking, tests, and both action
  bundles build successfully.
- [ ] Review the generated `dist/` changes and commit them with the source
  changes. The action runs from `dist/index.js`, so a release tag must include
  the matching committed bundle.
- [ ] Confirm the intended version follows the repository's tag convention and
  does not already exist.

## Publish

- [ ] Create and push the version tag from the release commit (for example,
  `v1.2.3`).
- [ ] If maintaining a floating major-version tag, move it to the same commit
  (for example, `v1` for `v1.2.3`) and push the updated tag.
- [ ] Create a GitHub Release for the version tag and summarize the user-visible
  changes.

## Verify

- [ ] Confirm the tag and release point to the intended `main` commit.
- [ ] Confirm the release commit contains the built `dist/` bundle.
- [ ] Install the action in a test workflow using the version tag and verify
  that it runs successfully with the required inputs and secrets.
- [ ] Confirm the GitHub Actions release page and repository tags show the
  published version and, when maintained, the updated major-version tag.
