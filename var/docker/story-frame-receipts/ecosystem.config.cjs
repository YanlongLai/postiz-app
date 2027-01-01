// Explicit package start scripts preserve dotenv/runtime behavior without root pm2.
const role = process.env.POSTIZ_PROCESS_ROLE || 'all';
if (!['all', 'web', 'orchestrator'].includes(role)) {
  throw new Error('POSTIZ_PROCESS_ROLE must be all, web or orchestrator');
}
const names = role === 'orchestrator'
  ? ['orchestrator']
  : role === 'web' ? ['backend', 'frontend'] : ['backend', 'frontend', 'orchestrator'];
// The orchestrator finishes its running activities when it is stopped
// (apps/orchestrator/src/drain.ts). PM2 waits for the process it started, and
// pnpm does not wait for its child: start the same command without pnpm. The
// Pod's terminationGracePeriodSeconds must be longer than killAfter.
const drainSeconds = Number(process.env.POSTIZ_DRAIN_SECONDS) || 200;
const killAfter = (drainSeconds + 15) * 1000;
const orchestrator = {
  name: 'orchestrator',
  cwd: '/app/apps/orchestrator',
  script: '/app/node_modules/.bin/dotenv',
  interpreter: 'none',
  args: ['-e', '../../.env', '--', 'node', '--experimental-require-module', './dist/apps/orchestrator/src/main.js'],
  instances: 1,
  exec_mode: 'fork',
  autorestart: true,
  kill_timeout: killAfter,
};
module.exports = {
  apps: names.map((name) => name === 'orchestrator' ? orchestrator : ({
    name,
    cwd: '/app',
    script: '/usr/local/bin/pnpm',
    interpreter: 'none',
    args: ['--filter', `./apps/${name}`, 'run', 'start'],
    instances: 1,
    exec_mode: 'fork',
    autorestart: true,
  })),
};
