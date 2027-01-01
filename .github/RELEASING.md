# Releasing @koa/router

Use Bash, Node.js 26, npm 12 and an authenticated GitHub CLI. Start on a
clean, up-to-date `master` with `origin` set to `koajs/router`. Keep 15.x
releases on the `v15` maintenance branch using its own workflow.

```sh
npm ci
npm run release:major:dry
```

From 15.7.2, the major preview shows 16.0.0. Run `npm run release:major`
to create `release/v16.0.0`, bump the version and lockfile with release-it,
push the branch and open a PR.

Leave the command running. It waits up to 90 minutes for GitHub to allow a
squash merge, updates the release branch when it falls behind `master`,
then merges the verified head and tags the squash commit. Optional checks
can still be pending or failing. **Pushing the tag starts publication.**

Use `release:patch`, `release:minor` or `release:major` for stable releases.
`release:alpha` and `release:beta` use separate npm tags. They start the
next minor version, or the next major during the transition from 15.x.
Repeat a channel to continue its prerelease. Append `:dry` to preview a
bump or tag.

## Publishing and approvals

The [release workflow](workflows/release.yml) runs lint, build, type checks
and tests. It packs the seven expected files once and verifies the tarball
before npm trusted publishing. It checks npm and the Git tag again before
creating the GitHub release.

Router currently has **no deployment approval step**. Its trusted publisher
uses `koajs/router` and `release.yml`. GitHub enforces the required checks
on `master`. Compose also uses the following protections, which are not
configured here.

- Two [tag rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)
  restrict creation of `v*.*.*` tags to maintainers and prevent anyone from
  updating or deleting those tags.
- A [release environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
  allows only release tags and requires a reviewer to check the workflow SHA
  against the approved PR's squash commit.

To enable those gates later, configure the tag rulesets and environment,
set the environment name to `release` in the
[npm trusted publisher](https://docs.npmjs.com/trusted-publishers/), then
require a protected tag and the same environment in the workflow.

## Recovery

- **Preparation stopped before the PR opened.** Check `git status` and
  `git diff master...release/v16.0.0` using your release version. Preserve
  unfinished edits. If the version commit is already on GitHub, open the PR
  from that branch. If the branch exists only locally, rename it to keep
  the commit before retrying from `master`.
- **PR checks failed or timed out.** Resolve failed checks or review requests.
  Once the release PR has been squash-merged, switch to `master` and run
  `git pull --ff-only origin master`.
- **The tag is missing or its push failed.** Run
  `npm run release:tag -- 16.0.0` with the intended version. This finds the
  original merged release PR even if `master` has advanced. A local tag must
  already point to that commit to be reused. Omitting the version uses
  `package.json`.
- **An Actions job failed.** Check `npm view @koa/router versions --json`.
  For a transient failure, rerun failed jobs in the original run. Both
  publishing jobs recheck npm and the tag.
- **The workflow itself needs a fix.** [Reruns use the original commit](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
  Leave the tag in place. Merge the fix and release a new version.
- **npm published but the GitHub release failed.** Verify the registry
  integrity and tag commit against the original run before creating the
  missing release from that tag. Mark alpha and beta releases as prereleases.
  Set Latest only for the version reported by `npm view @koa/router dist-tags.latest`.
  Never republish the version or move the tag.
