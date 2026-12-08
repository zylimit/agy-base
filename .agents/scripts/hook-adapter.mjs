#!/usr/bin/env node
// hook-adapter.mjs — Antigravity Lifecycle Hooks <-> cc-base .claude/hooks/*.mjs 双向协议适配器（v3.0.0）。
//
// 核心职责（完全自包含于 .agents/scripts/，零外部 npm 依赖，Windows PowerShell + POSIX 一等公民）：
//   1. 解析项目根并实施外层父目录 `.git` 串仓防护（F-03：未独立 git init 且未被跟踪时注入 GIT_CEILING_DIRECTORIES）；
//   2. `SessionStart` 毫秒级自愈：自动补建/修复 `.agents/skills -> .claude/skills` 软链/Junction，
//      并按联合 SHA-256 指纹（`.agents/.runtime/agents-gen.sha256`）按需刷新 `.agents/agents/*.md`；
//   3. `PreInvocation` 补位 `/release-builder` 发布卡点：检查 `.claude/.needs-review` 未清零时经 `injectSteps` 注入醒目阻断警告；
//   4. `PreToolUse(run_command)` 双壳安全地板（F-05/F-05.1）：先跑 `ps-floor.mjs` 的 `checkDangerousCommand` 与
//      `checkSecretExfil`，命中直接 `decision: "deny"`；`isSafePowerShellEnvCommand` 命中安全 PowerShell `.env` 操作时
//      跳过 POSIX 专用 `secret-exfil-guard` 防误杀；`win32` 自动补齐 `<root>/node_modules/.bin` PATH；
//   5. `PreToolUse / PostToolUse` 写路径归一化（F-04/F-08）：转为相对 `root` 的 POSIX 路径，且 `.agents/` 自身免标 `.needs-review`。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isatty } from 'node:tty';
import { fileURLToPath } from 'node:url';
import {
  areGeneratedAgentsCurrent,
  generateAgents,
} from './gen-agents.mjs';
import {
  checkDangerousCommand,
  checkSecretExfilWithMeta,
} from './ps-floor.mjs';

const META_SCRIPT_PATH = fileURLToPath(import.meta.url);
const INVOKED_SCRIPT_PATH = (process.argv[1] && path.basename(process.argv[1]) === path.basename(META_SCRIPT_PATH))
  ? path.resolve(process.argv[1])
  : META_SCRIPT_PATH;
const SCRIPT_DIR = path.dirname(INVOKED_SCRIPT_PATH);
const OWN_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const STDIN_WAIT_MAX_MS = 3000;
const STDIN_RETRY_MS = 5;
const PROMPT_CACHE_TTL_MS = 24 * 3600 * 1000;
const PROMPT_CACHE_MAX = 50;
const ADVISE_QUEUE_TTL_MS = 30 * 60 * 1000;
const ADVISE_QUEUE_MAX_ITEMS = 5;
const ADVISE_QUEUE_MAX_CONVS = 50;
const ADVISE_TEXT_MAX_CHARS = 2000;
const STOP_MAX_EXECUTIONS = 3;

const RELEASE_REMINDER_CTX = '📋 发布前置提醒（agy-release-gate）：① 打包前必过全量测试卡点并附真实运行输出；② fast 档绝不豁免发布卡点；③ 部署后独立核查部署三件套（构建时间戳+tag / 健康检查端点 / live 冒烟）。';

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/');
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function resolveRealOrSelf(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(String(p));
    }
  }
}

