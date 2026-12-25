function parseArgs(argv) {
  const positionals = [], flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i]; if (!t.startsWith('--')) { positionals.push(t); continue; }
    const eq = t.indexOf('='); let k, v;
    if (eq !== -1) { k = t.slice(2, eq); v = t.slice(eq + 1); }
    else { k = t.slice(2); const nx = argv[i + 1]; if (nx !== undefined && !nx.startsWith('--')) { v = nx; i += 1; } else v = true; }
    flags[k] = flags[k] === undefined ? v : Array.isArray(flags[k]) ? [...flags[k], v] : [flags[k], v];
  }
  return { positionals, flags };
}

const HELP_TEXT = `Usage: node scripts/cli.mjs <command> [options]\n\nCommands:\n  setup         Configure Feishu app credentials (--app-secret-stdin / FEISHU_APP_SECRET), proxy, and defaults\n  auth          Authorize Feishu User OAuth for Task v2 (--status|--logout|--url|--no-browser)\n  start|stop|restart|safe-restart  Manage background daemon (launchd / systemd)\n  check|snapshot|backups|rollback  Preflight check, backup snapshots & rollback\n  check-update|update              Check & safely apply plugin updates (--check|--no-restart)\n  status|logs                      Show daemon status, masked config, or logs (--lines N)\n  test-send|send-file|scopes       Test cards (--panel|--dirs), upload files (<path> [--as-file]), or inspect scopes\n  read-doc|write-doc               Read or create/append Feishu docx/wiki documents\n  tasks|task-create|task-done      Manage Feishu Task v2 tasks\n  desktop|handoff|pack             Scan local sessions, copy handoff, or build shareable plugin zip (--out path.zip)`;

const { positionals, flags } = parseArgs(process.argv.slice(2));
const sub = positionals[0] || 'help';
if (sub === 'help' || flags.help || flags.h) { console.log(HELP_TEXT); process.exit(0); }
if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1' && !flags.force && ['stop', 'restart', 'safe-restart', 'rollback', 'update'].includes(sub)) {
  console.error(JSON.stringify({ ok: false, blocked: true, error: `Refused to run \`cli.mjs ${sub}\` from inside a bridge-spawned child session. Ask the user to run \`/reload\` in Feishu, or pass --force outside child contexts.` }, null, 2));
  process.exit(1);
}

const [{ default: fs }, { default: os }, { default: path }, { clearUserAuth, detectAgyBin, detectLocalProxy, getConfigDir, getConfigPath, getPluginRoot, loadConfig, loadState, maskProxyUrl, maskSecret, resolveOwnerOpenId, stripProcessProxyEnv, updateConfig, VALID_NOTIFY_MODES }, { expandHomePath }] = await Promise.all([
  import('node:fs'), import('node:os'), import('node:path'), import('./lib/config.mjs'), import('./lib/io-utils.mjs'),
]);
const parseBool = (v, fb) => (v === undefined ? fb : (v === true || v === 'true' || v === '1') ? true : (v === false || v === 'false' || v === '0') ? false : fb);
const outJson = (obj) => console.log(JSON.stringify(obj, null, 2));
const maskedView = (c) => ({ feishu: { appId: c.feishu.appId, appSecret: maskSecret(c.feishu.appSecret), domain: c.feishu.domain, proxy: maskProxyUrl(c.feishu.proxy || '') }, security: c.security, agy: { ...c.agy, proxy: maskProxyUrl(c.agy?.proxy || '') }, notifications: c.notifications });

function resolveReceiveTarget(config, f) {
  const receiveId = (typeof f['receive-id'] === 'string' && f['receive-id'].trim()) || config.notifications.defaultReceiveId || config.security.allowedOpenIds?.[0] || '';
  const receiveIdType = (typeof f['receive-id-type'] === 'string' && f['receive-id-type'].trim()) || (/^oc_/i.test(receiveId) ? 'chat_id' : config.notifications.defaultReceiveIdType || 'open_id');
  if (!receiveId) throw new Error('No receive_id found. Bind a user first by messaging the bot, or pass --receive-id.');
  return { receiveId, receiveIdType };
}
async function createConfiguredClient() { const config = loadConfig(); stripProcessProxyEnv(config.feishu.proxy); return { config, client: (await import('./lib/feishu-api.mjs')).createFeishuClient(config, { quiet: true }) }; }

