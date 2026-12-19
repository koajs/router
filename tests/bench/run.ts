/**
 * Benchmark runner script
 *
 * Runs a single benchmark test with specified factor and middleware usage.
 * Usage: node --require ts-node/register tests/bench/run.ts <factor> <useMiddleware>
 * Example: node --require ts-node/register tests/bench/run.ts 10 false
 */

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import config from './index.json';

const projectRoot =
  typeof __dirname !== 'undefined' ? join(__dirname, '../..') : process.cwd();

const REQUESTS_PER_SECOND =
  /^[ \t]*Requests\/sec:[ \t]+(\d+(?:\.\d+)?)[ \t]*\r?$/m;

const factor = process.argv[2] || '10';
const useMiddleware = process.argv[3] === 'true';
const port = process.env.PORT || '3000';
const host = `http://localhost:${port}`;

const serverProcess = spawn(
  'node',
  ['--require', 'ts-node/register', 'tests/bench/server.ts'],
  {
    env: {
      ...process.env,
      TS_NODE_PROJECT: 'tsconfig.bench.json',
      FACTOR: factor,
      USE_MIDDLEWARE: String(useMiddleware),
      PORT: port
    },
    stdio: 'pipe',
    cwd: projectRoot
  }
);

let serverOutput = '';
serverProcess.stdout?.on('data', (data) => {
  serverOutput += data.toString();
});

serverProcess.stderr?.on('data', (data) => {
  console.error(data.toString());
});

async function waitForServer(maxRetries = 30, delay = 200): Promise<void> {
  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await fetch(`${host}/_health`);
      if (response.ok) {
        return;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new Error('Server failed to start');
}

async function runBenchmark(): Promise<void> {
  try {
    await waitForServer();

    const wrkPath = process.env.WRK_PATH || 'wrk';

    const wrkProcess = spawn(
      wrkPath,
      [
        `${host}/10/child/grandchild/%40`,
        '-d',
        String(config.wrk.durationSeconds),
        '-c',
        String(config.wrk.connections),
        '-t',
        String(config.wrk.threads)
      ],
      {
        stdio: ['ignore', 'pipe', 'inherit']
      }
    );

    let wrkOutput = '';
    wrkProcess.stdout?.on('data', (data) => {
      wrkOutput += data.toString();
    });

    await new Promise<void>((resolve, reject) => {
      wrkProcess.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          reject(
            new Error(
              `Could not start ${wrkPath}. Install wrk or set WRK_PATH to its executable.`,
              { cause: error }
            )
          );
        } else {
          reject(error);
        }
      });
      wrkProcess.once('close', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`wrk exited with ${signal || 'code ' + code}`));
      });
    });

    const match = REQUESTS_PER_SECOND.exec(wrkOutput);
    const rate = Number(match?.[1]);
    if (!match || !Number.isFinite(rate) || rate <= 0) {
      throw new Error('Expected a positive Requests/sec measurement from wrk');
    }
    console.log(`  ${match[1]}`);
  } finally {
    serverProcess.kill();
  }
}

runBenchmark().catch((error) => {
  console.error('Error running benchmark:', error);
  process.exitCode = 1;
});