function normDirKey(p) {
  if (!p) return '';
  const real = resolveRealOrSelf(p);
  const posix = toPosix(real).replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function sameDir(a, b) {
  if (!a || !b) return false;
  return normDirKey(a) === normDirKey(b);
}

function readStdinRaw() {
  if (isatty(0)) return '';
  const chunks = [];
  const buf = Buffer.alloc(64 * 1024);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let waited = 0;
  for (;;) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      const again = e && (e.code === 'EAGAIN' || e.code === 'EWOULDBLOCK');
      if (again && waited < STDIN_WAIT_MAX_MS) {
        Atomics.wait(sleeper, 0, 0, STDIN_RETRY_MS);
        waited += STDIN_RETRY_MS;
        continue;
      }
      break;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseStdinJson(raw) {
  if (!String(raw ?? '').trim()) return {};
  try {
    const v = JSON.parse(raw);
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;
  } catch {
    return null;
  }
}

function emit(obj) {
  fs.writeSync(1, JSON.stringify(obj) + '\n');
}

function say(text) {
  fs.writeSync(2, String(text) + '\n');
}

function findNearestScaffoldRoot(startDir) {
  if (!startDir) return null;
  const homeKey = normDirKey(os.homedir());
  const tmpKey = normDirKey(os.tmpdir());
  let cur = path.resolve(String(startDir));
  for (;;) {
    const curKey = normDirKey(cur);
    if (curKey === homeKey || curKey === tmpKey) break;
    try {
      if (
        (fs.existsSync(path.join(cur, '.agents')) && fs.statSync(path.join(cur, '.agents')).isDirectory()) ||
        (fs.existsSync(path.join(cur, '.claude')) && fs.statSync(path.join(cur, '.claude')).isDirectory())
      ) {
        return cur;
      }
    } catch {
      // ignore
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveProjectRoot(ev) {
  const safeEv = ev && typeof ev === 'object' ? ev : {};
  if (typeof process.env.CLAUDE_PROJECT_DIR === 'string' && process.env.CLAUDE_PROJECT_DIR.trim()) {
    const p = process.env.CLAUDE_PROJECT_DIR.trim();
    if (fs.existsSync(p)) return path.resolve(p);
  }
  const ws0 = Array.isArray(safeEv.workspacePaths) ? safeEv.workspacePaths[0] : '';
  if (typeof ws0 === 'string' && ws0.trim() && fs.existsSync(ws0)) {
    return findNearestScaffoldRoot(ws0) || path.resolve(ws0);
  }
  if (typeof safeEv.cwd === 'string' && safeEv.cwd.trim() && fs.existsSync(safeEv.cwd)) {
    return findNearestScaffoldRoot(safeEv.cwd) || path.resolve(safeEv.cwd);
  }
  return OWN_ROOT;
}

export function findPrimaryAdapterWorkspace(ev) {
  if (!Array.isArray(ev?.workspacePaths) || ev.workspacePaths.length === 0) return null;
  for (const rawWs of ev.workspacePaths) {
    if (typeof rawWs !== 'string' || !rawWs.trim()) continue;
    const ws = path.resolve(rawWs.trim());
    const adapterFile = path.join(ws, '.agents', 'scripts', 'hook-adapter.mjs');
    const hooksFile = path.join(ws, '.agents', 'hooks.json');
    try {
      if (!fs.existsSync(adapterFile) || !fs.statSync(adapterFile).isFile()) continue;
      if (!fs.existsSync(hooksFile) || !fs.statSync(hooksFile).isFile()) continue;
      const hooksText = fs.readFileSync(hooksFile, 'utf8');
      if (!hooksText.includes('hook-adapter.mjs')) continue;
      return ws;
    } catch {
      /* ignore unreadable workspace */
    }
  }
  return null;
}

export function shouldYieldToPrimaryAdapter(ev, _ignoredRoot = undefined, opts = undefined) {
  if (!Array.isArray(ev?.workspacePaths) || ev.workspacePaths.length <= 1) return false;
  const primaryWs = findPrimaryAdapterWorkspace(ev);
  if (!primaryWs) return false;
  const ownRoot = (opts && typeof opts === 'object' && typeof opts.ownRoot === 'string' && opts.ownRoot)
    ? opts.ownRoot
    : OWN_ROOT;
  return !sameDir(ownRoot, primaryWs);
}

// ---------------------------------------------------------------------------
// F-03: Outer Parent `.git` Cross-Repo Pollution Guard
// ---------------------------------------------------------------------------

function inspectGitState(root) {
  const rev = spawnSync('git', ['-c', 'core.quotePath=false', 'rev-parse', '--show-toplevel', '--show-prefix'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 3000,
  });
  if (rev.status !== 0) {
    return { inGit: false, ownRepo: false, trackedSubdir: false, inheritedParentGit: false, topLevel: null };
  }
  const lines = String(rev.stdout || '').replace(/\r/g, '').split('\n');
  const topLevel = (lines[0] || '').trim() || null;
  if (!topLevel) {
    return { inGit: false, ownRepo: false, trackedSubdir: false, inheritedParentGit: false, topLevel: null };
  }
  const ownRepo = sameDir(topLevel, root) || fs.existsSync(path.join(root, '.git'));
  let trackedSubdir = false;
  if (!ownRepo) {
    const tr = spawnSync('git', ['ls-files', '--error-unmatch', '.'], {
      cwd: root,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 3000,
    });
    trackedSubdir = tr.status === 0;
  }
  const inheritedParentGit = Boolean(!ownRepo && !trackedSubdir);
  return { inGit: true, ownRepo, trackedSubdir, inheritedParentGit, topLevel };
}

function applyGitCeilingIfInherited(root, gs) {
  if (!gs || !gs.inheritedParentGit) return '';
  const ceiling = path.dirname(resolveRealOrSelf(root));
  const prior = process.env.GIT_CEILING_DIRECTORIES
    ? `${process.env.GIT_CEILING_DIRECTORIES}${path.delimiter}`
    : '';
  const combined = `${prior}${ceiling}`;
  process.env.GIT_CEILING_DIRECTORIES = combined;
  return combined;
}

// ---------------------------------------------------------------------------
// SessionStart Millisecond Self-Healer (.agents/skills link + gen-agents sha256)
// ---------------------------------------------------------------------------

function detachSymlinkOnly(absLink) {
  const lst = lstatOrNull(absLink);
  if (!lst) return;
  if (!lst.isSymbolicLink()) {
    throw new Error(`拒绝拆除物理非链接路径：${absLink}`);
  }
  if (process.platform === 'win32') {
    try {
      fs.rmdirSync(absLink);
      return;
    } catch {
      fs.unlinkSync(absLink);
      return;
    }
  }
  fs.unlinkSync(absLink);
}

function createOsDirLink(absLink, absTarget) {
  fs.mkdirSync(path.dirname(absLink), { recursive: true });
  if (process.platform === 'win32') {
    fs.symlinkSync(absTarget, absLink, 'junction');
  } else {
    fs.symlinkSync(path.relative(path.dirname(absLink), absTarget), absLink, 'dir');
  }
}

function selfHealSkillsLink(root) {
  const absTarget = path.join(root, '.claude', 'skills');
  const absLink = path.join(root, '.agents', 'skills');
  try {
    if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isDirectory()) {
      return 'missing-target';
    }
    if (lstatOrNull(path.dirname(absLink))?.isSymbolicLink()) {
      return 'blocked-parent-symlink';
    }
    const lst = lstatOrNull(absLink);
    if (!lst) {
      createOsDirLink(absLink, absTarget);
      return 'created';
    }
    if (lst.isSymbolicLink()) {
      try {
        const st = fs.statSync(absLink);
        if (st.isDirectory() && sameDir(absLink, absTarget)) {
          return 'unchanged';
        }
      } catch {
        // dangling link -> repair
      }
      detachSymlinkOnly(absLink);
      createOsDirLink(absLink, absTarget);
      return 'repaired';
    }
    // Physical non-link directory: guard against same realpath before archiving to .runtime
    if (sameDir(absLink, absTarget)) {
      return 'blocked-same-realpath';
    }
    const stamp = new Date().toISOString().replace(/[-:.]/g, '');
    let backupDest = path.join(root, '.agents', '.runtime', `migrated-v2-${stamp}`, 'skills');
    let seq = 1;
    while (fs.existsSync(backupDest)) {
      backupDest = path.join(root, '.agents', '.runtime', `migrated-v2-${stamp}-${seq}`, 'skills');
      seq++;
    }
    fs.mkdirSync(path.dirname(backupDest), { recursive: true });
    fs.renameSync(absLink, backupDest);
    createOsDirLink(absLink, absTarget);
    return 'migrated';
  } catch {
    return 'error';
  }
}

function selfHealGeneratedAgents(root) {
  try {
    const state = areGeneratedAgentsCurrent(root);
    if (!state.applicable || state.current) return 'unchanged';
    const res = generateAgents(root, { quiet: true });
    return res.ok ? 'regenerated' : 'error';
  } catch {
    return 'error';
  }
}

// ---------------------------------------------------------------------------
// Child Hook Execution & Helpers
// ---------------------------------------------------------------------------

function buildChildHookEnv(targetRoot, ceilingValue) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: targetRoot };
  if (ceilingValue) {
    env.GIT_CEILING_DIRECTORIES = ceilingValue;
  }
  // F-05/F-11: Prepend `<targetRoot>/node_modules/.bin` on win32 (and POSIX if present) so tsc/linters resolve cleanly
  const localBin = path.join(targetRoot, 'node_modules', '.bin');
  if (fs.existsSync(localBin)) {
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    const curPath = String(env[pathKey] || '');
    const entries = curPath.split(path.delimiter).filter(Boolean);
    const hasLocalBin = entries.some((e) => (
      process.platform === 'win32'
        ? e.toLowerCase() === localBin.toLowerCase()
        : e === localBin
    ));
    if (!hasLocalBin) {
      env[pathKey] = curPath ? `${localBin}${path.delimiter}${curPath}` : localBin;
    }
  }
  return env;
}

function isSubagentEvent(ev) {
  return !(ev && typeof ev.lastUserInput === 'string' && ev.lastUserInput.trim() !== '');
}

function parseJsonLines(stdout) {
  const out = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s[0] !== '{') continue;
    try {
      const v = JSON.parse(s);
      if (v && typeof v === 'object') out.push(v);
    } catch {
      /* ignore non-JSON lines */
    }
  }
  return out;
}