async function cmdSetup(f) {
  const { VALID_EFFORTS, VALID_MODES } = await import('./lib/agy-runner.mjs');
  let stdinSecret = '';
  if (f['app-secret-stdin']) { if (process.stdin.isTTY) throw new Error('--app-secret-stdin requires piped stdin'); stdinSecret = fs.readFileSync(0, 'utf8').trim(); }
  const intRange = (raw, min, max, msg) => { const n = Number(raw); if (!Number.isFinite(n) || n < min || n > max) throw new Error(msg); return Math.floor(n); };
  const saved = updateConfig((c) => {
    if (typeof f['app-id'] === 'string') c.feishu.appId = f['app-id'].trim();
    if (f['app-secret-stdin']) { if (stdinSecret) c.feishu.appSecret = stdinSecret; }
    else if (typeof f['app-secret'] === 'string') c.feishu.appSecret = f['app-secret'].trim();
    else if (!c.feishu.appSecret && process.env.FEISHU_APP_SECRET) c.feishu.appSecret = String(process.env.FEISHU_APP_SECRET).trim();
    if (typeof f.domain === 'string') { const d = f.domain.trim().toLowerCase(); if (d !== 'feishu' && d !== 'lark') throw new Error('--domain must be feishu or lark'); c.feishu.domain = d; }
    if (typeof f['feishu-proxy'] === 'string') c.feishu.proxy = f['feishu-proxy'].trim();
    if (typeof f.cwd === 'string') { const dir = expandHomePath(f.cwd); if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`--cwd is not an existing directory: ${dir}`); c.agy.defaultCwd = dir; }
    if (typeof f.mode === 'string') { if (!VALID_MODES.includes(f.mode)) throw new Error(`--mode must be one of: ${VALID_MODES.join(', ')}`); c.agy.defaultMode = f.mode; }
    if (typeof f.model === 'string') c.agy.defaultModel = f.model === 'default' ? '' : f.model.trim();
    if (typeof f.effort === 'string') { const e = f.effort.trim().toLowerCase(); if (['default', 'auto', 'reset', ''].includes(e)) c.agy.defaultEffort = ''; else if (!VALID_EFFORTS.includes(e)) throw new Error(`--effort must be one of: default, ${VALID_EFFORTS.join(', ')}`); else c.agy.defaultEffort = e; }
    if (typeof f['agy-bin'] === 'string') c.agy.bin = f['agy-bin'].trim(); else if (!c.agy.bin) c.agy.bin = detectAgyBin();
    if (f['no-proxy']) c.agy.proxy = ''; else if (typeof f.proxy === 'string') c.agy.proxy = f.proxy.trim(); else if (!c.agy.proxy) c.agy.proxy = detectLocalProxy();
    if (typeof f.timeout === 'string') c.agy.timeoutSeconds = intRange(f.timeout, 0, Number.MAX_SAFE_INTEGER, '--timeout must be a non-negative number of seconds');
    if (typeof f['max-concurrent'] === 'string') c.agy.maxConcurrentRuns = intRange(f['max-concurrent'], 1, 10, '--max-concurrent must be between 1 and 10');
    if (f['allow-open-id'] !== undefined) {
      const ids = [...new Set((Array.isArray(f['allow-open-id']) ? f['allow-open-id'] : [f['allow-open-id']]).map((s) => String(s).trim()).filter(Boolean))];
      c.security.allowedOpenIds = ids; if (ids.length && f['auto-bind'] === undefined) c.security.autoBindFirstUser = false;
      if (!c.notifications.defaultReceiveId && ids[0]) { c.notifications.defaultReceiveId = ids[0]; c.notifications.defaultReceiveIdType = 'open_id'; }
    }
    if (f['auto-bind'] !== undefined) c.security.autoBindFirstUser = parseBool(f['auto-bind'], c.security.autoBindFirstUser);
    if (typeof f['group-policy'] === 'string') { if (!['mention', 'off', 'all'].includes(f['group-policy'])) throw new Error('--group-policy must be mention, off, or all'); c.security.groupPolicy = f['group-policy']; }
    if (typeof f['receive-id'] === 'string') c.notifications.defaultReceiveId = f['receive-id'].trim();
    if (typeof f['receive-id-type'] === 'string') c.notifications.defaultReceiveIdType = f['receive-id-type'].trim();
    if (f['stop-hook'] !== undefined) { const en = parseBool(f['stop-hook'], c.notifications.stopHookEnabled); c.notifications.stopHookEnabled = en; if (!en) c.notifications.stopNotifyMode = 'off'; else if (c.notifications.stopNotifyMode === 'off') c.notifications.stopNotifyMode = 'on'; }
    if (typeof f['notify-mode'] === 'string') { const m = f['notify-mode'].trim().toLowerCase(); if (!VALID_NOTIFY_MODES.includes(m)) throw new Error(`--notify-mode must be one of: ${VALID_NOTIFY_MODES.join(', ')}`); c.notifications.stopNotifyMode = m; c.notifications.stopHookEnabled = m !== 'off'; }
    if (typeof f['away-seconds'] === 'string') c.notifications.awayIdleSeconds = intRange(f['away-seconds'], 10, 3600, '--away-seconds must be between 10 and 3600');
    if (typeof f['risky-approval'] === 'string') { const v = f['risky-approval'].trim().toLowerCase(); if (v !== 'on' && v !== 'off') throw new Error('--risky-approval must be on or off'); c.security.riskyCommandApproval = v; }
    if (typeof f['approval-timeout'] === 'string') c.security.approvalTimeoutSeconds = intRange(f['approval-timeout'], 15, 160, '--approval-timeout must be between 15 and 160');
  });
  outJson({ ok: true, configPath: getConfigPath(), ...maskedView(saved) });
}

