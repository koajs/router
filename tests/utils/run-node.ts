import { execFileSync } from 'node:child_process';

export function runNode(
  code: string,
  inputType: 'commonjs' | 'module'
): string {
  return execFileSync(
    process.execPath,
    [`--input-type=${inputType}`, '-e', code],
    {
      encoding: 'utf8'
    }
  ).trim();
}