function extractContext(objs) {
  const msgs = [];
  for (const o of objs) {
    if (o.hookSpecificOutput && typeof o.hookSpecificOutput.additionalContext === 'string' && o.hookSpecificOutput.additionalContext.trim()) {
      msgs.push(o.hookSpecificOutput.additionalContext.trim());
    } else if (typeof o.additionalContext === 'string' && o.additionalContext.trim()) {
      msgs.push(o.additionalContext.trim());
    }
  }
  return msgs;
}

function runClaudeHook(targetRoot, hookName, payload, timeoutMs = 10000, ceilingValue = '') {
  const hookFile = path.join(targetRoot, '.claude', 'hooks', `${hookName}.mjs`);
  if (!fs.existsSync(hookFile)) {
    return { missing: true, status: 0, stdout: '', stderr: '', json: [] };
  }
  const r = spawnSync(process.execPath, [hookFile], {
    shell: false,
    windowsHide: true,
    cwd: targetRoot,
    env: buildChildHookEnv(targetRoot, ceilingValue),
    input: JSON.stringify(payload),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
  });
  const status = (r.status === null || r.status === undefined) ? -1 : r.status;
  const stdout = r.stdout || '';
  const stderr = r.stderr || '';
  return { missing: false, status, stdout, stderr, error: r.error || null, json: parseJsonLines(stdout) };
}

function appendGateBlockLog(root, hookName, reason) {
  try {
    const firstLine = String(reason ?? '').split(/\r?\n/)[0];
    const ts = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const line = `${ts}\t${hookName}\t${firstLine}\n`;
    const claudeDir = path.join(root, '.claude');
    if (fs.existsSync(claudeDir) && fs.statSync(claudeDir).isDirectory()) {
      const evDir = path.join(claudeDir, 'evidence');
      fs.mkdirSync(evDir, { recursive: true });
      fs.appendFileSync(path.join(evDir, 'gate-block.log'), line, 'utf8');
    } else {
      const agyRuntime = path.join(root, '.agents', '.runtime');
      fs.mkdirSync(agyRuntime, { recursive: true });
      fs.appendFileSync(path.join(agyRuntime, 'gate-block.log'), line, 'utf8');
    }
  } catch {
    /* sidecar log failure never alters gate decision */
  }
}

function cleanReason(primary, fallback) {
  const s = String(primary || '').trim();
  return s || fallback;
}

// ---------------------------------------------------------------------------
// F-04 / F-08: Cross-Platform Write Path Normalization & Secret Path Guards
// ---------------------------------------------------------------------------

/**
 * Normalize raw tool file path to a clean POSIX path relative to `root` when inside `root`,
 * preventing ancestor directory names (e.g. `/services/` or `C:\Users\dev\app\`) from triggering
 * false-positive `SOURCE` matches in `no-direct-code-guard` and enabling `.agents/` self-exemption.
 */
export function normalizeWriteTarget(rawPath, root) {
  const posixRaw = toPosix(String(rawPath || '').trim());
  if (!posixRaw) return '';
  const isWinAbs = /^[A-Za-z]:\//.test(posixRaw);
  const isPosixAbs = posixRaw.startsWith('/');
  if (isPosixAbs || isWinAbs) {
    const foldedAbs = isWinAbs
      ? posixRaw.slice(0, 2) + path.posix.normalize(posixRaw.slice(2))
      : path.posix.normalize(posixRaw);
    const rootCandidates = [toPosix(path.resolve(root)).replace(/\/+$/, '')];
    const realRoot = toPosix(resolveRealOrSelf(root)).replace(/\/+$/, '');
    if (!rootCandidates.includes(realRoot)) rootCandidates.push(realRoot);
    for (const cand of rootCandidates) {
      const cmpRoot = isWinAbs ? cand.toLowerCase() : cand;
      const cmpTarget = isWinAbs ? foldedAbs.toLowerCase() : foldedAbs;
      if (cmpTarget === cmpRoot) return '.';
      if (cmpTarget.startsWith(`${cmpRoot}/`)) return foldedAbs.slice(cand.length + 1);
    }
    return foldedAbs;
  }
  return path.posix.normalize(posixRaw).replace(/^(?:\.\/)+/, '');
}

