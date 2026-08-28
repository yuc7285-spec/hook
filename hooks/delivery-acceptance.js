#!/usr/bin/env node
/**
 * 交付验收 Stop hook（Claude Code）—— 优化版
 *
 * 触发时机：Claude 准备结束本轮（Stop）时运行。
 *
 * 规则：
 *   - 本轮改了代码/配置/文件，却没运行并说明验证结果 → 拦截（exit 2）。
 *   - 本轮改了就验证了（跑了测试/lint/typecheck 且未明显失败，或文本说明了结果）→ 放行。
 *   - 若验证命令明显失败、且最终文本没说明失败结果 → 也拦截。
 *   - stop_hook_active=true（已拦过一次）→ 重查后仍未见验证才放行，避免死循环。
 *
 * 豁免方式（任一即放行）：
 *   - 环境变量 CLAUDE_SKIP_DELIVERY_HOOK=1
 *   - 项目根存在 .claude/no-verify 文件
 *
 * stdin 输入（JSON）：{ session_id, transcript_path, stop_hook_active, cwd, ... }
 */
'use strict';

const fs = require('fs');
const path = require('path');

// 放行，但留下可观测原因（不再静默）。
function failOpen(msg) {
  if (msg) fs.writeSync(2,'[交付验收] ' + msg + '\n');
  process.exit(0);
}

// ---------- 1. 读取 hook 输入 ----------
let input;
try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  input = raw ? JSON.parse(raw) : {};
} catch (e) {
  process.exit(0);
}

const cwd = input.cwd || process.cwd();

// ---------- 2. 豁免判断 ----------
const skipEnv = String(process.env.CLAUDE_SKIP_DELIVERY_HOOK || '').trim();
if (/^(1|true|yes|on)$/i.test(skipEnv)) process.exit(0);
try {
  if (fs.existsSync(path.join(cwd, '.claude', 'no-verify'))) process.exit(0);
} catch (e) { /* cwd 无效则忽略，继续正常判断 */ }

const transcriptPath = input.transcript_path;
if (!transcriptPath) {
  failOpen('未提供 transcript_path，跳过检查（放行）。');
}

// Stop hook 输入里的最终回复文本。transcript 异步写盘、可能滞后，
// 官方建议用 last_assistant_message 拿本轮最终回复，比读 transcript 更可靠。
function finalAssistantText() {
  const m = input.last_assistant_message;
  if (!m) return '';
  if (typeof m === 'string') return m;
  if (Array.isArray(m)) {
    return m
      .map((b) => (b && typeof b.text === 'string') ? b.text : (typeof b === 'string' ? b : ''))
      .join('\n');
  }
  return '';
}

// ---------- 3. 解析 transcript（JSONL，每行一条消息） ----------
let entries = [];
let badLines = 0;
try {
  const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try {
      entries.push(JSON.parse(t));
    } catch (_) {
      badLines++;
    }
  }
} catch (e) {
  failOpen('无法读取 transcript（' + e.code + '），跳过检查（放行）。');
}
if (badLines > 0) {
  fs.writeSync(2,'[交付验收] 有 ' + badLines + ' 行 transcript 解析失败，已跳过。\n');
}

function blocksOf(entry) {
  const c = entry && entry.message && entry.message.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}

// 最后一条“真实用户输入”是本轮起点（工具结果消息不算）。
function isRealUserPrompt(entry) {
  if (!entry || entry.type !== 'user') return false;
  const bs = blocksOf(entry);
  if (bs.some((b) => b && b.type === 'tool_result')) return false;
  return bs.some((b) => b && b.type === 'text' && String(b.text || '').trim());
}

let start = 0;
for (let i = 0; i < entries.length; i++) {
  if (isRealUserPrompt(entries[i])) start = i;
}
const turn = entries.slice(start);

// ---------- 4. 收集工具结果，供“验证命令→结果”关联 ----------
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((x) => (x && typeof x.text === 'string') ? x.text : (typeof x === 'string' ? x : ''))
      .join('\n');
  }
  return '';
}

const resultText = {};
for (const entry of turn) {
  if (!entry || entry.type !== 'user') continue;
  for (const b of blocksOf(entry)) {
    if (b && b.type === 'tool_result' && b.tool_use_id) {
      resultText[b.tool_use_id] = textOf(b.content);
    }
  }
}

// ---------- 5. 判定信号 ----------
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// 会改动文件/配置的 shell 命令（辅助信号）。
const MUTATE_CMD = /(^|[;&|]\s*)(cp|mv|rm|touch|mkdir|rmdir|tee|install)\b|\bgit\s+(mv|rm|stash|apply|cherry-pick|rebase|merge|reset|restore|clean)\b|\b(npm|yarn|pnpm|bun)\s+(install|i|add|remove|rm|uninstall|ci|up|upgrade)\b|\bsed\s+-i\b/i;

