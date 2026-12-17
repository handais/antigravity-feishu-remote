import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearUserAuth,
  detectAgyBin,
  detectLocalProxy,
  getConfigDir,
  getConfigPath,
  getPluginRoot,
  loadConfig,
  loadState,
  maskProxyUrl,
  maskSecret,
  resolveOwnerOpenId,
  stripProcessProxyEnv,
  updateConfig,
  VALID_NOTIFY_MODES,
} from './lib/config.mjs';
import { expandHomePath } from './lib/io-utils.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) { positionals.push(token); continue; }
    const eqIdx = token.indexOf('=');
    let key;
    let val;
    if (eqIdx !== -1) {
      key = token.slice(2, eqIdx);
      val = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { val = next; i += 1; }
      else val = true;
    }
    if (flags[key] === undefined) flags[key] = val;
    else if (Array.isArray(flags[key])) flags[key].push(val);
    else flags[key] = [flags[key], val];
  }
  return { positionals, flags };
}

const parseBool = (val, fallback) => (
  val === undefined ? fallback : (val === true || val === 'true' || val === '1') ? true : (val === false || val === 'false' || val === '0') ? false : fallback
);

function resolveUserPath(raw) {
  return raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
}

function resolveReceiveTarget(config, flags) {
  const receiveId =
    (typeof flags['receive-id'] === 'string' && flags['receive-id'].trim()) ||
    config.notifications.defaultReceiveId ||
    config.security.allowedOpenIds?.[0] ||
    '';
  const receiveIdType =
    (typeof flags['receive-id-type'] === 'string' && flags['receive-id-type'].trim()) ||
    (/^oc_/i.test(receiveId) ? 'chat_id' : config.notifications.defaultReceiveIdType || 'open_id');
  if (!receiveId) throw new Error('No receive_id found. Bind a user first by messaging the bot, or pass --receive-id.');
  return { receiveId, receiveIdType };
}

async function createConfiguredClient(flags) {
  const config = loadConfig();
  stripProcessProxyEnv(config.feishu.proxy);
  const { createFeishuClient } = await import('./lib/feishu-api.mjs');
  return { config, client: createFeishuClient(config, { quiet: true }) };
}