const FOUR_HOST_HIDDEN_DIR_RE = /^\.(?:claude|cac|agents|cursor|codex|opencode|muse|ccb(?:-base)?)(?:\/|$)/;

function isHostFrameworkPath(normPath) {
  return FOUR_HOST_HIDDEN_DIR_RE.test(normPath);
}

export function isCcbWorker(env = process.env) {
  return String(env?.CCB_BASE_ROLE || '').trim().toLowerCase() === 'worker';
}

const CCB_MEMORY_MAX_BYTES = 6144;

function findCcbDir(root, env = process.env) {
  const explicitRoot = String(env?.CCB_CALLER_PROJECT_ROOT || '').trim();
  if (explicitRoot) {
    const candidate = path.join(path.resolve(explicitRoot), '.ccb');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
  }
  let cur = path.resolve(String(root || OWN_ROOT));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(cur, '.ccb');
    if (fs.existsSync(path.join(candidate, 'ccb_memory.md'))) return candidate;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function loadCcbMemoryMessages(root, env = process.env) {
  const actor = String(env?.CCB_CALLER_ACTOR || '').trim();
  const role = String(env?.CCB_BASE_ROLE || '').trim();
  if (!actor && !role) return [];
  const ccbDir = findCcbDir(root, env);
  if (!ccbDir) return [];
  const out = [];
  const readBounded = (filePath) => {
    try {
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return '';
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) return '';
      return raw.length > CCB_MEMORY_MAX_BYTES ? raw.slice(0, CCB_MEMORY_MAX_BYTES) + '\n...(truncated)' : raw;
    } catch {
      return '';
    }
  };
  const shared = readBounded(path.join(ccbDir, 'ccb_memory.md'));
  if (shared) out.push(shared);
  if (actor && /^[A-Za-z0-9._-]+$/.test(actor)) {
    const priv = readBounded(path.join(ccbDir, 'agents', actor, 'memory.md'));
    if (priv) out.push(priv);
  }
  return out;
}

function normalizeForSecretCheck(rawPath, root) {
  return normalizeWriteTarget(rawPath, root);
}

function isSecretReadPath(rawPath, root) {
  const p = normalizeForSecretCheck(rawPath, root);
  if (!p) return false;
  if (/(^|\/)\.env($|\.(?!example$|sample$|template$|schema$|dist$))/i.test(p)) return true;
  if (/(^|\/)secrets\//i.test(p)) return true;
  if (/(^|\/)(id_rsa|id_ed25519)($|\.|_)/i.test(p)) return true;
  if (/(^|\/)\.ssh\//i.test(p)) return true;
  if (/(^|\/)\.aws\/credentials$/i.test(p)) return true;
  if (/(^|\/)\.?credentials\.json$/i.test(p)) return true;
  if (/\.(pem|ppk|p12|pfx|key)$/i.test(p)) return true;
  return false;
}

function isSecretWritePath(rawPath, root) {
  const p = normalizeForSecretCheck(rawPath, root);
  if (!p) return false;
  if (/(^|\/)\.env($|\.(?!example$|sample$|template$|schema$|dist$))/i.test(p)) return true;
  if (/(^|\/)secrets\//i.test(p)) return true;
  if (/(^|\/)\.ssh\//i.test(p)) return true;
  if (/(^|\/)\.aws\/credentials$/i.test(p)) return true;
  if (/\.(pem|ppk|p12|pfx|key)$/i.test(p)) return true;
  return false;
}

// 对齐 cc-base settings.json permissions.ask（发布类 HIGH 档命令）
const ASK_PUBLISH_RE = /(^|[\s;&|()])(gh\s+release\b|npm\s+publish\b|docker\s+push\b)/;

function unquoteShellArg(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function expandHome(p) {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (p === '~') return home || p;
  if ((p.startsWith('~/') || p.startsWith('~\\')) && home) return path.join(home, p.slice(2));
  return p;
}

function resolveGitCommitRoot(cmd, defaultRoot) {
  const s = String(cmd || '');
  if (!/\bgit\b[\s\S]*\bcommit\b/.test(s)) return defaultRoot;

  let candidate = '';
  const gitCMatch = /(?:^|[\s;&|()])git\s+-C\s+("[^"]+"|'[^']+'|\S+)[\s\S]*?\bcommit\b/.exec(s);
  if (gitCMatch) {
    candidate = unquoteShellArg(gitCMatch[1]);
  } else {
    const beforeCommit = s.split(/\bgit\b[\s\S]*?\bcommit\b/)[0] || '';
    const cdRe = /(?:^|[\n;&|()])\s*cd\s+("[^"]+"|'[^']+'|[^;&|()\n]+?)\s*(?=$|[\n;&|()])/g;
    let m;
    while ((m = cdRe.exec(beforeCommit)) !== null) {
      candidate = unquoteShellArg(m[1]);
    }
  }

  if (!candidate) return defaultRoot;
  const resolved = path.resolve(defaultRoot, expandHome(candidate));
  if (!fs.existsSync(resolved)) return defaultRoot;

  const top = spawnSync('git', ['-C', resolved, 'rev-parse', '--show-toplevel'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
  });
  if (top.status === 0 && String(top.stdout || '').trim()) {
    return path.resolve(String(top.stdout).trim());
  }
  return resolved;
}

function readPendingReviewFiles(root) {
  const file = path.join(root, '.claude', '.needs-review');
  try {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '' && l !== 'clean');
  } catch {
    return [];
  }
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore tmp cleanup error */
    }
    if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EXDEV')) {
      fs.writeFileSync(filePath, content, 'utf8');
    } else {
      throw e;
    }
  }
}

function promptCachePath(root) {
  const runtimeSub = fs.existsSync(path.join(root, '.claude')) ? ['.claude', '.runtime'] : ['.agents', '.runtime'];
  return path.join(root, ...runtimeSub, 'agy-last-prompt.json');
}

function readPromptCache(root) {
  const cacheFile = promptCachePath(root);
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* first run or corrupt cache */
  }
  return {};
}

