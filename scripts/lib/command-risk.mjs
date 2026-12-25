const QUOTED_ARG = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|\\S+)';
const GIT_GLOBAL_FLAGS = `(?:\\s+(?:-C\\s+${QUOTED_ARG}|-c\\s+${QUOTED_ARG}|--git-dir(?:=${QUOTED_ARG}|\\s+${QUOTED_ARG})|--work-tree(?:=${QUOTED_ARG}|\\s+${QUOTED_ARG})|--no-pager))*`;
const WRAPPERS = '(?:(?:command|env(?:\\s+(?:-[a-zA-Z]+(?:\\s+\\S+)?|--))*|nohup|time|nice(?:\\s+-n\\s+-?\\d+)?|timeout(?:\\s+(?:--?[a-zA-Z0-9_-]+(?:=\\S+)?))*\\s+\\S+|stdbuf(?:\\s+(?:-[ioe]\\s+\\S+|--?[a-zA-Z0-9_-]+(?:=\\S+)?))*)\\s+)*';
const BOUNDARY = `(?:^|(?:[;&|(\`{\\n]|\\b(?:then|do|else|elif)\\b|!)\\s*)(?:[A-Za-z_]\\w*=[^\\s]*\\s+)*${WRAPPERS}`;
const OPT_FLAGS = '(?:\\s+--?[a-zA-Z0-9_-]+(?:=\\S+)?)*';