async function cmdSetup(flags) {
  const { VALID_EFFORTS, VALID_MODES } = await import('./lib/agy-runner.mjs');
  let stdinSecret = '';
  if (flags['app-secret-stdin']) {
    if (process.stdin.isTTY) {
      throw new Error('--app-secret-stdin requires piped stdin (e.g. printf "%s" "$APP_SECRET" | node scripts/cli.mjs setup --app-secret-stdin)');
    }
    stdinSecret = fs.readFileSync(0, 'utf8').trim();
  }

  const saved = updateConfig((config) => {
    if (typeof flags['app-id'] === 'string') config.feishu.appId = flags['app-id'].trim();
    if (flags['app-secret-stdin']) { if (stdinSecret) config.feishu.appSecret = stdinSecret; }
    else if (typeof flags['app-secret'] === 'string') config.feishu.appSecret = flags['app-secret'].trim();
    else if (!config.feishu.appSecret && process.env.FEISHU_APP_SECRET) config.feishu.appSecret = String(process.env.FEISHU_APP_SECRET).trim();

    if (typeof flags.domain === 'string') {
      const d = flags.domain.trim().toLowerCase();
      if (d !== 'feishu' && d !== 'lark') throw new Error('--domain must be feishu or lark');
      config.feishu.domain = d;
    }
    if (typeof flags['feishu-proxy'] === 'string') config.feishu.proxy = flags['feishu-proxy'].trim();

    if (typeof flags.cwd === 'string') {
      const resolvedCwd = resolveUserPath(flags.cwd);
      if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) throw new Error(`--cwd is not an existing directory: ${resolvedCwd}`);
      config.agy.defaultCwd = resolvedCwd;
    }
    if (typeof flags.mode === 'string') {
      if (!VALID_MODES.includes(flags.mode)) throw new Error(`--mode must be one of: ${VALID_MODES.join(', ')}`);
      config.agy.defaultMode = flags.mode;
    }
    if (typeof flags.model === 'string') config.agy.defaultModel = flags.model === 'default' ? '' : flags.model.trim();
    if (typeof flags.effort === 'string') {
      const e = flags.effort.trim().toLowerCase();
      if (['default', 'auto', 'reset', ''].includes(e)) config.agy.defaultEffort = '';
      else if (!VALID_EFFORTS.includes(e)) throw new Error(`--effort must be one of: default, ${VALID_EFFORTS.join(', ')}`);
      else config.agy.defaultEffort = e;
    }
    if (typeof flags['agy-bin'] === 'string') config.agy.bin = flags['agy-bin'].trim();
    else if (!config.agy.bin) config.agy.bin = detectAgyBin();

    if (flags['no-proxy']) config.agy.proxy = '';
    else if (typeof flags.proxy === 'string') config.agy.proxy = flags.proxy.trim();
    else if (!config.agy.proxy) config.agy.proxy = detectLocalProxy();

    if (typeof flags.timeout === 'string') {
      const t = Number(flags.timeout);
      if (!Number.isFinite(t) || t < 0) throw new Error('--timeout must be a non-negative number of seconds');
      config.agy.timeoutSeconds = Math.floor(t);
    }
    if (typeof flags['max-concurrent'] === 'string') {
      const mc = Number(flags['max-concurrent']);
      if (!Number.isFinite(mc) || mc < 1 || mc > 10) throw new Error('--max-concurrent must be between 1 and 10');
      config.agy.maxConcurrentRuns = Math.floor(mc);
    }
    if (flags['allow-open-id'] !== undefined) {
      const rawList = Array.isArray(flags['allow-open-id']) ? flags['allow-open-id'] : [flags['allow-open-id']];
      const cleanIds = [...new Set(rawList.map((s) => String(s).trim()).filter(Boolean))];
      config.security.allowedOpenIds = cleanIds;
      if (cleanIds.length > 0 && flags['auto-bind'] === undefined) config.security.autoBindFirstUser = false;
      if (!config.notifications.defaultReceiveId && cleanIds[0]) {
        config.notifications.defaultReceiveId = cleanIds[0];
        config.notifications.defaultReceiveIdType = 'open_id';
      }
    }
    if (flags['auto-bind'] !== undefined) config.security.autoBindFirstUser = parseBool(flags['auto-bind'], config.security.autoBindFirstUser);
    if (typeof flags['group-policy'] === 'string') {
      if (!['mention', 'off', 'all'].includes(flags['group-policy'])) throw new Error('--group-policy must be mention, off, or all');
      config.security.groupPolicy = flags['group-policy'];
    }
    if (typeof flags['receive-id'] === 'string') config.notifications.defaultReceiveId = flags['receive-id'].trim();
    if (typeof flags['receive-id-type'] === 'string') config.notifications.defaultReceiveIdType = flags['receive-id-type'].trim();
    if (flags['stop-hook'] !== undefined) {
      const enabled = parseBool(flags['stop-hook'], config.notifications.stopHookEnabled);
      config.notifications.stopHookEnabled = enabled;
      if (!enabled) config.notifications.stopNotifyMode = 'off';
      else if (config.notifications.stopNotifyMode === 'off') config.notifications.stopNotifyMode = 'on';
    }
    if (typeof flags['notify-mode'] === 'string') {
      const m = flags['notify-mode'].trim().toLowerCase();
      if (!VALID_NOTIFY_MODES.includes(m)) throw new Error(`--notify-mode must be one of: ${VALID_NOTIFY_MODES.join(', ')}`);
      config.notifications.stopNotifyMode = m;
      config.notifications.stopHookEnabled = m !== 'off';
    }
    if (typeof flags['away-seconds'] === 'string') {
      const sec = Number(flags['away-seconds']);
      if (!Number.isFinite(sec) || sec < 10 || sec > 3600) throw new Error('--away-seconds must be between 10 and 3600');
      config.notifications.awayIdleSeconds = Math.floor(sec);
    }
    if (typeof flags['risky-approval'] === 'string') {
      const val = flags['risky-approval'].trim().toLowerCase();
      if (val !== 'on' && val !== 'off') throw new Error('--risky-approval must be on or off');
      config.security.riskyCommandApproval = val;
    }
    if (typeof flags['approval-timeout'] === 'string') {
      const sec = Number(flags['approval-timeout']);
      if (!Number.isFinite(sec) || sec < 15 || sec > 160) throw new Error('--approval-timeout must be between 15 and 160');
      config.security.approvalTimeoutSeconds = Math.floor(sec);
    }
  });
  console.log(JSON.stringify({
    ok: true, configPath: getConfigPath(),
    feishu: { appId: saved.feishu.appId, appSecret: maskSecret(saved.feishu.appSecret), domain: saved.feishu.domain, proxy: maskProxyUrl(saved.feishu.proxy || '') },
    security: saved.security, agy: { ...saved.agy, proxy: maskProxyUrl(saved.agy?.proxy || '') }, notifications: saved.notifications,
  }, null, 2));
}