function writePromptCacheEntry(root, cid, patch) {
  const cacheFile = promptCachePath(root);
  const now = Date.now();
  const cache = readPromptCache(root);
  const next = {};
  const entries = Object.entries(cache)
    .filter(([k, v]) => k !== cid && v && typeof v.ts === 'number' && (now - v.ts) < PROMPT_CACHE_TTL_MS)
    .sort((a, b) => b[1].ts - a[1].ts)
    .slice(0, PROMPT_CACHE_MAX - 1);
  for (const [k, v] of entries) next[k] = v;
  const prev = (cache[cid] && typeof cache[cid] === 'object') ? cache[cid] : {};
  next[cid] = { ...prev, ...patch, ts: now };

  try {
    writeFileAtomic(cacheFile, JSON.stringify(next) + '\n');
  } catch {
    /* fail-open */
  }
}

// PreInvocation 去重：同一 conversationId 同一条 lastUserInput 只触发一次 detect-feedback-signal
function shouldRunPromptCheck(root, conversationId, prompt) {
  const cid = String(conversationId || 'default');
  const sig = crypto.createHash('sha256').update(prompt).digest('hex');
  const cache = readPromptCache(root);
  const now = Date.now();
  if (cache[cid] && cache[cid].sig === sig && typeof cache[cid].ts === 'number' && (now - cache[cid].ts) < PROMPT_CACHE_TTL_MS) {
    return false;
  }
  writePromptCacheEntry(root, cid, { sig, relSig: null });
  return true;
}

// /release-builder 去重：同一 conversationId 同一 (prompt, sorted pending) 组合只触发一次，跨轮或状态变化立即重新触发
function shouldRunReleaseGate(root, conversationId, prompt, pending) {
  const cid = String(conversationId || 'default');
  const canonicalPending = [...pending].sort().join('\n');
  const relSig = crypto.createHash('sha256').update(`${prompt}\0${canonicalPending}`).digest('hex');
  const cache = readPromptCache(root);
  const now = Date.now();
  if (cache[cid] && cache[cid].relSig === relSig && typeof cache[cid].ts === 'number' && (now - cache[cid].ts) < PROMPT_CACHE_TTL_MS) {
    return false;
  }
  writePromptCacheEntry(root, cid, { sig: null, relSig });
  return true;
}

// 跨步 advise 队列：PreToolUse / Stop 非阻断提醒入队至 .agents/.runtime/pending-advise.json，下次主 Agent PreInvocation 消费注入
function adviseQueuePath(root) {
  return path.join(root, '.agents', '.runtime', 'pending-advise.json');
}

function readAdviseQueue(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(adviseQueuePath(root), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* absent or corrupt */
  }
  return {};
}

function writeAdviseQueue(root, queue) {
  const file = adviseQueuePath(root);
  try {
    writeFileAtomic(file, JSON.stringify(queue) + '\n');
  } catch {
    /* fail-open */
  }
}

function pruneAdviseQueue(rawQueue, now) {
  const entries = [];
  for (const [cid, rec] of Object.entries(rawQueue)) {
    if (!rec || !Array.isArray(rec.items)) continue;
    const liveItems = rec.items.filter(
      (it) =>
        it &&
        typeof it.source === 'string' &&
        typeof it.text === 'string' &&
        it.text.trim() !== '' &&
        typeof it.ts === 'number' &&
        (now - it.ts) < ADVISE_QUEUE_TTL_MS,
    );
    if (liveItems.length === 0) continue;
    const latestTs = liveItems.reduce((m, it) => Math.max(m, it.ts), 0);
    entries.push([cid, { ts: latestTs, items: liveItems.slice(-ADVISE_QUEUE_MAX_ITEMS) }]);
  }
  entries.sort((a, b) => b[1].ts - a[1].ts);
  const pruned = {};
  for (const [cid, rec] of entries.slice(0, ADVISE_QUEUE_MAX_CONVS)) {
    pruned[cid] = rec;
  }
  return pruned;
}

function enqueuePendingAdvise(root, conversationId, source, text) {
  let cleanText = String(text || '').trim();
  if (!cleanText) return;
  if (cleanText.length > ADVISE_TEXT_MAX_CHARS) {
    cleanText = `${cleanText.slice(0, ADVISE_TEXT_MAX_CHARS - 3)}...`;
  }
  const cid = String(conversationId || 'default');
  const now = Date.now();
  const sig = crypto.createHash('sha256').update(`${source}\0${cleanText}`).digest('hex');
  const queue = pruneAdviseQueue(readAdviseQueue(root), now);
  const existing = queue[cid] ? [...queue[cid].items] : [];
  const dupIdx = existing.findIndex((it) => it.sig === sig);
  if (dupIdx >= 0) {
    existing[dupIdx] = { ...existing[dupIdx], ts: now };
    queue[cid] = { ts: now, items: existing };
  } else {
    existing.push({ source, text: cleanText, sig, ts: now });
    queue[cid] = { ts: now, items: existing.slice(-ADVISE_QUEUE_MAX_ITEMS) };
  }
  writeAdviseQueue(root, pruneAdviseQueue(queue, now));
}

const STOP_GATE_REVIEW_ADVISE_RE = /待审文件|待审清单|\.needs-review|pending review|stop-gate pending/i;

