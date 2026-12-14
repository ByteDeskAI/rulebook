import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {declarations, GENERATED_PREFIX, invariantConflicts, invariantViolation, planProjections} from './compiler.mjs';
import {parseFrontmatter} from './frontmatter.mjs';
import {planGlobalProjections} from './global.mjs';
import {projectEnabled} from './config.mjs';
/** @import {Plan,Invariant} from './compiler-contracts.mjs' */

/** @param {string} root @param {Plan} plan @param {NodeJS.ProcessEnv} env @returns {Invariant[]} */
export function effectiveInvariants(root,plan,env) {
  if (!projectEnabled(root)) return [];
  const global = planGlobalProjections(env);
  const inherited = global.installed ? global.validRules : [];
  const rules = [...inherited, ...plan.validRules];
  for (const issue of invariantConflicts(rules)) {
    if (plan.lockedViolations.some(existing=>existing.message === issue.message)) continue;
    plan.lockedViolations.push(issue);
    plan.errors.push(issue.message);
  }
  return declarations(rules);
}

/** @param {string} root @param {string|null} harness @param {NodeJS.ProcessEnv} [env] @returns {Invariant|null} */
export function worktreeLock(root,harness,env=process.env) {
  if (!projectEnabled(root,harness)) return null;
  const plan = planProjections(root);
  return effectiveInvariants(root,plan,env).find(item=>item.locked && item.key==='worktree.root' &&
    (!harness || item.harnesses.includes(harness))) ?? null;
}

/** @param {string|null} root @param {string} cwd @param {string|null} harness @param {NodeJS.ProcessEnv} [env] @returns {import('./policy-contracts.mjs').CommandContext} */
export function commandContext(root,cwd,harness,env=process.env) {
  return {cwd,home:env['HOME'] ?? os.homedir(),...(root ? {workspace:root,lockedTemplate:worktreeLock(root,harness,env)?.value ?? null} : {})};
}

/** @param {string} root @returns {string[]} */
function nativeFiles(root) {
  const files = ['AGENTS.md','AGENTS.override.md','CLAUDE.md','.github/copilot-instructions.md'];
  for (const dir of ['.claude/rules','.agents/rules','.github/instructions']) {
    const folder = path.join(root,dir);
    if (!fs.lstatSync(folder,{throwIfNoEntry:false})?.isDirectory()) continue;
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      if (entry.isFile() && entry.name.endsWith('.md')) files.push(dir+'/'+entry.name);
    }
  }
  return files.sort();
}

/** Only explicit metadata is authoritative. Prose produces evidence for review.
 * @param {string} root @param {Plan} plan @param {NodeJS.ProcessEnv} env @returns {Invariant[]}
 */
export function inspectInvariants(root,plan,env) {
  const items = effectiveInvariants(root,plan,env);
  const locks = items.filter(item=>item.locked);
  if (!locks.length) return items;
  const realRoot = fs.realpathSync(root);
  for (const file of nativeFiles(root)) {
    const name = path.join(root,file);
    if (!fs.lstatSync(name,{throwIfNoEntry:false})?.isFile() ||
      fs.realpathSync(name) !== path.join(realRoot,file)) continue;
    const raw = fs.readFileSync(name,'utf8');
    if (raw.startsWith(GENERATED_PREFIX)) continue;
    const parsed = parseFrontmatter(raw);
    const values = parsed.data.invariants;
    for (const lock of locks) {
      if (Array.isArray(values)) for (const pair of values) {
        if (typeof pair !== 'string' || !pair.startsWith(lock.key+'=')) continue;
        const actual = pair.slice(lock.key.length+1);
        if (actual === lock.value) continue;
        const line = raw.slice(0,raw.indexOf(lock.key)).split('\n').length;
        const issue = invariantViolation(lock,file,actual,line);
        if (plan.errors.includes(issue.message)) continue;
        plan.lockedViolations.push(issue);
        plan.errors.push(issue.message);
      }
      if (lock.key !== 'worktree.root') continue;
      let fenced = false;
      let managed = false;
      for (const [index,line] of raw.split('\n').entries()) {
        if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
        if (line.includes('<!-- rulebook:begin -->')) managed = true;
        if (line.includes('<!-- rulebook:end -->')) managed = false;
        if (fenced || managed || /^\s*example:/i.test(line) || /\b(never|avoid|forbidden|do not|must not)\b/i.test(line)) continue;
        const candidate = /`([^`\s]*\.(?:worktrees|claude\/worktrees|codex\/worktrees)\/[^\s`]+)`/.exec(line)?.[1];
        if (!candidate || candidate.startsWith('~/.worktrees/') || candidate.startsWith('$HOME/.worktrees/')) continue;
        const warning = file+':'+(index+1)+': possible worktree.root conflict '+candidate+' (locked by '+lock.file+')';
        if (!plan.warnings.includes(warning)) plan.warnings.push(warning);
        break;
      }
    }
  }
  return items;
}