async function cmdPack(f) {
  const { execFileSync } = await import('node:child_process');
  const root = getPluginRoot(), outPath = expandHomePath(typeof f.out === 'string' ? f.out : path.join(os.homedir(), 'Desktop', 'feishu-remote-plugin.zip')), folder = path.basename(root);
  fs.mkdirSync(path.dirname(outPath), { recursive: true }); fs.rmSync(outPath, { force: true });
  if (process.platform === 'win32') {
    const skip = new Set(['node_modules', '.git', '.github', 'tests']), mkt = new Set(['keynote-demo.gif', 'hero-banner.svg', 'architecture-flow.svg']), sens = new Set(['config.json', 'state.json', 'user-auth.json', 'credentials.json']);
    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-remote-pack-')), stageDir = path.join(stageRoot, folder);
    try {
      fs.cpSync(root, stageDir, { recursive: true, filter: (s) => s === root || (() => { const n = path.basename(s), r = path.relative(root, s).replace(/\\/g, '/'); return !skip.has(n) && n !== '.DS_Store' && n !== '.env' && !n.startsWith('.env.') && !sens.has(n) && r !== 'scripts/smoke-test.mjs' && !/secret.*\.json$/i.test(n) && !/\.tmp\./i.test(n) && !/\.(?:zip|log|pem|key|p12|pfx|p8|kdbx|db|sqlite|sqlite3)$/i.test(n) && !(r.startsWith('assets/') && mkt.has(n)); })() });
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${outPath.replace(/'/g, "''")}' -Force`], { windowsHide: true, stdio: 'pipe' });
    } finally { fs.rmSync(stageRoot, { recursive: true, force: true }); }
  } else {
    execFileSync('zip', ['-r', '-y', outPath, folder, '-x', `${folder}/node_modules/*`, `${folder}/node_modules/**`, `${folder}/.git/*`, `${folder}/.git/**`, `${folder}/.github/*`, `${folder}/.github/**`, `${folder}/tests/*`, `${folder}/tests/**`, `${folder}/scripts/smoke-test.mjs`, `${folder}/assets/keynote-demo.gif`, `${folder}/assets/hero-banner.svg`, `${folder}/assets/architecture-flow.svg`, `${folder}/*.zip`, '**/*.zip', '**/.env', '**/.env.*', '**/*.tmp.*', '**/config.json', '**/state.json', '**/user-auth.json', '**/credentials.json', '**/*secret*.json', '**/*.db', '**/*.sqlite', '**/*.sqlite3', '**/*.log', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.p8', '**/*.kdbx', '*/.DS_Store', '**/.DS_Store'], { cwd: path.dirname(root), stdio: 'pipe' });
  }
  outJson({ ok: true, archive: outPath, sizeBytes: fs.existsSync(outPath) ? fs.statSync(outPath).size : 0, configDirExcluded: getConfigDir() });
}

const daemonOp = (op) => async () => { const m = await import('./lib/daemon-ctl.mjs'); outJson({ ok: true, ...m[op](), status: m.getDaemonStatus() }); };
const COMMANDS = {
  setup: (_p, f) => cmdSetup(f), pack: (_p, f) => cmdPack(f), start: daemonOp('startDaemon'), stop: daemonOp('stopDaemon'), restart: daemonOp('restartDaemon'),
  'safe-restart': async () => { const [{ createBackupSnapshot, runPreflightCheck }, { getDaemonStatus, restartDaemon }] = await Promise.all([import('./lib/self-ops.mjs'), import('./lib/daemon-ctl.mjs')]); const check = runPreflightCheck(); if (!check.ok) { outJson({ ok: false, abortedRestart: true, check }); process.exit(1); } outJson({ ok: true, check, snapshot: createBackupSnapshot({ reason: 'pre-restart', force: false }).snapshot, ...restartDaemon(), status: getDaemonStatus() }); },
  check: async () => { const c = (await import('./lib/self-ops.mjs')).runPreflightCheck(); outJson(c); if (!c.ok) process.exit(1); },
  snapshot: async () => { const { createBackupSnapshot, runPreflightCheck } = await import('./lib/self-ops.mjs'), c = runPreflightCheck(); if (!c.ok) { outJson({ ok: false, check: c }); process.exit(1); } outJson({ ok: true, check: c, ...createBackupSnapshot({ reason: 'cli', force: true }) }); },
  backups: async () => { const { computePluginCodeHash, listBackupSnapshots } = await import('./lib/self-ops.mjs'); outJson({ ok: true, currentHash: computePluginCodeHash(), snapshots: listBackupSnapshots() }); },
  rollback: async (p) => { const [{ restoreBackupSnapshot }, { getDaemonStatus, restartDaemon }] = await Promise.all([import('./lib/self-ops.mjs'), import('./lib/daemon-ctl.mjs')]); const res = restoreBackupSnapshot(p[1] ? String(p[1]).trim() : ''); if (!res.ok) { outJson({ ok: false, ...res }); process.exit(1); } const r = getDaemonStatus().running ? restartDaemon() : null; outJson({ ok: true, ...res, restarted: Boolean(r), ...(r ? { restart: r } : {}), status: getDaemonStatus() }); },
  'check-update': async () => outJson({ ok: true, ...await (await import('./lib/plugin-update.mjs')).checkPluginUpdateAsync({ config: loadConfig() }) }),
  update: async (_p, f) => {
    const [{ checkPluginUpdateAsync, performSafePluginUpdateAsync }, { getDaemonStatus, restartDaemon }] = await Promise.all([import('./lib/plugin-update.mjs'), import('./lib/daemon-ctl.mjs')]), config = loadConfig();
    if (f.check) return outJson({ ok: true, checkOnly: true, ...await checkPluginUpdateAsync({ config }) });
    const res = await performSafePluginUpdateAsync({ config }); if (!res.ok) { outJson(res); process.exit(1); }
    const r = res.updated && !f['no-restart'] && getDaemonStatus().running ? restartDaemon() : null;
    outJson({ ...res, restarted: Boolean(r), ...(r ? { restart: r } : {}), status: getDaemonStatus() });
  },
  status: async () => { const { getDaemonStatus } = await import('./lib/daemon-ctl.mjs'), c = loadConfig(), s = loadState(); outJson({ configPath: getConfigPath(), configured: Boolean(c.feishu.appId && c.feishu.appSecret), ...maskedView(c), daemon: getDaemonStatus(), chatsCount: Object.keys(s.chats || {}).length }); },
  logs: async (_p, f) => { const n = Number(f.lines), l = (await import('./lib/daemon-ctl.mjs')).readDaemonLogs(Number.isFinite(n) && n > 0 ? n : 50); console.log(`=== stdout (${l.outLog}) ===\n${l.out || '(empty)'}\n\n=== stderr (${l.errLog}) ===\n${l.err || '(empty)'}`); },
  'test-send': async (_p, f) => {
    const { config, client } = await createConfiguredClient(), { receiveId, receiveIdType } = resolveReceiveTarget(config, f), { buildCard, buildControlPanelCard, buildDirsCard, sendCard } = await import('./lib/feishu-api.mjs');
    const cardType = f.panel ? 'panel' : f.dirs ? 'dirs' : 'test';
    const card = cardType === 'test' ? buildCard({ title: '✅ 飞书远程控制测试通知', template: 'green', markdown: `这是一条来自本机 Antigravity \`feishu-remote\` 插件的测试卡片。\n- **默认工作区**：\`${config.agy.defaultCwd}\`\n- **执行模式**：\`${config.agy.defaultMode}\`` })
      : (() => { const s = loadState(), cid = s.lastP2pChatByOpenId?.[receiveId] || Object.keys(s.chats || {})[0] || '', cs = (cid && s.chats?.[cid]) || { cwd: config.agy.defaultCwd, mode: config.agy.defaultMode, model: config.agy.defaultModel, conversationId: '' }; return cardType === 'dirs' ? buildDirsCard({ chatState: cs, config }) : buildControlPanelCard({ chatState: cs, config, isRunning: false, panelActionUsage: s.panelActionUsage }); })();
    outJson({ ok: true, messageId: await sendCard(client, { receiveId, receiveIdType, card }), receiveId, receiveIdType, cardType, panel: Boolean(f.panel) });
  },
  'send-file': async (p, f) => { const raw = (typeof f.file === 'string' && f.file.trim()) || p[1] || ''; if (!raw) throw new Error('Usage: cli.mjs send-file <path> [--as-file] [--receive-id ID]'); const { config, client } = await createConfiguredClient(), { receiveId, receiveIdType } = resolveReceiveTarget(config, f); outJson({ ok: true, receiveId, receiveIdType, ...await (await import('./lib/feishu-api.mjs')).sendLocalMedia(client, { receiveId, receiveIdType, filePath: expandHomePath(raw), forceFile: Boolean(f['as-file']) }) }); },
  scopes: async () => { const [{ client }, { queryAppScopes }] = await Promise.all([createConfiguredClient(), import('./lib/feishu-docs.mjs')]), r = await queryAppScopes(client); outJson({ ok: true, totalCount: r.scopes.length, grantedCount: r.granted.length, pendingCount: r.pending.length, granted: r.granted, pending: r.pending }); },
  'read-doc': async (p, f) => { const target = (typeof f.doc === 'string' && f.doc.trim()) || p[1] || ''; if (!target) throw new Error('Usage: cli.mjs read-doc <url|token> [--max-chars N]'); const [{ config, client }, { readFeishuDoc }] = await Promise.all([createConfiguredClient(), import('./lib/feishu-docs.mjs')]), mc = Number(f['max-chars']); outJson({ ok: true, ...await readFeishuDoc(client, target, { maxChars: Number.isFinite(mc) && mc > 0 ? mc : 24000, domain: config.feishu.domain }) }); },
  'write-doc': async (_p, f) => { const rf = typeof f.file === 'string' ? f.file.trim() : '', md = rf ? fs.readFileSync(expandHomePath(rf), 'utf8') : (typeof f.markdown === 'string' ? f.markdown : ''); if (!md.trim()) throw new Error('Usage: cli.mjs write-doc [--title "..."] [--doc <url|token>] (--file <path> | --markdown "...")'); const [{ config, client }, { writeFeishuDoc }] = await Promise.all([createConfiguredClient(), import('./lib/feishu-docs.mjs')]); outJson({ ok: true, ...await writeFeishuDoc(client, { title: typeof f.title === 'string' ? f.title.trim() : '', markdown: md, documentId: typeof f.doc === 'string' ? f.doc.trim() : '', grantOpenId: resolveOwnerOpenId(config, typeof f['grant-open-id'] === 'string' ? f['grant-open-id'].trim() : ''), domain: config.feishu.domain }) }); },
  auth: async (_p, f) => {
    const { buildOAuthAuthorizeUrl, exchangeOAuthCode, getUserAuthStatus, runInteractiveOAuthFlow } = await import('./lib/feishu-tasks.mjs'), config = loadConfig();
    if (f.status) return outJson({ ok: true, userAuth: getUserAuthStatus() });
    if (f.logout) { clearUserAuth(); return outJson({ ok: true, loggedOut: true, userAuth: getUserAuthStatus() }); }
    if (typeof f.code === 'string' && f.code.trim()) return outJson({ ok: true, userAuth: await exchangeOAuthCode(config, { code: f.code.trim(), redirectUri: typeof f['redirect-uri'] === 'string' && f['redirect-uri'].trim() ? f['redirect-uri'].trim() : undefined }) });
    if (f.url) return outJson({ ok: true, authorizeUrl: buildOAuthAuthorizeUrl({ appId: config?.feishu?.appId, domain: config?.feishu?.domain }) });
    const r = await runInteractiveOAuthFlow(config, { port: f.port ? Number(f.port) : undefined, timeoutSeconds: f.timeout ? Number(f.timeout) : 180, openBrowser: !f['no-browser'] });
    outJson({ ok: true, redirectUri: r.redirectUri, userAuth: r.auth });
  },
  tasks: async (_p, f) => outJson({ ok: true, ...await (await import('./lib/feishu-tasks.mjs')).listFeishuTasks(loadConfig(), { filter: String(f.filter || 'open').trim(), pageSize: f.limit ? Number(f.limit) : 50 }) }),
  'task-create': async (p, f) => { const summary = (typeof f.summary === 'string' && f.summary.trim()) || p[1] || ''; if (!summary) throw new Error('Usage: cli.mjs task-create --summary "..." [--desc "..."] [--due "YYYY-MM-DD"] [--tasklist GUID]'); const config = loadConfig(); outJson({ ok: true, task: await (await import('./lib/feishu-tasks.mjs')).createFeishuTask(config, { summary, description: typeof f.desc === 'string' ? f.desc : '', due: typeof f.due === 'string' ? f.due : '', tasklistGuid: typeof f.tasklist === 'string' ? f.tasklist : '', assigneeOpenId: resolveOwnerOpenId(config) }) }); },
  'task-done': async (p, f) => { const guid = (typeof f.guid === 'string' && f.guid.trim()) || p[1] || ''; if (!guid) throw new Error('Usage: cli.mjs task-done <task_guid> [--reopen]'); outJson({ ok: true, task: await (await import('./lib/feishu-tasks.mjs')).setFeishuTaskCompleted(loadConfig(), guid, !f.reopen) }); },
  desktop: async (_p, f) => { const query = String(f.query || f.q || '').trim(), filter = String(f.filter || 'all').trim(), sessions = (await import('./lib/desktop-sessions.mjs')).listDesktopSessions({ query, filter, limit: Number(f.limit || 10) }); outJson({ ok: true, query, filter, count: sessions.length, sessions }); },
  handoff: async (p, f) => {
    const { copyToSystemClipboard, listMobileSessions, readMobileSession, writeHandoffSnapshot } = await import('./lib/mobile-handoff.mjs'), cwd = typeof f.cwd === 'string' ? f.cwd.trim() : '', originDesktopId = typeof f.origin === 'string' ? f.origin.trim() : '', conversationId = (typeof f.conv === 'string' && f.conv.trim()) || p[1] || '';
    if (f.list) { const sessions = listMobileSessions({ cwd, originDesktopId, limit: f.limit ? Number(f.limit) : 10 }); return outJson({ ok: true, count: sessions.length, sessions }); }
    const session = readMobileSession({ conversationId, cwd, originDesktopId }); if (!session.found) { outJson({ ok: false, error: session.error }); process.exitCode = 1; return; }
    const snap = writeHandoffSnapshot(session), clip = (typeof f.copy === 'string' || f.copy === true) ? (() => { const m = String(f.copy).toLowerCase() === 'desktop' ? 'desktop' : 'cli'; return { target: m, ...copyToSystemClipboard(m === 'desktop' ? session.desktopHandoffPrompt : session.cliResumeCommand) }; })() : null;
    outJson({ ok: true, ...session, snapshotPath: snap.latestPath, clipboard: clip });
  },
};

const handler = COMMANDS[sub];
if (!handler) { console.error(`Unknown command: ${sub}\n${HELP_TEXT}`); process.exit(1); }
handler(positionals, flags).catch((err) => { console.error(`Error: ${err.message || err}`); process.exit(1); });
