const QUOTED_ARG = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|\\S+)';
const GIT_GLOBAL_FLAGS = `(?:\\s+(?:-C\\s*${QUOTED_ARG}|-c\\s*${QUOTED_ARG}|--git-dir(?:=${QUOTED_ARG}|\\s+${QUOTED_ARG})|--work-tree(?:=${QUOTED_ARG}|\\s+${QUOTED_ARG})|--namespace(?:=${QUOTED_ARG}|\\s+${QUOTED_ARG})|--no-pager|--paginate|--bare|--no-replace-objects|--literal-pathspecs|--no-optional-locks|-P|-p))*`;
const ENV_ASSIGN = '[A-Za-z_]\\w*=(?:"[^"\\n]*"|\'[^\'\\n]*\'|[^\\s]*)';
const BIN_PFX = '(?:\\/(?:usr\\/(?:local\\/)?)?bin\\/)?';
const WRAPPERS = `(?:(?:${ENV_ASSIGN}|command(?:\\s+(?:-[pPvV]+|--))*|${BIN_PFX}env(?:\\s+(?:--(?:unset|chdir|split-string)\\s+\\S+|--[a-zA-Z0-9_-]+(?:=\\S+)?|--|-[a-zA-Z0-9]*[uCP]\\s+\\S+|-[a-zA-Z0-9]+|${ENV_ASSIGN}))*|${BIN_PFX}nohup(?:\\s+--)?|${BIN_PFX}time(?:\\s+(?:-[pPv]+|--))*|${BIN_PFX}exec(?:\\s+(?:-[cl]+|-a\\s*\\S+|--))*|${BIN_PFX}setsid(?:\\s+--?[a-zA-Z0-9_-]+(?:=\\S+)?)*|${BIN_PFX}ionice(?:\\s+(?:-[cnpt]\\s*\\S+|--?[a-zA-Z0-9_-]+(?:=\\S+)?))*|${BIN_PFX}nice(?:\\s+(?:-n\\s*[+-]?\\d+|--adjustment(?:=|\\s+)[+-]?\\d+|[+-]\\d+|--))*|${BIN_PFX}timeout(?:\\s+(?:-(?:k|s)\\s+\\S+|--(?:kill-after|signal)(?:=|\\s+)\\S+|--?[a-zA-Z0-9_-]+(?:=\\S+)?))*\\s+\\S+(?:\\s+--)?|${BIN_PFX}stdbuf(?:\\s+(?:-[ioe]\\s+\\S+|--?[a-zA-Z0-9_-]+(?:=\\S+)?|--))*)\\s+)*`;
const BOUNDARY = `(?:^|(?:[;&|(\`{\\n]|\\b(?:then|do|else|elif)\\b|!)\\s*)${WRAPPERS}`;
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
    hint: /\bpush\b/i,
    source: `${BOUNDARY}(?:\\/\\S*\\/)?\\\\?git${GIT_GLOBAL_FLAGS}\\s+push\\b[^\\n]*(?:--force(?:-with-lease)?|\\s-f(?:\\s|$)|\\s-d(?:\\s|$)|\\s--delete\\b|\\s\\+[a-zA-Z0-9._/-]+(?::[a-zA-Z0-9._/-]+)?(?:\\s|$)|\\s:[a-zA-Z0-9._/-]+(?:\\s|$))`,
    pattern: null,
  },
  {
    rule: 'git-destructive-reset', level: 'high',
    summary: 'Git 破坏性重置或清理工作区 (reset --hard / clean -f / branch -D)',
    hint: /\b(?:reset|clean|checkout|branch)\b/i,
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
    source: `${BOUNDARY}(?:\\/(?:usr\\/)?(?:s?bin)\\/)?\\\\?(?:mkfs(?:\\.\\w+)?|dd\\s+(?:[^\\n]*\\s)?(?:if|of)=|diskutil\\s+(?:erase|unmount|partition)|shutdown\\b|reboot\\b|launchctl\\s+(?:unload|remove|bootout)|chmod\\s+(?:[^\\n]*\\s)?-[^\\s]*R[^\\s]*\\s+(?:[^\\n]*\\s)?0*777\\b|chown\\s+-R\\b|killall\\b|pkill\\s+(?:[^\\n]*\\s)?(?:-(?:9|KILL|SIGKILL)|--signal(?:=|\\s+)(?:9|KILL|SIGKILL))\\b)`,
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
    source: `(?:(?:(?:ba|z|da)?sh)\\s+-[a-zA-Z]*c\\s+[\\s\\S]*(?:\\brm\\s+-[^\\s]*r|\\bsudo\\b|\\bmkfs\\b|\\bdd\\s+(?:[^\\n]*\\s)?(?:if|of)=|\\bgit\\s+push\\b[^\\n]*--force)|\\b(?:eval|xargs)\\b[\\s\\S]*(?:\\brm\\s+-[^\\s]*r|\\bsudo\\b|\\bmkfs\\b|\\bdd\\s+(?:[^\\n]*\\s)?(?:if|of)=)|\\bfind\\b[^\\n]*-exec\\b[^\\n]*\\brm\\s+-[^\\s]*r|\\bpython\\d*${OPT_FLAGS}\\s+-[a-zA-Z]*c\\b[\\s\\S]*(?:rmtree|unlink|os\\.remove|os\\.system|popen)|\\bnode${OPT_FLAGS}\\s+(?:-e|--eval)\\b[\\s\\S]*(?:rmSync|unlinkSync|execSync|spawnSync|\\bfs\\.(?:promises\\.)?rm\\b|\\bexec\\s*\\())`,
    pattern: null,
  },
  {
    rule: 'sensitive-overwrite', level: 'critical',
    summary: '重定向或改写系统目录、SSH 密钥、云凭证或插件配置目录',
    hint: />|\bof=|\b(?:tee|cp|mv|install|ln|rm|unlink|truncate|sed)\b/i,
    pattern: /(?:(?:>{1,2}\s*|\bdd\b[^\n]*\bof=|\b(?:tee(?:\s+-[a-zA-Z]+)*|cp|mv|install|ln(?:\s+-[a-zA-Z]+)*|rm(?:\s+-[a-zA-Z]+)*|unlink|truncate(?:\s+-[a-zA-Z]+\s+\S+)*|sed\s+-i(?:\s+\S+)*)\b[^\n]*\s)(?:["'])?(?:\/etc\/|\/System\/|\/dev\/(?!null\b)|(?:~|\$HOME|\$\{HOME\}|(?:\/Users|\/home)\/[^/\s"']+)\/(?:\.ssh\/|\.aws\/|\.gnupg\/|\.gemini\/|\.config\/(?:antigravity-feishu|gcloud)\/|\.npmrc\b|\.netrc\b|\.kube\/config\b|\.git-credentials\b|\.docker\/config\.json\b)))/i,
  },
];

// Sound deduplicated disjunction of all rule hints: any rule match implies ANY_RISKY_HINT_RE matches (INV-RISK-HINT).
const ANY_RISKY_HINT_RE = /\b(?:rm|rmdir|rd|del|remove-item|push|reset|clean|checkout|branch|sudo|mkfs|dd|diskutil|shutdown|reboot|launchctl|chmod|chown|killall|pkill|irm|invoke-restmethod|iwr|invoke-webrequest|remove|system|exec|tee|cp|mv|install|ln|truncate|sed|of)\b|-delete|--force|>|(?:curl|wget)\b|rmtree|unlink|popen|rmSync|unlinkSync|execSync|spawnSync/i;
const QUOTE_OR_BS_RE = /['"\\]/;
const SAFE_RESULT = Object.freeze({ risky: false, level: 'safe', rule: '', summary: '' });
const CMD_HEAD_DEOBF_RE = new RegExp(`(${BOUNDARY})((?:[A-Za-z0-9_./-]|\\\\[A-Za-z0-9_./-]|'[^'\\s]*'|"[^"\\s]*")+)(?=\\s|$)`, 'g');
const QUOTE_SPLICE_CHECK_RE = /(?:'"|"'|''|"")/;
const SHELL_EVAL_RE = /\b(?:(?:ba|z|da)?sh\s+-[a-zA-Z]*c|eval)\b/i;
const WRAPPER_FIRST_TOK = new Set(['command', 'env', 'nohup', 'time', 'exec', 'setsid', 'ionice', 'nice', 'timeout', 'stdbuf', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'for']);
const HAS_BOUNDARY_RE = /[;&|(`\n{!]|\b(?:then|do|else|elif)\b/;
const SHELL_EVAL_QUICK_RE = /sh\s+-|eval\b/i;

function mayNeedHeadDeobf(cmd) {
  const len = cmd.length;
  let i = 0, lastSlash = -1;
  while (i < len) {
    const c = cmd.charCodeAt(i);
    if (c <= 32) break;
    if (c === 47) lastSlash = i;
    else if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 46 || c === 45)) {
      return true; // quotes, backslash, '=', '!', '(', etc. in first token
    }
    i += 1;
  }
  if (i === 0) return true;
  const tok = lastSlash >= 0 ? cmd.slice(lastSlash + 1, i) : cmd.slice(0, i);
  if (WRAPPER_FIRST_TOK.has(tok)) return true;
  return HAS_BOUNDARY_RE.test(cmd);
}

// De-obfuscate quote/backslash-obfuscated command heads (including after env/nohup/FOO=1/path wrappers) and -c/eval payloads.
function deobfuscateCommand(cmd) {
  let out = cmd;
  if (mayNeedHeadDeobf(cmd)) {
    for (let pass = 0; pass < 3; pass += 1) {
      const next = out.replace(CMD_HEAD_DEOBF_RE, (full, pre, tok) => {
        if (tok.indexOf("'") < 0 && tok.indexOf('"') < 0 && tok.indexOf('\\') < 0) return full;
        const clean = tok.replace(/['"]/g, '').replace(/\\([A-Za-z0-9_./-])/g, '$1');
        return clean !== tok && /^[A-Za-z0-9_./-]+$/.test(clean) ? `${pre}${clean}` : full;
      });
      if (next === out) break;
      out = next;
    }
  }
  if (SHELL_EVAL_QUICK_RE.test(out) && SHELL_EVAL_RE.test(out)) {
    if (QUOTE_SPLICE_CHECK_RE.test(out)) {
      out = out.replace(/(?<=\S)(?:'"|"'|''|"")(?=\S)/g, '');
    }
    if (out.indexOf('\\') >= 0) {
      out = out.replace(/([A-Za-z0-9_./"' \t;|&(`{-])\\+([A-Za-z0-9_./-])/g, '$1$2');
    }
    if (out.indexOf("'") >= 0 || out.indexOf('"') >= 0) {
      out = out.replace(/([A-Za-z0-9_./-]*)'([A-Za-z0-9_./-]+)'([A-Za-z0-9_./-]*)/g, '$1$2$3');
      out = out.replace(/([A-Za-z0-9_./-]*)"([A-Za-z0-9_./-]+)"([A-Za-z0-9_./-]*)/g, '$1$2$3');
    }
  }
  return out;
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

const SAFE_PLAIN_VERBS = new Set(['ls', 'cat', 'head', 'tail', 'pwd', 'whoami', 'mkdir', 'touch', 'stat', 'wc', 'sort', 'uniq', 'grep', 'rg', 'ag', 'fd', 'echo', 'printf', 'date', 'uname', 'which', 'type', 'npm', 'pnpm', 'yarn', 'npx', 'cargo', 'go', 'rustc', 'tsc', 'eslint', 'prettier', 'jest', 'vitest', 'mocha']);
const SAFE_GIT_SUBS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'describe', 'tag', 'fetch', 'pull', 'add', 'commit', 'stash', 'remote', 'config', 'blame', 'shortlog']);