async function cmdPack(flags) {
  const { execFileSync } = await import('node:child_process');
  const pluginRoot = getPluginRoot();
  const outPath = expandHomePath(typeof flags.out === 'string' ? flags.out : path.join(os.homedir(), 'Desktop', 'feishu-remote-plugin.zip'));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.rmSync(outPath, { force: true });
  const parentDir = path.dirname(pluginRoot);
  const folderName = path.basename(pluginRoot);
  const skipDirs = new Set(['node_modules', '.git', '.github', 'tests']);
  const marketing = new Set(['keynote-demo.gif', 'hero-banner.svg', 'architecture-flow.svg']);
  const sensitive = new Set(['config.json', 'state.json', 'user-auth.json']);
  const isExcluded = (name, rel) => (
    name === '.DS_Store' || name === '.env' || name.startsWith('.env.') || sensitive.has(name) ||
    rel === 'scripts/smoke-test.mjs' || name === 'credentials.json' || /^.*secret.*\.json$/i.test(name) ||
    /\.tmp\./i.test(name) || /\.(?:zip|log|pem|key|p12|pfx|p8|kdbx|db|sqlite|sqlite3)$/i.test(name) ||
    (rel.startsWith('assets/') && marketing.has(name))
  );
  if (process.platform === 'win32') {
    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-remote-pack-'));
    const stageDir = path.join(stageRoot, folderName);
    try {
      fs.cpSync(pluginRoot, stageDir, {
        recursive: true,
        filter: (src) => src === pluginRoot || (!skipDirs.has(path.basename(src)) && !isExcluded(path.basename(src), path.relative(pluginRoot, src).replace(/\\/g, '/'))),
      });
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${outPath.replace(/'/g, "''")}' -Force`], { windowsHide: true, stdio: 'pipe' });
    } finally { fs.rmSync(stageRoot, { recursive: true, force: true }); }
  } else {
    execFileSync('zip', [
      '-r', '-y', outPath, folderName, '-x',
      `${folderName}/node_modules/*`, `${folderName}/node_modules/**`, `${folderName}/.git/*`, `${folderName}/.git/**`,
      `${folderName}/.github/*`, `${folderName}/.github/**`, `${folderName}/tests/*`, `${folderName}/tests/**`,
      `${folderName}/scripts/smoke-test.mjs`,
      `${folderName}/assets/keynote-demo.gif`, `${folderName}/assets/hero-banner.svg`, `${folderName}/assets/architecture-flow.svg`,
      `${folderName}/*.zip`, '**/*.zip', '**/.env', '**/.env.*', '**/*.tmp.*',
      '**/config.json', '**/state.json', '**/user-auth.json', '**/credentials.json', '**/*secret*.json',
      '**/*.db', '**/*.sqlite', '**/*.sqlite3', '**/*.log', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.p8', '**/*.kdbx',
      '*/.DS_Store', '**/.DS_Store',
    ], { cwd: parentDir, stdio: 'pipe' });
  }
  console.log(JSON.stringify({ ok: true, archive: outPath, sizeBytes: fs.existsSync(outPath) ? fs.statSync(outPath).size : 0, configDirExcluded: getConfigDir() }, null, 2));
}

function printHelp() {
  console.log(`Usage: node scripts/cli.mjs <command> [options]

Commands:
  setup         Configure Feishu app credentials (--app-secret-stdin / FEISHU_APP_SECRET), proxy, and defaults
  auth          Authorize Feishu User OAuth for Task v2 (--status|--logout|--url|--no-browser)
  start         Start and register background daemon (launchd / systemd)
  stop          Stop background daemon
  restart       Restart background daemon
  safe-restart  Run preflight check, snapshot, and restart only if checks pass
  check         Run two-stage syntax & ESM import verification on plugin scripts
  snapshot      Create a backup snapshot after passing preflight check
  backups       List saved rollback snapshots and current plugin hash
  rollback      Restore a backup snapshot ([id|hash]) and restart if running
  check-update  Check GitHub Releases & origin commits for plugin updates
  update        Safely backup, fast-forward pull, preflight-check, and restart (--check|--no-restart)
  status        Show daemon status and masked configuration
  logs          Print recent daemon stdout/stderr logs (--lines N)
  test-send     Send a test card to the bound Feishu user (--panel|--dirs)
  send-file     Upload and send a local image or file (<path> [--as-file])
  scopes        Inspect Feishu Open Platform scope authorization status
  read-doc      Read a Feishu docx/wiki document (<url|token> [--max-chars N])
  write-doc     Create or append a Feishu docx document (--title|--doc|--file|--markdown)
  tasks         List Feishu Task v2 tasks (--filter <open|done|all> --limit N)
  task-create   Create a Feishu Task v2 task (--summary "..." [--desc "..."] [--due "..."])
  task-done     Mark a Feishu Task v2 task complete (<task_guid> [--reopen])
  desktop       Scan local CLI/Desktop conversations (--query <kw> --filter <all|cli|desktop|running> --limit N)
  handoff       Inspect or copy mobile session handoff (--list|--conv <id>|--cwd <dir>|--origin <id>|--copy cli|desktop)
  pack          Create a clean shareable plugin zip (--out path/to.zip)
`);
}

const outJson = (obj) => console.log(JSON.stringify(obj, null, 2));

const COMMANDS = {
  setup: (_p, flags) => cmdSetup(flags),
  pack: (_p, flags) => cmdPack(flags),
  start: async () => {
    const { getDaemonStatus, startDaemon } = await import('./lib/daemon-ctl.mjs');
    outJson({ ok: true, ...startDaemon(), status: getDaemonStatus() });
  },
  stop: async () => {
    const { getDaemonStatus, stopDaemon } = await import('./lib/daemon-ctl.mjs');
    outJson({ ok: true, ...stopDaemon(), status: getDaemonStatus() });
  },
  restart: async () => {
    const { getDaemonStatus, restartDaemon } = await import('./lib/daemon-ctl.mjs');
    outJson({ ok: true, ...restartDaemon(), status: getDaemonStatus() });
  },
  'safe-restart': async () => {
    const [{ createBackupSnapshot, runPreflightCheck }, { getDaemonStatus, restartDaemon }] = await Promise.all([
      import('./lib/self-ops.mjs'), import('./lib/daemon-ctl.mjs'),
    ]);
    const check = runPreflightCheck();
    if (!check.ok) { outJson({ ok: false, abortedRestart: true, check }); process.exit(1); }
    const snap = createBackupSnapshot({ reason: 'pre-restart', force: false });
    outJson({ ok: true, check, snapshot: snap.snapshot, ...restartDaemon(), status: getDaemonStatus() });
  },
  check: async () => {
    const { runPreflightCheck } = await import('./lib/self-ops.mjs');
    const check = runPreflightCheck();
    outJson(check);
    if (!check.ok) process.exit(1);
  },
  snapshot: async () => {
    const { createBackupSnapshot, runPreflightCheck } = await import('./lib/self-ops.mjs');
    const check = runPreflightCheck();
    if (!check.ok) { outJson({ ok: false, check }); process.exit(1); }
    outJson({ ok: true, check, ...createBackupSnapshot({ reason: 'cli', force: true }) });
  },
  backups: async () => {
    const { computePluginCodeHash, listBackupSnapshots } = await import('./lib/self-ops.mjs');
    outJson({ ok: true, currentHash: computePluginCodeHash(), snapshots: listBackupSnapshots() });
  },
  rollback: async (positionals) => {
    const [{ restoreBackupSnapshot }, { getDaemonStatus, restartDaemon }] = await Promise.all([
      import('./lib/self-ops.mjs'), import('./lib/daemon-ctl.mjs'),
    ]);
    const res = restoreBackupSnapshot(positionals[1] ? String(positionals[1]).trim() : '');
    if (!res.ok) { outJson({ ok: false, ...res }); process.exit(1); }
    const restarted = getDaemonStatus().running ? restartDaemon() : null;
    outJson({ ok: true, ...res, restarted: Boolean(restarted), ...(restarted ? { restart: restarted } : {}), status: getDaemonStatus() });
  },
  'check-update': async () => {
    const { checkPluginUpdateAsync } = await import('./lib/plugin-update.mjs');
    outJson({ ok: true, ...await checkPluginUpdateAsync({ config: loadConfig() }) });
  },
  update: async (_p, flags) => {
    const [{ checkPluginUpdateAsync, performSafePluginUpdateAsync }, { getDaemonStatus, restartDaemon }] = await Promise.all([
      import('./lib/plugin-update.mjs'), import('./lib/daemon-ctl.mjs'),
    ]);
    const config = loadConfig();
    if (flags.check) { outJson({ ok: true, checkOnly: true, ...await checkPluginUpdateAsync({ config }) }); return; }
    const res = await performSafePluginUpdateAsync({ config });
    if (!res.ok) { outJson(res); process.exit(1); }
    const restarted = res.updated && !flags['no-restart'] && getDaemonStatus().running ? restartDaemon() : null;
    outJson({ ...res, restarted: Boolean(restarted), ...(restarted ? { restart: restarted } : {}), status: getDaemonStatus() });
  },
  status: async () => {
    const { getDaemonStatus } = await import('./lib/daemon-ctl.mjs');
    const config = loadConfig();
    const state = loadState();
    outJson({
      configPath: getConfigPath(),
      configured: Boolean(config.feishu.appId && config.feishu.appSecret),
      feishu: { appId: config.feishu.appId, appSecret: maskSecret(config.feishu.appSecret), domain: config.feishu.domain, proxy: maskProxyUrl(config.feishu.proxy || '') },
      security: config.security, agy: { ...config.agy, proxy: maskProxyUrl(config.agy?.proxy || '') }, notifications: config.notifications,
      daemon: getDaemonStatus(), chatsCount: Object.keys(state.chats || {}).length,
    });
  },
  logs: async (_p, flags) => {
    const { readDaemonLogs } = await import('./lib/daemon-ctl.mjs');
    const lines = flags.lines ? Number(flags.lines) : 50;
    const logs = readDaemonLogs(Number.isFinite(lines) ? lines : 50);
    console.log(`=== stdout (${logs.outLog}) ===\n${logs.out || '(empty)'}\n\n=== stderr (${logs.errLog}) ===\n${logs.err || '(empty)'}`);
  },
  'test-send': async (_p, flags) => {
    const { config, client } = await createConfiguredClient(flags);
    const { receiveId, receiveIdType } = resolveReceiveTarget(config, flags);
    const { buildCard, buildControlPanelCard, buildDirsCard, sendCard } = await import('./lib/feishu-api.mjs');
    const cardType = flags.panel ? 'panel' : flags.dirs ? 'dirs' : 'test';
    let card;
    if (cardType !== 'test') {
      const state = loadState();
      const mappedChatId = state.lastP2pChatByOpenId?.[receiveId] || Object.keys(state.chats || {})[0] || '';
      const chatState = (mappedChatId && state.chats?.[mappedChatId]) || { cwd: config.agy.defaultCwd, mode: config.agy.defaultMode, model: config.agy.defaultModel, conversationId: '' };
      card = cardType === 'dirs' ? buildDirsCard({ chatState, config }) : buildControlPanelCard({ chatState, config, isRunning: false, panelActionUsage: state.panelActionUsage });
    } else {
      card = buildCard({
        title: '✅ 飞书远程控制测试通知', template: 'green',
        markdown: ['这是一条来自本机 Antigravity `feishu-remote` 插件的测试卡片。', `- **默认工作区**：\`${config.agy.defaultCwd}\``, `- **执行模式**：\`${config.agy.defaultMode}\``].join('\n'),
      });
    }
    const messageId = await sendCard(client, { receiveId, receiveIdType, card });
    outJson({ ok: true, messageId, receiveId, receiveIdType, cardType, panel: Boolean(flags.panel) });
  },
  'send-file': async (positionals, flags) => {
    const rawPath = (typeof flags.file === 'string' && flags.file.trim()) || positionals[1] || '';
    if (!rawPath) throw new Error('Usage: cli.mjs send-file <path> [--as-file] [--receive-id ID]');
    const { config, client } = await createConfiguredClient(flags);
    const { receiveId, receiveIdType } = resolveReceiveTarget(config, flags);
    const { sendLocalMedia } = await import('./lib/feishu-api.mjs');
    const sent = await sendLocalMedia(client, { receiveId, receiveIdType, filePath: resolveUserPath(rawPath), forceFile: Boolean(flags['as-file']) });
    outJson({ ok: true, receiveId, receiveIdType, ...sent });
  },
  scopes: async () => {
    const [{ client }, { queryAppScopes }] = await Promise.all([createConfiguredClient({}), import('./lib/feishu-docs.mjs')]);
    const res = await queryAppScopes(client);
    outJson({ ok: true, totalCount: res.scopes.length, grantedCount: res.granted.length, pendingCount: res.pending.length, granted: res.granted, pending: res.pending });
  },
  'read-doc': async (positionals, flags) => {
    const target = (typeof flags.doc === 'string' && flags.doc.trim()) || positionals[1] || '';
    if (!target) throw new Error('Usage: cli.mjs read-doc <url|token> [--max-chars N]');
    const [{ config, client }, { readFeishuDoc }] = await Promise.all([createConfiguredClient(flags), import('./lib/feishu-docs.mjs')]);
    const maxChars = flags['max-chars'] ? Number(flags['max-chars']) : 24000;
    outJson({ ok: true, ...await readFeishuDoc(client, target, { maxChars: Number.isFinite(maxChars) ? maxChars : 24000, domain: config.feishu.domain }) });
  },
  'write-doc': async (_p, flags) => {
    const rawFile = typeof flags.file === 'string' ? flags.file.trim() : '';
    const markdown = rawFile ? fs.readFileSync(resolveUserPath(rawFile), 'utf8') : (typeof flags.markdown === 'string' ? flags.markdown : '');
    if (!markdown.trim()) throw new Error('Usage: cli.mjs write-doc [--title "..."] [--doc <url|token>] (--file <path> | --markdown "...")');
    const [{ config, client }, { writeFeishuDoc }] = await Promise.all([createConfiguredClient(flags), import('./lib/feishu-docs.mjs')]);
    const grantOpenId = resolveOwnerOpenId(config, typeof flags['grant-open-id'] === 'string' ? flags['grant-open-id'].trim() : '');
    outJson({
      ok: true,
      ...await writeFeishuDoc(client, {
        title: typeof flags.title === 'string' ? flags.title.trim() : '', markdown,
        documentId: typeof flags.doc === 'string' ? flags.doc.trim() : '', grantOpenId, domain: config.feishu.domain,
      }),
    });
  },
  auth: async (_p, flags) => {
    const { buildOAuthAuthorizeUrl, exchangeOAuthCode, getUserAuthStatus, runInteractiveOAuthFlow } = await import('./lib/feishu-tasks.mjs');
    const config = loadConfig();
    if (flags.status) { outJson({ ok: true, userAuth: getUserAuthStatus() }); return; }
    if (flags.logout) { clearUserAuth(); outJson({ ok: true, loggedOut: true, userAuth: getUserAuthStatus() }); return; }
    if (typeof flags.code === 'string' && flags.code.trim()) {
      const redirectUri = typeof flags['redirect-uri'] === 'string' && flags['redirect-uri'].trim() ? flags['redirect-uri'].trim() : undefined;
      outJson({ ok: true, userAuth: await exchangeOAuthCode(config, { code: flags.code.trim(), redirectUri }) });
      return;
    }
    if (flags.url) { outJson({ ok: true, authorizeUrl: buildOAuthAuthorizeUrl({ appId: config?.feishu?.appId, domain: config?.feishu?.domain }) }); return; }
    const result = await runInteractiveOAuthFlow(config, {
      port: flags.port ? Number(flags.port) : undefined,
      timeoutSeconds: flags.timeout ? Number(flags.timeout) : 180,
      openBrowser: !flags['no-browser'],
    });
    outJson({ ok: true, redirectUri: result.redirectUri, userAuth: result.auth });
  },
  tasks: async (_p, flags) => {
    const { listFeishuTasks } = await import('./lib/feishu-tasks.mjs');
    outJson({ ok: true, ...await listFeishuTasks(loadConfig(), { filter: String(flags.filter || 'open').trim(), pageSize: flags.limit ? Number(flags.limit) : 50 }) });
  },
  'task-create': async (positionals, flags) => {
    const summary = (typeof flags.summary === 'string' && flags.summary.trim()) || positionals[1] || '';
    if (!summary) throw new Error('Usage: cli.mjs task-create --summary "..." [--desc "..."] [--due "YYYY-MM-DD"] [--tasklist GUID]');
    const { createFeishuTask } = await import('./lib/feishu-tasks.mjs');
    const config = loadConfig();
    outJson({
      ok: true,
      task: await createFeishuTask(config, {
        summary, description: typeof flags.desc === 'string' ? flags.desc : '', due: typeof flags.due === 'string' ? flags.due : '',
        tasklistGuid: typeof flags.tasklist === 'string' ? flags.tasklist : '', assigneeOpenId: resolveOwnerOpenId(config),
      }),
    });
  },
  'task-done': async (positionals, flags) => {
    const guid = (typeof flags.guid === 'string' && flags.guid.trim()) || positionals[1] || '';
    if (!guid) throw new Error('Usage: cli.mjs task-done <task_guid> [--reopen]');
    const { setFeishuTaskCompleted } = await import('./lib/feishu-tasks.mjs');
    outJson({ ok: true, task: await setFeishuTaskCompleted(loadConfig(), guid, !flags.reopen) });
  },
  desktop: async (_p, flags) => {
    const { listDesktopSessions } = await import('./lib/desktop-sessions.mjs');
    const query = String(flags.query || flags.q || '').trim();
    const filter = String(flags.filter || 'all').trim();
    const sessions = listDesktopSessions({ query, filter, limit: Number(flags.limit || 10) });
    outJson({ ok: true, query, filter, count: sessions.length, sessions });
  },
  handoff: async (positionals, flags) => {
    const { copyToSystemClipboard, listMobileSessions, readMobileSession, writeHandoffSnapshot } = await import('./lib/mobile-handoff.mjs');
    const cwd = typeof flags.cwd === 'string' ? flags.cwd.trim() : '';
    const originDesktopId = typeof flags.origin === 'string' ? flags.origin.trim() : '';
    const conversationId = (typeof flags.conv === 'string' && flags.conv.trim()) || positionals[1] || '';
    if (flags.list) {
      const sessions = listMobileSessions({ cwd, originDesktopId, limit: flags.limit ? Number(flags.limit) : 10 });
      outJson({ ok: true, count: sessions.length, sessions });
      return;
    }
    const session = readMobileSession({ conversationId, cwd, originDesktopId });
    if (!session.found) { outJson({ ok: false, error: session.error }); process.exitCode = 1; return; }
    const snap = writeHandoffSnapshot(session);
    let clipboard = null;
    if (typeof flags.copy === 'string' || flags.copy === true) {
      const mode = String(flags.copy).toLowerCase() === 'desktop' ? 'desktop' : 'cli';
      clipboard = { target: mode, ...copyToSystemClipboard(mode === 'desktop' ? session.desktopHandoffPrompt : session.cliResumeCommand) };
    }
    outJson({ ok: true, ...session, snapshotPath: snap.latestPath, clipboard });
  },
};

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const sub = positionals[0] || 'help';
  if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1' && !flags.force && ['stop', 'restart', 'safe-restart', 'rollback', 'update'].includes(sub)) {
    console.error(JSON.stringify({
      ok: false, blocked: true,
      error: `Refused to run \`cli.mjs ${sub}\` from inside a bridge-spawned child session. Ask the user to run \`/reload\` in Feishu, or pass --force outside child contexts.`,
    }, null, 2));
    process.exit(1);
  }
  if (sub === 'help' || flags.help || flags.h) { printHelp(); return; }
  const handler = COMMANDS[sub];
  if (!handler) {
    console.error(`Unknown command: ${sub}`);
    printHelp();
    process.exit(1);
  }
  await handler(positionals, flags);
}

main().catch((err) => {
  console.error(`Error: ${err.message || err}`);
  process.exit(1);
});
