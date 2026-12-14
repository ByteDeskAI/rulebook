import fs from 'node:fs';
import path from 'node:path';
import { resolveRepoRoot } from './config.mjs';
/** @import {GitTarget} from './policy-contracts.mjs' */

export const WORKTREE_TEMPLATE = '~/.worktrees/{repo}/{task}-{desc}';

/** @param {string} raw @param {string} base @param {string} home @returns {string} */
export function shellPath(raw,base,home) {
  return path.resolve(base, raw.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/,()=>home));
}

/** The destination follows Git options and is independent of branch and start point.
 * @param {string[]} argv @param {string} cwd @param {string} home @returns {GitTarget|null}
 */
export function gitTarget(argv,cwd,home) {
  let i = 0;
  while (argv[i] === 'env' || /^[A-Za-z_]\w*=/.test(argv[i] ?? '')) i++;
  if (path.basename(argv[i++] ?? '') !== 'git') return null;
  let base = cwd;
  let ambiguous = false;
  while (argv[i]?.startsWith('-')) {
    const flag = argv[i++];
    if (flag === '-C') base = shellPath(argv[i++] ?? '',base,home);
    else if (flag === '-c') i++;
    else if (flag === '--git-dir' || flag === '--work-tree') { ambiguous = true; i++; }
    else if (flag?.startsWith('--git-dir=') || flag?.startsWith('--work-tree=')) ambiguous = true;
  }
  if (argv[i++] !== 'worktree' || argv[i++] !== 'add') return null;
  while (argv[i]?.startsWith('-')) {
    const flag = argv[i++];
    if (flag === '--') break;
    if (flag === '-b' || flag === '-B' || flag === '--reason') i++;
  }
  const raw = argv[i];
  return {base,target:!raw || ambiguous ? '' : shellPath(raw,base,home)};
}

/** @param {string} root @returns {string} */
export function repositoryName(root) {
  const dot = path.join(root,'.git');
  if (fs.lstatSync(dot,{throwIfNoEntry:false})?.isFile()) {
    const ref = fs.readFileSync(dot,'utf8').trim().replace(/^gitdir:\s*/,'');
    const common = path.resolve(root,ref,'../..');
    if (path.basename(common)==='.git') return path.basename(path.dirname(common));
  }
  return path.basename(root);
}

/** @param {string} dir @param {string} candidate @returns {boolean} */
export function withinDirectory(dir,candidate) {
  if (!candidate || !path.isAbsolute(candidate)) return false;
  const rel = path.relative(dir,candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let cursor = candidate;
  for (;;) {
    if (fs.lstatSync(cursor,{throwIfNoEntry:false})?.isSymbolicLink()) return false;
    if (cursor === dir) return true;
    if (cursor === path.dirname(cursor)) return false;
    cursor = path.dirname(cursor);
  }
}

/** @param {GitTarget} git @param {string} home @param {string} template @returns {boolean} */
export function canonicalTarget(git,home,template) {
  const root = path.resolve(home,'.worktrees');
  if (template !== WORKTREE_TEMPLATE || !withinDirectory(root,git.target)) return false;
  const repo = repositoryName(resolveRepoRoot(git.base));
  return path.dirname(git.target) === path.join(root,repo) &&
    /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(path.basename(git.target));
}
