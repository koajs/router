// What the pre-commit hook runs (`npm run validate`).
// (plain JavaScript: it runs on every supported Node.js)
import { spawnSync } from 'node:child_process';
import process from 'node:process';

// The lint tools need a Node.js that runs TypeScript files (22.18 or later):
// an older one runs the type checks and the tests.
const hasLintTools = Boolean(process.features.typescript);
const scripts = hasLintTools
  ? ['lint:ci', 'ts:check', 'ts:check:test', 'test:all']
  : ['ts:check', 'ts:check:test', 'test'];

if (!hasLintTools) {
  console.warn(
    `Node.js ${process.versions.node} cannot run the lint tools: running the type checks and the tests only.`
  );
}

for (const script of scripts) {
  const { status } = spawnSync('npm', ['run', script], {
    stdio: 'inherit',
    shell: true
  });

  if (status !== 0) {
    process.exitCode = status ?? 1;
    break;
  }
}
