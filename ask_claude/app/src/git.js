// Git checkpoints of /config so any file change Claude makes can be undone.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config, log } from './config.js';

const run = promisify(execFile);

const DEFAULT_GITIGNORE = `# Created by Ask Claude. Keeps secrets, databases and churn out of checkpoints.
secrets.yaml
.storage/
.cloud/
*.db
*.db-shm
*.db-wal
*.log
*.log.*
home-assistant.log*
deps/
tts/
backups/
__pycache__/
.HA_VERSION
.ha_run.lock
.uuid
known_devices.yaml
ip_bans.yaml
esphome/.esphome/
node_modules/
`;

async function git(...args) {
  const { stdout } = await run('git', ['-C', config.configDir, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Ask Claude',
      GIT_AUTHOR_EMAIL: 'ask-claude@homeassistant.local',
      GIT_COMMITTER_NAME: 'Ask Claude',
      GIT_COMMITTER_EMAIL: 'ask-claude@homeassistant.local',
    },
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

let ready = null;
async function ensureRepo() {
  if (ready) return ready;
  ready = (async () => {
    if (!fs.existsSync(path.join(config.configDir, '.git'))) {
      log.info('initialising git in /config for checkpoints');
      await git('init', '-q');
      const gi = path.join(config.configDir, '.gitignore');
      if (!fs.existsSync(gi)) fs.writeFileSync(gi, DEFAULT_GITIGNORE);
    }
    await git('config', 'safe.directory', config.configDir).catch(() => {});
    return true;
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

/**
 * Commit whatever is in /config now. Returns the short SHA of HEAD afterwards
 * (the existing HEAD if nothing changed), or null if disabled / no commits yet.
 */
export async function checkpoint(message) {
  if (!config.gitCheckpoints) return null;
  try {
    await ensureRepo();
    await git('add', '-A');
    const status = await git('status', '--porcelain');
    if (!status) return await git('rev-parse', '--short', 'HEAD').catch(() => null);
    await git('commit', '-q', '-m', message);
    return await git('rev-parse', '--short', 'HEAD');
  } catch (err) {
    log.warn('git checkpoint failed:', err.message);
    return null;
  }
}

/** Short summary of files changed since a commit. */
export async function changedSince(sha) {
  if (!sha || !config.gitCheckpoints) return '';
  try {
    return await git('diff', '--stat', sha, 'HEAD');
  } catch {
    return '';
  }
}
