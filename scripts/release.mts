import assert from 'node:assert/strict';
import { execFileSync, type StdioOptions } from 'node:child_process';
import { log } from 'node:console';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const repo = 'koajs/router';
const originPattern =
  /^(?:git@github\.com:|(?:https|ssh):\/\/(?:git@)?github\.com\/)koajs\/router(?:\.git)?$/i;
const pollInterval = 30_000;
const timeout = 90 * 60_000;
const git = run.bind(null, 'git');
const gh = run.bind(null, 'gh');
const dryRun = { type: 'boolean' } as const;
const textOption = { type: 'string' } as const;
const options = {
  'dry-run': dryRun,
  increment: textOption,
  preRelease: textOption
};
const { values, positionals } = parseArgs({ allowPositionals: true, options });
const preview = values['dry-run'] || process.env.npm_config_dry_run === 'true';
const increment = values.increment ?? positionals[0];
const tagOnly = increment === 'tag';
const { preRelease } = values;

async function release() {
  const version = releaseVersion();
  assert.match(version, /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/);
  const base = version.startsWith('15.') ? 'v15' : 'master';
  const tag = `v${version}`;
  if (preview) {
    log(`Dry run for @koa/router ${version}`);
    if (!tagOnly) log(`Release PR: release/${tag} → ${base}`);
    log(`Tag ${tag} on the merged version commit on ${base} → release.yml`);
    return;
  }
  checkBranch(base, tag);
  const commit = tagOnly
    ? git('log', '-1', '--format=%H', '--', 'package.json')
    : await openRelease(base, version);
  tagRelease(base, version, commit);
}

function tagRelease(base: string, version: string, commit: string) {
  const tag = `v${version}`;
  git('fetch', 'origin', base);
  git('merge-base', '--is-ancestor', commit, `origin/${base}`);
  verifyVersion(commit, version);
  git('tag', '--annotate', tag, commit, '--message', `Release ${version}`);
  git('push', 'origin', `refs/tags/${tag}`);
  log(
    `Pushed ${tag}. https://github.com/${repo}/actions/workflows/release.yml`
  );
}

function releaseVersion(): string {
  const count = positionals.length + Number(values.increment !== undefined);
  assert(count <= 1, 'Choose a single release increment.');
  if (tagOnly) {
    assert.equal(preRelease, undefined, 'Use tag without a prerelease option.');
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    return version;
  }
  const validIncrement =
    increment === undefined || ['major', 'minor', 'patch'].includes(increment);
  const validChannel =
    preRelease === undefined || ['alpha', 'beta', 'rc'].includes(preRelease);
  assert(validIncrement && validChannel, 'Invalid increment or prerelease.');
  assert(
    increment || preRelease,
    'Choose major, minor, patch or a prerelease.'
  );
  const bump = increment ? [increment] : [];
  const channel = preRelease ? [`--preRelease=${preRelease}`] : [];
  const flags = ['--ci', '--no-git', '--dry-run', '--release-version'];
  const version = run('release-it', ...flags, ...bump, ...channel);
  return version;
}

function checkBranch(base: string, tag: string) {
  const branch = git('branch', '--show-current');
  assert.equal(branch, base, `Release ${tag} from ${base}.`);
  const status = git('status', '--porcelain');
  assert.equal(status, '', 'Start with a clean working tree.');
  const fetchUrl = git('remote', 'get-url', 'origin');
  const pushUrl = git('remote', 'get-url', '--push', '--all', 'origin');
  const validOrigin =
    originPattern.test(fetchUrl) && originPattern.test(pushUrl);
  assert(validOrigin, `Expected origin to point to ${repo}.`);
  git('fetch', 'origin', base, '--tags');
  const upstream = git('rev-parse', `origin/${base}`);
  assert.equal(git('rev-parse', 'HEAD'), upstream, `Update ${base} first.`);
  assert.equal(git('tag', '--list', tag), '', `${tag} already exists.`);
}

function openRelease(base: string, version: string) {
  const autoMerge = gh('api', `repos/${repo}`, '--jq', '.allow_auto_merge');
  const branch = `release/v${version}`;
  git('switch', '-c', branch);
  run('release-it', '--ci', version);
  const head = git('rev-parse', 'HEAD');
  verifyVersion(head, version);
  git('push', 'origin', branch);
  git('switch', base);
  const title = `chore(release): v${version}`;
  const body = `Release @koa/router v${version}. The release command tags the merged commit.`;
  const target = ['--repo', repo, '--base', base, '--head', branch];
  const url = gh('pr', 'create', ...target, '--title', title, '--body', body);
  log(`Waiting for merge: ${url}`);
  if (autoMerge === 'true') {
    gh('pr', 'merge', url, '--auto', '--squash', '--match-head-commit', head);
  }
  const merged = waitForMerge(url, base, head);
  return merged;
}

function verifyVersion(commit: string, version: string) {
  const changes = git('diff', '--numstat', `${commit}^`, commit);
  const expected = '2\t2\tpackage-lock.json\n1\t1\tpackage.json';
  assert.equal(changes, expected, 'Expected only the npm version changes.');
  const previous = JSON.parse(git('show', `${commit}^:package.json`));
  assert.notEqual(previous.version, version, 'Missing version bump.');
  const pkg = JSON.parse(git('show', `${commit}:package.json`));
  const lock = JSON.parse(git('show', `${commit}:package-lock.json`));
  assert.equal(pkg.name, '@koa/router');
  assert.equal(pkg.version, version);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
}

async function waitForMerge(url: string, base: string, head: string) {
  const fields = 'state,baseRefName,headRefOid,mergeCommit,mergeStateStatus';
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const pr = JSON.parse(gh('pr', 'view', url, '--json', fields));
    assert.equal(pr.baseRefName, base, 'Release PR was retargeted.');
    assert.equal(
      pr.headRefOid,
      head,
      'Release PR changed. Review it before tagging.'
    );
    if (pr.state === 'MERGED') {
      const commit: string = pr.mergeCommit?.oid;
      assert.match(commit, /^[a-f0-9]{40}$/);
      return commit;
    }
    assert.equal(pr.state, 'OPEN', 'Release PR closed without merging.');
    assert.notEqual(pr.mergeStateStatus, 'DIRTY', 'Release PR has conflicts.');
    await delay(pollInterval);
  }
  throw new Error(
    'Timed out. After merge, update the base branch and run npm run release:tag.'
  );
}

function run(command: string, ...args: string[]) {
  const stdio: StdioOptions = ['ignore', 'pipe', 'inherit'];
  const result = execFileSync(command, args, {
    encoding: 'utf8',
    stdio
  }).trim();
  return result;
}

await release();