// 执行验证的命令。
const VERIFY_CMD = /\b(npm|yarn|pnpm|bun|npx)\s+(run\s+)?(test|tests|typecheck|type-check|lint|check|verify|build)\b|\bpytest\b|\bunittest\b|\bgo\s+(test|vet)\b|\bcargo\s+(test|clippy|check|build)\b|\bmake\s+(test|check|lint|build|verify)\b|\btsc\b|\beslint\b|\bflake8\b|\bmypy\b|\bruff\b|\bpyright\b|\bjest\b|\bvitest\b|\bphpunit\b|\bphpstan\b|\bdotnet\s+test\b|\bplaywright\s+test\b|\bcypress\b|\btypecheck\b|\btype-check\b|\blint\b|\b(grep|rg|git\s+grep)\b[^\n]*(TODO|FIXME|XXX)/i;

// 文本中“说明验证结果”（通过或失败都算已说明）。
const VERIFY_TEXT = /tests?\s+(pass(ed|ing)?|ok|fail(ed|s)?|成功|通过|失败)|测试\s*(通过|成功|失败)|lint\s*(pass|ok|clean|fail|通过|失败)|type-?check\s*(pass|fail|通过|失败)|类型检查\s*(通过|成功|失败)|验证\s*(通过|成功|完成|失败)|校验\s*(通过|成功|失败)|编译\s*(通过|成功|失败)|build\s*(pass|success|succeed|fail|通过|成功|失败)|no\s+(new\s+)?(errors?|warnings?|TODOs?|issues?)\b|TODO\s*(无|没有|none|clear|完成|通过)|all\s+tests?\s+pass|\d+\s+passed/i;

// 验证命令里“搜索 TODO/FIXME”的命令（grep/rg 的 exit 1 = 没匹配 = 成功）。
const TODO_SEARCH_CMD = /\b(grep|rg|git\s+grep)\b[^\n]*(TODO|FIXME|XXX)/i;

// 结果正文里“明显失败”的强信号（已避开 “0 failed / no errors” 等）。
const FAILURE_CONTENT = /\b[1-9]\d*\s+(failed|failures?|errors?|problems?)\b|(^|\s)FAIL(ED|URE)?(\s|$)|AssertionError|Traceback|\bnot ok\b|command (failed|not found)|\bfatal\b|Segmentation fault|SyntaxError|TypeError|ReferenceError|RangeError|[✗✘❌✖]/i;

let changed = false;
let verifyRan = false;
let verifyFailed = false;
let textReports = false;

for (const entry of turn) {
  if (!entry || entry.type !== 'assistant') continue;
  for (const b of blocksOf(entry)) {
    if (!b) continue;
    if (b.type === 'tool_use') {
      const name = b.name || '';
      if (FILE_TOOLS.has(name)) {
        changed = true;
      } else if (name === 'Bash') {
        const cmd = (b.input && b.input.command) || '';
        if (MUTATE_CMD.test(cmd)) changed = true;
        if (VERIFY_CMD.test(cmd)) {
          verifyRan = true;
          const r = (b.id && resultText[b.id]) ? resultText[b.id] : '';
          // 真实 Bash 结果：非零退出时以 “Exit code N” 开头，成功则无此前缀。
          const contentFail = FAILURE_CONTENT.test(r);
          const em = r.match(/^\s*Exit code\s*(\d+)/i);
          const exitCode = em ? parseInt(em[1], 10) : 0;
          const isTodoSearch = TODO_SEARCH_CMD.test(cmd);
          const exitFail = isTodoSearch ? exitCode >= 2 : exitCode >= 1;
          if (contentFail || exitFail) verifyFailed = true;
        }
      }
    } else if (b.type === 'text') {
      if (VERIFY_TEXT.test(String(b.text || ''))) textReports = true;
    }
  }
}

// 已验证 = 最终回复文本说明结果，或（跑过验证命令且没有明显失败）。
const finalText = finalAssistantText();
const verified = textReports || VERIFY_TEXT.test(finalText) || (verifyRan && !verifyFailed);

// ---------- 6. 判定 ----------
if (!changed || verified) {
  process.exit(0);
}

// changed && !verified
if (input.stop_hook_active === true) {
  fs.writeSync(2,
    '[交付验收] 本轮已拦截过一次，仍未见到验证结果；为避免死循环，本次放行（请人工确认）。\n'
  );
  process.exit(0);
}

const reason = verifyFailed
  ? '检测到验证命令出现失败（测试/lint/typecheck 未通过），但你没有说明失败结果'
  : '本轮修改了代码/配置/文件，但没有运行并说明验证结果';

fs.writeSync(2,
  '[交付验收拦截] ' + reason + '，不允许结束。\n' +
    '请继续工作，完成以下验证，并在最终回复里明确说明结果：\n' +
    '1. 运行测试（npm test / pytest / go test / cargo test 等），报告是否通过；\n' +
    '2. 运行 lint（npm run lint / eslint / flake8 等），报告是否干净；\n' +
    '3. 运行类型检查（tsc / npm run typecheck / mypy 等），报告是否通过；\n' +
    '4. 进行功能验证，说明验证结果；\n' +
    '5. 检查是否遗留 TODO/FIXME，说明检查结果。\n' +
    '完成并汇报以上结果后，才可以结束本轮。'
);
process.exit(2);