function isTriviallySafePlainCommand(cmd) {
  const len = cmd.length;
  let tok1End = -1, tok2Start = -1, tok2End = -1;
  for (let i = 0; i < len; i += 1) {
    const c = cmd.charCodeAt(i);
    if (c === 32 || c === 9) {
      if (tok1End < 0) tok1End = i;
      else if (tok2Start >= 0 && tok2End < 0) tok2End = i;
      continue;
    }
    // Reject any shell metacharacter, quote, backslash, redirection, subshell, newline, bang, or assignment '=' in head token
    if (c === 59 || c === 38 || c === 124 || c === 96 || c === 36 || c === 40 || c === 41 || c === 123 || c === 125 || c === 62 || c === 60 || c === 10 || c === 13 || c === 39 || c === 34 || c === 92 || c === 33) {
      return false;
    }
    if (tok1End < 0 && c === 61) return false;
    if (tok1End >= 0 && tok2Start < 0) tok2Start = i;
  }
  const t1 = (tok1End < 0 ? cmd : cmd.slice(0, tok1End)).toLowerCase();
  if (SAFE_PLAIN_VERBS.has(t1)) return true;
  if (t1 === 'git' && tok2Start >= 0) {
    const t2 = (tok2End < 0 ? cmd.slice(tok2Start) : cmd.slice(tok2Start, tok2End)).toLowerCase();
    return SAFE_GIT_SUBS.has(t2);
  }
  return false;
}