function drainPendingAdvises(root, conversationId) {
  const cid = String(conversationId || 'default');
  const now = Date.now();
  const raw = readAdviseQueue(root);
  if (Object.keys(raw).length === 0) return [];
  const queue = pruneAdviseQueue(raw, now);
  const rec = queue[cid];
  const popped = rec ? rec.items : [];
  if (rec) {
    delete queue[cid];
    writeAdviseQueue(root, queue);
  } else if (Object.keys(queue).length !== Object.keys(raw).length) {
    writeAdviseQueue(root, queue);
  }
  if (popped.length === 0) return [];

  let pendingReviewCount = null;
  return popped.filter((it) => {
    if (it.source === 'stop-gate' && STOP_GATE_REVIEW_ADVISE_RE.test(it.text)) {
      if (pendingReviewCount === null) pendingReviewCount = readPendingReviewFiles(root).length;
      if (pendingReviewCount === 0) return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Lifecycle Event Handlers
// ---------------------------------------------------------------------------

function handleSessionStart(root, gs, ceilingValue) {
  const msgs = [];

  if (fs.existsSync(path.join(root, '.agents', '.runtime', 'install.marker'))) {
    msgs.push('⚠️ 上次 agy-base 安装未完成（存在 .agents/.runtime/install.marker）：请重跑 setup.ps1 或 setup.sh 补装。');
  }

  // Millisecond self-healing: repair `.agents/skills -> .claude/skills` link & regenerate `.agents/agents/*.md` on drift
  selfHealSkillsLink(root);
  selfHealGeneratedAgents(root);

  const worker = isCcbWorker();
  const ccbMemoryMsgs = loadCcbMemoryMessages(root);
  if (ccbMemoryMsgs.length) msgs.push(...ccbMemoryMsgs);
  const hasCcHooks = fs.existsSync(path.join(root, '.claude', 'hooks'));
  if (!hasCcHooks) {
    msgs.push('⚠️ 当前项目尚未安装上游 cc-base（缺失 .claude/hooks），已加载 .agents/ 桥接壳；装入 cc-base 后下次会话将自动完成链接与子代理自愈。');
  } else {
    const startHooks = worker
      ? [['session-rules-banner', 5000]]
      : [['check-evolution', 10000], ['session-rules-banner', 5000]];
    for (const [name, timeout] of startHooks) {
      const r = runClaudeHook(root, name, { source: 'startup' }, timeout, ceilingValue);
      msgs.push(...extractContext(r.json));
    }

    if (gs.inheritedParentGit) {
      msgs.push(
        'ℹ️ Git 边界提示：当前目录尚未独立执行 git init（检测到外层父目录存在 Git 仓库，已启用 GIT_CEILING_DIRECTORIES 隔离防串仓）。后续如需提交，请先在当前项目根目录执行 git init。',
      );
    } else if (!worker) {
      const r = runClaudeHook(root, 'recap-on-dirty', { source: 'startup' }, 5000, ceilingValue);
      msgs.push(...extractContext(r.json));
    }
  }

  if (msgs.length) {
    emit({
      injectSteps: [
        { systemMessage: { systemMessage: msgs.join('\n\n') } },
      ],
    });
  } else {
    emit({});
  }
}

function handlePreInvocation(root, ev, ceilingValue) {
  if (isSubagentEvent(ev)) {
    emit({});
    return;
  }
  const prompt = String(ev.lastUserInput || '');
  const msgs = [];

  // Drain any queued advises from prior PreToolUse / Stop hooks for this conversation
  const advises = drainPendingAdvises(root, ev.conversationId);
  for (const item of advises) {
    msgs.push(`📋 治理提醒（${item.source}）：${item.text}`);
  }

  // ③ Compensate missing `UserPromptExpansion` (`release-gate.mjs`) on `/release-builder`, deduplicated per (prompt, pending)
  if (/(?:^|\s)\/release-builder(?:\s|$)/.test(prompt)) {
    const pending = readPendingReviewFiles(root);
    if (shouldRunReleaseGate(root, ev.conversationId, prompt, pending)) {
      if (pending.length > 0) {
        const blockMsg = [
          `⛔ [agy-release-gate] 发布前置阻断警告：检测到 .claude/.needs-review 仍有 ${pending.length} 个待审文件未清零（${pending.slice(0, 10).join('、')}${pending.length > 10 ? ' 等' : ''}）！`,
          'Antigravity 无 UserPromptExpansion 硬拦截事件，主 Agent 严禁在待审未清时推进 /release-builder 发布流程：请立即停止发布，先派独立 code-reviewer 完成审查闭环（通过后写入 clean），再重新执行 /release-builder。',
        ].join('\n');
        appendGateBlockLog(root, 'agy-release-gate', blockMsg);
        msgs.push(blockMsg);
      } else {
        msgs.push(RELEASE_REMINDER_CTX);
      }
    }
  } else if (!isCcbWorker() && shouldRunPromptCheck(root, ev.conversationId, prompt)) {
    const r = runClaudeHook(root, 'detect-feedback-signal', { prompt }, 5000, ceilingValue);
    msgs.push(...extractContext(r.json));
  }

  if (msgs.length) {
    emit({
      injectSteps: [
        { systemMessage: { systemMessage: msgs.join('\n\n') } },
      ],
    });
  } else {
    emit({});
  }
}

function handlePreToolUse(root, ev, rawStdin, gs, ceilingValue) {
  if (rawStdin.trim() && ev === null) {
    const why = '⛔ [agy-safety-floor] Hook stdin 非空但 JSON 解析失败（疑似管道截断），安全地板阻断执行。';
    appendGateBlockLog(root, 'agy-safety-floor', why);
    emit({ decision: 'deny', reason: why });
    return;
  }

  const tc = (ev && ev.toolCall && typeof ev.toolCall === 'object') ? ev.toolCall : {};
  const toolName = String(tc.name || '');
  const args = (tc.args && typeof tc.args === 'object') ? tc.args : {};
  const subagent = isSubagentEvent(ev);
  const agentFields = subagent ? { agent_id: String(ev.conversationId || 'subagent') } : {};

  if (toolName === 'read_file' || toolName === 'view_file') {
    const filePath = String(args.Path || args.path || args.file_path || args.AbsolutePath || '');
    if (isSecretReadPath(filePath, root)) {
      const reason = `⛔ [agy-secret-guard] 密钥/凭据文件禁止读取（对齐 cc-base permissions.deny）：${filePath}`;
      appendGateBlockLog(root, 'agy-secret-guard', reason);
      emit({ decision: 'deny', reason });
      return;
    }
    emit({ decision: 'allow' });
    return;
  }

  if (
    toolName === 'write_file' || toolName === 'edit_file' ||
    toolName === 'write_to_file' || toolName === 'replace_file_content'
  ) {
    const rawFilePath = String(args.Path || args.path || args.file_path || args.TargetFile || '');
    if (isSecretWritePath(rawFilePath, root)) {
      const reason = `⛔ [agy-secret-guard] 密钥/凭据文件禁止写入（对齐 cc-base 权限红线）：${rawFilePath}`;
      appendGateBlockLog(root, 'agy-secret-guard', reason);
      emit({ decision: 'deny', reason });
      return;
    }
    const normPath = normalizeWriteTarget(rawFilePath, root);
    if (isHostFrameworkPath(normPath) || isCcbWorker()) {
      emit({ decision: 'allow' });
      return;
    }
    const payload = {
      tool_name: (toolName === 'write_file' || toolName === 'write_to_file') ? 'Write' : 'Edit',
      tool_input: { file_path: normPath || rawFilePath },
      ...agentFields,
    };
    const r = runClaudeHook(root, 'no-direct-code-guard', payload, 5000, ceilingValue);
    if (r.status === 2) {
      emit({ decision: 'deny', reason: cleanReason(r.stderr || r.stdout, 'no-direct-code-guard 拦截') });
      return;
    }
    if (!subagent && r.status === 0) {
      const adviseText = r.stderr.trim() || extractContext(r.json).join('\n');
      if (adviseText) {
        enqueuePendingAdvise(root, ev.conversationId, 'no-direct-code-guard', adviseText);
      }
    }
    emit({ decision: 'allow' });
    return;
  }

  if (toolName === 'run_command') {
    const cmd = String(args.CommandLine || args.command || '');

    // ④ Unconditional cross-platform Bash + PowerShell + CMD safety floor (F-05)
    const dangerHit = checkDangerousCommand(cmd);
    if (dangerHit) {
      const reason = `⛔ [dangerous-command-guard] ${dangerHit}`;
      appendGateBlockLog(root, 'dangerous-command-guard', dangerHit);
      emit({ decision: 'deny', reason });
      return;
    }

    const { reason: secretHit, skipLegacyPosixSecretGuard } = checkSecretExfilWithMeta(cmd);
    if (secretHit) {
      const reason = `⛔ [secret-exfil-guard] ${secretHit}`;
      appendGateBlockLog(root, 'secret-exfil-guard', secretHit);
      emit({ decision: 'deny', reason });
      return;
    }

    const payload = {
      tool_name: 'Bash',
      tool_input: { command: cmd },
      ...agentFields,
    };
    const commitRoot = resolveGitCommitRoot(cmd, root);
    const commitCeiling = commitRoot === root ? ceilingValue : '';

    // F-03: Block accidental `git commit` into an unowned outer parent `.git`
    if (commitRoot === root && gs.inheritedParentGit && /(?:^|[\s;&|()])git(?:\.exe)?(?:\s+-\S+(?:\s+\S+)?)*\s+commit(?:\s|$)/i.test(cmd)) {
      const reason = `⛔ [git-boundary-guard] 当前目录（${root}）尚未独立执行 git init，直接 git commit 会越界提交到外层父仓库（${gs.topLevel}）。请先在当前项目根目录执行 git init。`;
      appendGateBlockLog(root, 'git-boundary-guard', reason);
      emit({ decision: 'deny', reason });
      return;
    }

    const bashHooks = [
      ...(skipLegacyPosixSecretGuard ? [] : [['secret-exfil-guard', root, 5000, ceilingValue]]),
      ['dangerous-pkill-guard', root, 5000, ceilingValue],
      ['pre-commit-check', commitRoot, 30000, commitCeiling],
      ['kill-dev-ports', root, 10000, ceilingValue],
    ];
    for (const [name, targetRoot, timeout, ceil] of bashHooks) {
      if (targetRoot !== root && !fs.existsSync(path.join(targetRoot, '.claude', 'hooks', `${name}.mjs`))) {
        continue;
      }
      const r = runClaudeHook(targetRoot, name, payload, timeout, ceil);
      const blockedJson = r.json.find((o) => o.decision === 'block');
      if (r.status === 2 || blockedJson) {
        emit({
          decision: 'deny',
          reason: cleanReason((blockedJson && blockedJson.reason) || r.stderr || r.stdout, `${name} 拦截`),
        });
        return;
      }
    }

    if (ASK_PUBLISH_RE.test(cmd)) {
      if (isCcbWorker()) {
        const reason = '⛔ [agy-publish-guard] CCB Worker 无人值守模式禁止直接触发外部不可逆发布（gh release / npm publish / docker push）及审批弹窗：请落盘 READY-TO-PUBLISH.md 交回 Commander / 次日人工放行。';
        appendGateBlockLog(root, 'agy-publish-guard', reason);
        emit({ decision: 'deny', reason });
        return;
      }
      emit({
        decision: 'force_ask',
        reason: 'HIGH 档发布命令（gh release / npm publish / docker push），对齐 cc-base permissions.ask，须用户显式批准。',
      });
      return;
    }
    emit({ decision: 'allow' });
    return;
  }

  if (toolName === 'invoke_subagent') {
    if (isCcbWorker()) {
      emit({ decision: 'allow' });
      return;
    }
    const payload = {
      tool_name: 'Agent',
      tool_input: {
        subagent_type: String(args.TypeName || args.subagent_type || ''),
        prompt: String(args.Prompt || args.prompt || ''),
        description: String(args.Role || args.description || ''),
      },
    };
    const r = runClaudeHook(root, 'tdd-gate', payload, 5000, ceilingValue);
    if (r.status === 2) {
      emit({ decision: 'deny', reason: cleanReason(r.stderr || r.stdout, 'tdd-gate 拦截') });
      return;
    }
    if (!subagent && r.status === 0) {
      const adviseText = extractContext(r.json).join('\n') || r.stderr.trim();
      if (adviseText) {
        enqueuePendingAdvise(root, ev.conversationId, 'tdd-gate', adviseText);
      }
    }
    emit({ decision: 'allow' });
    return;
  }

  emit({ decision: 'allow' });
}

function handlePostToolUse(root, ev, gs, ceilingValue) {
  const tc = (ev && ev.toolCall && typeof ev.toolCall === 'object') ? ev.toolCall : {};
  const toolName = String(tc.name || '');
  const args = (tc.args && typeof tc.args === 'object') ? tc.args : {};
  const subagent = isSubagentEvent(ev);
  const agentFields = subagent ? { agent_id: String(ev.conversationId || 'subagent') } : {};

  if (toolName === 'run_command') {
    if (isCcbWorker()) {
      emit({});
      return;
    }
    const cmd = String(args.CommandLine || args.command || '');
    const commitRoot = resolveGitCommitRoot(cmd, root);
    if (commitRoot === root && gs.inheritedParentGit) {
      emit({});
      return;
    }
    const commitCeiling = commitRoot === root ? ceilingValue : '';
    if (commitRoot === root || fs.existsSync(path.join(commitRoot, '.claude', 'hooks', 'auto-push.mjs'))) {
      runClaudeHook(commitRoot, 'auto-push', {
        tool_name: 'Bash',
        tool_input: { command: cmd },
        ...agentFields,
      }, 15000, commitCeiling);
    }
  } else if (
    toolName === 'write_file' || toolName === 'edit_file' ||
    toolName === 'write_to_file' || toolName === 'replace_file_content'
  ) {
    const rawFilePath = String(args.Path || args.path || args.file_path || args.TargetFile || '');
    const normPath = normalizeWriteTarget(rawFilePath, root);
    const payload = {
      tool_name: (toolName === 'write_file' || toolName === 'write_to_file') ? 'Write' : 'Edit',
      tool_input: { file_path: normPath || rawFilePath },
      ...agentFields,
    };
    // ⑤ `.agents/` self paths never mark `.claude/.needs-review` (F-08)
    if (!isHostFrameworkPath(normPath)) {
      runClaudeHook(root, 'mark-review-needed', payload, 3000, ceilingValue);
    }
    runClaudeHook(root, 'record-authorship', payload, 10000, ceilingValue);
  }

  emit({});
}

function handleStop(root, ev, gs, ceilingValue) {
  if (isCcbWorker()) {
    emit({ decision: 'allow' });
    return;
  }
  if (isSubagentEvent(ev)) {
    emit({ decision: 'allow' });
    return;
  }
  if (ev && ev.fullyIdle === false) {
    emit({ decision: 'allow' });
    return;
  }
  if (ev && ev.terminationReason && ev.terminationReason !== 'NO_TOOL_CALL') {
    emit({ decision: 'allow' });
    return;
  }
  if (Number((ev && ev.executionNum) || 0) >= STOP_MAX_EXECUTIONS) {
    emit({ decision: 'allow' });
    return;
  }

  const stopHooks = gs.inheritedParentGit
    ? ['stop-gate']
    : ['stop-gate', 'three-file-sync-gate'];
  const blockReasons = [];
  for (const name of stopHooks) {
    const r = runClaudeHook(root, name, {}, 5000, ceilingValue);
    for (const o of r.json) {
      if (o.decision === 'block' && o.reason) {
        blockReasons.push(String(o.reason));
      } else if (o.systemMessage) {
        const sysText = String(o.systemMessage).trim();
        if (sysText) {
          say(`[agy-stop-advise] ${sysText}`);
          enqueuePendingAdvise(root, ev.conversationId, name, sysText);
        }
      }
    }
  }

  if (blockReasons.length > 0) {
    emit({ decision: 'continue', reason: blockReasons.join('\n') });
  } else {
    emit({ decision: 'allow' });
  }
}

const isMain = Boolean(
  process.argv[1] &&
  resolveRealOrSelf(META_SCRIPT_PATH) === resolveRealOrSelf(process.argv[1]),
);
if (isMain) {
  const rawStdin = readStdinRaw();
  const ev = parseStdinJson(rawStdin);
  const safeEv = ev || {};
  const mode = process.argv[2] || String(safeEv.hookEventName || '');
  if (shouldYieldToPrimaryAdapter(safeEv)) {
    if (mode === 'PreToolUse' || mode === 'Stop') {
      emit({ decision: 'allow' });
    } else {
      emit({});
    }
    process.exit(0);
  }
  const root = resolveProjectRoot(safeEv);
  const gs = inspectGitState(root);
  const ceilingValue = applyGitCeilingIfInherited(root, gs);

  switch (mode) {
    case 'SessionStart':
      handleSessionStart(root, gs, ceilingValue);
      break;
    case 'PreInvocation':
      handlePreInvocation(root, safeEv, ceilingValue);
      break;
    case 'PreToolUse':
      handlePreToolUse(root, ev, rawStdin, gs, ceilingValue);
      break;
    case 'PostToolUse':
      handlePostToolUse(root, safeEv, gs, ceilingValue);
      break;
    case 'Stop':
      handleStop(root, safeEv, gs, ceilingValue);
      break;
    default:
      emit({});
      break;
  }
}