const RISKY_COMMAND_RULES = [
  {
    rule: 'recursive-delete', level: 'critical',
    summary: '递归强制删除文件/目录 (rm -rf / rmdir /s / del /s / Remove-Item -Recurse)',
    hint: /\b(?:rm|rmdir|rd|del|remove-item)\b|-delete/i,
    source: `${BOUNDARY}(?:(?:\\/(?:usr\\/)?bin\\/)?\\\\?rm\\s+(?:[^\\n]*\\s)?(?:-[^\\s]*r[^\\s]*f|-[^\\s]*f[^\\s]*r|--recursive\\b|-r\\b[^\\n]*\\s-f\\b|-f\\b[^\\n]*\\s-r\\b|-[^\\s]*[rR](?:\\s|$))|(?:cmd\\s+\\/c\\s+)?rmdir\\s+\\/s\\b|rd\\s+\\/s\\b|del\\s+(?:[^\\n]*\\s)?\\/[sfq]\\b|remove-item\\b[^\\n]*-recurse|find\\b[^\\n]*\\s-delete(?:\\s|$))`,
    pattern: null,
  },
  {
    rule: 'git-force-push', level: 'critical',
    summary: 'Git 强制推送或删除远端分支 (git push --force / -f / +branch / --delete / :branch)',
    hint: /\bgit\b[\s\S]*\bpush\b/i,
    source: `${BOUNDARY}(?:\\/\\S*\\/)?\\\\?git${GIT_GLOBAL_FLAGS}\\s+push\\b[^\\n]*(?:--force(?:-with-lease)?|\\s-f(?:\\s|$)|\\s-d(?:\\s|$)|\\s--delete\\b|\\s\\+[a-zA-Z0-9._/-]+(?::[a-zA-Z0-9._/-]+)?(?:\\s|$)|\\s:[a-zA-Z0-9._/-]+(?:\\s|$))`,
    pattern: null,
  },
  {
    rule: 'git-destructive-reset', level: 'high',
    summary: 'Git 破坏性重置或清理工作区 (reset --hard / clean -f / branch -D)',
    hint: /\bgit\b[\s\S]*\b(?:reset|clean|checkout|branch)\b/i,
    source: `${BOUNDARY}(?:\\/\\S*\\/)?\\\\?git${GIT_GLOBAL_FLAGS}\\s+(?:reset\\s+--hard|clean\\s+-[^\\n]*f|checkout\\s+--\\s+\\.|branch\\s+-D\\b)`,
    pattern: null,
  },
  {
    rule: 'privilege-escalation', level: 'high',
    summary: '使用提权命令 (sudo)',
    hint: /\bsudo\b/i,
    source: `${BOUNDARY}(?:\\/(?:usr\\/)?bin\\/)?\\\\?sudo\\b`,
    pattern: null,
  },
  {
    rule: 'system-mutation', level: 'critical',
    summary: '系统级磁盘、服务、权限或进程强杀操作',
    hint: /\b(?:mkfs|dd|diskutil|shutdown|reboot|launchctl|chmod|chown|killall|pkill)\b/i,
    source: `${BOUNDARY}(?:\\/(?:usr\\/)?(?:s?bin)\\/)?\\\\?(?:mkfs(?:\\.\\w+)?|dd\\s+if=|diskutil\\s+(?:erase|unmount|partition)|shutdown\\b|reboot\\b|launchctl\\s+(?:unload|remove|bootout)|chmod\\s+-R\\s+777\\b|chown\\s+-R\\b|killall\\b|pkill\\s+-9\\b)`,
    pattern: null,
  },
  {
    rule: 'pipe-to-shell', level: 'high',
    summary: '远程脚本直接交由 Shell / 解释器执行 (curl/wget/irm | sh/python/node/iex)',
    hint: /(?:curl|wget)\b|\b(?:irm|invoke-restmethod|iwr|invoke-webrequest)\b/i,
    source: `(?:(?:\\\\?(?:curl|wget))\\b[^\\n|]*\\|\\s*${WRAPPERS}(?:\\/(?:usr\\/(?:local\\/)?)?bin\\/)?\\\\?(?:(?:ba|z|da)?sh|python\\d*|node|perl|ruby)\\b|(?:(?:ba|z)?sh)\\s+<\\(\\s*(?:curl|wget)\\b|\\b(?:irm|invoke-restmethod|iwr|invoke-webrequest)\\b[^\\n|]*\\|\\s*(?:iex|invoke-expression)\\b)`,
    pattern: null,
  },
  {
    rule: 'shell-wrapper-or-eval', level: 'critical',
    summary: '通过子 Shell / eval / xargs / 解释器内联执行高危操作',
    hint: /\b(?:rm|sudo|mkfs|dd|remove|system|exec)\b|rmtree|unlink|popen|rmSync|unlinkSync|execSync|spawnSync|--force/i,
    source: `(?:(?:(?:ba|z|da)?sh)\\s+-[a-zA-Z]*c\\s+[\\s\\S]*(?:\\brm\\s+-[^\\s]*r|\\bsudo\\b|\\bmkfs\\b|\\bdd\\s+if=|\\bgit\\s+push\\b[^\\n]*--force)|\\b(?:eval|xargs)\\b[\\s\\S]*(?:\\brm\\s+-[^\\s]*r|\\bsudo\\b|\\bmkfs\\b|\\bdd\\s+if=)|\\bfind\\b[^\\n]*-exec\\b[^\\n]*\\brm\\s+-[^\\s]*r|\\bpython\\d*${OPT_FLAGS}\\s+-[a-zA-Z]*c\\b[\\s\\S]*(?:rmtree|unlink|os\\.remove|os\\.system|popen)|\\bnode${OPT_FLAGS}\\s+(?:-e|--eval)\\b[\\s\\S]*(?:rmSync|unlinkSync|execSync|spawnSync|\\bfs\\.(?:promises\\.)?rm\\b|\\bexec\\s*\\())`,
    pattern: null,
  },
  {
    rule: 'sensitive-overwrite', level: 'critical',
    summary: '重定向或改写系统目录、SSH 密钥、云凭证或插件配置目录',
    hint: /\/(?:etc|system|dev|users|home)\/|~|\$\{?home\}?/i,
    pattern: /(?:(?:>{1,2}\s*|\b(?:tee(?:\s+-[a-zA-Z]+)*|cp|mv|install|ln(?:\s+-[a-zA-Z]+)*|rm(?:\s+-[a-zA-Z]+)*|unlink|truncate(?:\s+-[a-zA-Z]+\s+\S+)*|sed\s+-i(?:\s+\S+)*)\b[^\n]*\s)(?:["'])?(?:\/etc\/|\/System\/|\/dev\/(?!null\b)|(?:~|\$HOME|\$\{HOME\}|(?:\/Users|\/home)\/[^/\s"']+)\/(?:\.ssh\/|\.aws\/|\.gnupg\/|\.gemini\/|\.config\/(?:antigravity-feishu|gcloud)\/|\.npmrc\b|\.netrc\b|\.kube\/config\b|\.git-credentials\b|\.docker\/config\.json\b)))/i,
  },
];

// De-obfuscate quote-spliced command heads like "rm", ''rm, r'm', g"i"t without stripping quotes inside arguments
function deobfuscateCommandHeads(cmd) {
  if (!cmd.includes("'") && !cmd.includes('"')) return cmd;
  return cmd.replace(/(^|(?:[;&|(`\n{]|\b(?:then|do|else|elif)\b|!)\s*)((?:[A-Za-z_\/\\]|'[^'\s]*'|"[^"\s]*")+)(?=\s|$)/g, (_, pre, tok) => {
    const clean = tok.replace(/['"]/g, '');
    return clean !== tok && /^[A-Za-z0-9_./\\-]+$/.test(clean) ? `${pre}${clean}` : `${pre}${tok}`;
  });
}

export function extractApplyPatchPaths(patchText) {
  const raw = String(patchText || '');
  if (!raw.includes('***')) return [];
  const out = [];
  for (const m of raw.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/gm)) {
    const p = String(m[1] || m[2] || '').trim();
    if (p) out.push(p);
  }
  return out;
}

export function classifyCommandRisk(commandLine) {
  const cmd = String(commandLine || '').trim();
  if (!cmd) return { risky: false, level: 'safe', rule: '', summary: '' };
  const deobf = deobfuscateCommandHeads(cmd), hasDeobf = deobf !== cmd;
  for (let i = 0; i < RISKY_COMMAND_RULES.length; i += 1) {
    const item = RISKY_COMMAND_RULES[i];
    if (!item.hint.test(cmd) && (!hasDeobf || !item.hint.test(deobf))) continue;
    const re = item.pattern || (item.pattern = new RegExp(item.source, 'i'));
    if (re.test(cmd) || (hasDeobf && re.test(deobf))) {
      return { risky: true, level: item.level, rule: item.rule, summary: item.summary };
    }
  }
  return { risky: false, level: 'safe', rule: '', summary: '' };
}
