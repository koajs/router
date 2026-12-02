import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

const testLayout = {
  create(context) {
    return {
      Program(node) {
        const file = relative(root, context.filename).split(sep).join('/');
        if (file.startsWith('src/')) {
          const base = 'tests/unit/' + file.slice(4, -3);
          const suites = [base + '.test.ts', base + '.test-d.ts'];
          if (
            suites.filter((suite) => existsSync(join(root, suite))).length !== 1
          ) {
            context.report({
              node,
              message: `Expected one matching suite: ${suites.join(' or ')}.`
            });
          }
        } else if (file.startsWith('tests/unit/')) {
          const name = file.slice('tests/unit/'.length);
          const source = 'src/' + name.replace(/\.test(?:-d)?\.ts$/, '.ts');
          if (
            !/\.test(?:-d)?\.ts$/.test(name) ||
            !existsSync(join(root, source))
          ) {
            context.report({
              node,
              message:
                'Mirror a src file with .test.ts or .test-d.ts here. Put shared helpers in tests/utils/.'
            });
          }
        }
      }
    };
  }
};

export default {
  meta: { name: 'router' },
  rules: { 'test-layout': testLayout }
};