function classifyUncached(cmd) {
  if (isTriviallySafePlainCommand(cmd)) return SAFE_RESULT;
  const deobf = QUOTE_OR_BS_RE.test(cmd) ? deobfuscateCommand(cmd) : cmd;
  const hasDeobf = deobf !== cmd;
  if (!ANY_RISKY_HINT_RE.test(cmd) && (!hasDeobf || !ANY_RISKY_HINT_RE.test(deobf))) return SAFE_RESULT;
  for (let i = 0; i < RISKY_COMMAND_RULES.length; i += 1) {
    const item = RISKY_COMMAND_RULES[i];
    if (!item.hint.test(cmd) && (!hasDeobf || !item.hint.test(deobf))) continue;
    const re = item.pattern || (item.pattern = new RegExp(item.source, 'i'));
    if (re.test(cmd) || (hasDeobf && re.test(deobf))) {
      return Object.freeze({ risky: true, level: item.level, rule: item.rule, summary: item.summary });
    }
  }
  return SAFE_RESULT;
}

let riskCacheObj = Object.create(null), riskCacheSize = 0;

export function classifyCommandRisk(commandLine) {
  if (typeof commandLine === 'string') {
    const hit = riskCacheObj[commandLine];
    if (hit !== undefined) return hit;
  }
  let cmd = typeof commandLine === 'string' ? commandLine : String(commandLine || '');
  const len = cmd.length;
  if (!len) return SAFE_RESULT;
  const rawKey = cmd;
  if (cmd.charCodeAt(0) <= 32 || cmd.charCodeAt(len - 1) <= 32) {
    cmd = cmd.trim();
    if (!cmd) return SAFE_RESULT;
  }
  if (cmd.length <= 256) {
    const hit = cmd !== rawKey ? riskCacheObj[cmd] : undefined;
    const res = hit !== undefined ? hit : classifyUncached(cmd);
    if (riskCacheSize >= 256) { riskCacheObj = Object.create(null); riskCacheSize = 0; }
    riskCacheObj[rawKey] = res;
    riskCacheSize += 1;
    if (cmd !== rawKey && riskCacheObj[cmd] === undefined) { riskCacheObj[cmd] = res; riskCacheSize += 1; }
    return res;
  }
  return classifyUncached(cmd);
}
