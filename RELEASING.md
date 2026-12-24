# Releasing @irisworks/iris-lite

`@irisworks/iris-lite` is the package the Deploy-button template depends on, so it has to be public on npm.
Publishing is never automatic: only a pushed `lite-vX.Y.Z` tag, or running the workflow by hand, starts it
(`.github/workflows/publish-npm-lite.yml`).

The `NPM_TOKEN` secret lives in the repository's `npm-publish` environment, which needs a reviewer's approval
before a run can use it. Without that gate, anyone who can push a tag could publish from a branch whose copy of
the workflow skips the guards.

## Publish a version

1. Set `version` in `package.json` to `X.Y.Z` and merge it to `main`.
2. Rehearse: Actions, **Publish @irisworks/iris-lite to npm**, Run workflow on `main`, tag `lite-vX.Y.Z` (it does
   not need to exist yet), leave **dry run** ticked. It runs the guards, builds, tests and prints the package,
   but publishes nothing. A rehearsal runs on the current `main`, not on the commit you will tag.
3. Publish: tag the exact commit that contains the version bump, `git tag lite-vX.Y.Z <that commit> && git push
   origin lite-vX.Y.Z`. Pushing the tag publishes for real. If the run fails before publishing, nothing was
   published: delete the tag with `git push origin :refs/tags/lite-vX.Y.Z` and `git tag -d lite-vX.Y.Z`, then
   tag the right commit.
4. Check: `npm view @irisworks/iris-lite version`, then install it in a clean copy of `template/` and run
   `wrangler deploy --dry-run`.
5. After the first publish, delete the "Heads up" note under the Deploy to Cloudflare button in the README's
   "Without a terminal" section, then click the button once to confirm a clean deploy.

The workflow refuses to publish unless the tag is `lite-vX.Y.Z`, `X.Y.Z` equals the `package.json` version, the
tag's commit is on `main`, CI's `test` and `template` jobs are green on that commit, the build and tests pass,
and that version is not already on npm. The reviewer on the `npm-publish` environment approves rehearsals as well
as real publishes. `package.json` sets `provenance: true`, so a publish only works from this workflow, not from a
laptop.

## One-time setup (repository admin and npm scope owner)

- npm: add a second owner and turn on 2FA for the `@irisworks` scope; create a Granular Access Token with read and
  write on `@irisworks` (classic tokens no longer exist), with "Bypass two-factor authentication" ticked.
- GitHub: create the `npm-publish` environment, add a required reviewer, and save the token as its `NPM_TOKEN`
  secret. A token that can write expires after at most 90 days, so replace it on a schedule, or switch to npm
  Trusted Publishing, which needs no stored token.
