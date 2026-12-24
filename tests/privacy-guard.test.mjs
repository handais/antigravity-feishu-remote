import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist']);
const SKIP_FILES = new Set(['package-lock.json']);
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.svg', '.ico', '.pdf', '.db', '.pyc']);

const PLACEHOLDER_HOME_NAMES = new Set([
  'test', 'demo', 'user', 'username', 'yourname', 'you', 'me', 'name',
  'alice', 'bob', 'example', 'foo', 'bar', 'myuser', 'runner', 'runneradmin',
  'ubuntu', 'admin', 'administrator', 'xxx', 'dev', 'ci', 'user1', 'u',
]);

const HOME_PATTERNS = [
  new RegExp('/' + 'Users/([A-Za-z0-9._-]+)', 'g'),
  new RegExp('/' + 'home/([A-Za-z0-9._-]+)', 'g'),
  new RegExp('C:\\\\' + 'Users\\\\([A-Za-z0-9._-]+)', 'gi'),
];

const SECRET_RULES = [
  { name: 'secret-token', re: new RegExp('\\b(?:' + 'ghp_[A-Za-z0-9]{20,}|github_' + 'pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\\b', 'g') },
  { name: 'private-key', re: new RegExp('BEGIN [A-Z ]*' + 'PRIVATE KEY') },
  { name: 'feishu-hex-id', re: new RegExp('\\b(?:' + 'cli_[0-9a-f]{12,}|' + 'ou_[0-9a-f]{16,}|' + 'oc_[0-9a-f]{16,}|' + 'om_[0-9a-f]{16,})\\b', 'g') },
  { name: 'work-env-leak', re: new RegExp('\\b(?:' + 'et' + 'x|' + 'turbo' + 'x|' + 'ex' + 'ceed\\s+turbo' + 'x|' + 'fs' + 'db|' + 'sim' + 'wave)\\b', 'i') },
];

const FORBIDDEN_RUNTIME_FILES = ['config.json', 'state.json', 'user-auth.json', '.env', '.env.local'];

function walkTextFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTextFiles(full, out);
    } else if (entry.isFile() && !SKIP_FILES.has(entry.name) && !BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

test('Privacy & Credential Guard: repo contains no personal home paths, real IDs, or secret tokens', () => {
  let localUser = '';
  try { localUser = os.userInfo().username.toLowerCase(); } catch { /* ignore */ }
  const findings = [];

  for (const dir of [REPO_ROOT, path.join(REPO_ROOT, 'scripts')]) {
    for (const fn of FORBIDDEN_RUNTIME_FILES) {
      const target = path.join(dir, fn);
      if (fs.existsSync(target)) findings.push(`${path.relative(REPO_ROOT, target)}: forbidden runtime/secret file present inside repository`);
    }
  }

  for (const filePath of walkTextFiles(REPO_ROOT)) {
    const rel = path.relative(REPO_ROOT, filePath);
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const re of HOME_PATTERNS) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line)) !== null) {
          const user = String(m[1] || '').toLowerCase();
          if (!PLACEHOLDER_HOME_NAMES.has(user) || (localUser && !PLACEHOLDER_HOME_NAMES.has(localUser) && user === localUser)) {
            findings.push(`${rel}:${i + 1} [home-path] ${m[0]}`);
          }
        }
      }
      for (const rule of SECRET_RULES) {
        rule.re.lastIndex = 0;
        if (rule.re.test(line)) findings.push(`${rel}:${i + 1} [${rule.name}]`);
      }
    }
  }

  assert.deepEqual(findings, [], `Privacy/credential leaks detected:\n${findings.join('\n')}`);
});

test('MCP Tool Name Budget Guard: mcp_<plugin>_<server>_<tool> <= 64 chars', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  const mcpSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs'), 'utf8');
  const toolNames = [...mcpSrc.matchAll(/\{\s*name:\s*'([a-z0-9_]+)'/g)].map((m) => m[1]);
  assert.ok(toolNames.length >= 12, `Expected >= 12 MCP tools, found ${toolNames.length}`);
  for (const serverName of Object.keys(mcpCfg.mcpServers || {})) {
    for (const toolName of toolNames) {
      const fullName = `mcp_${manifest.name}_${serverName}_${toolName}`;
      assert.ok(fullName.length <= 64, `MCP tool identifier exceeds 64 chars (${fullName.length}): ${fullName}`);
    }
  }
});
