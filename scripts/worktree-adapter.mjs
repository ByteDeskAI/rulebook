// Local exec provider. Only the caller's Git registration is in scope.
import {execFileSync} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {projectEnabled as enrolled} from '../lib/config.mjs';
import {canonicalTarget,WORKTREE_TEMPLATE as template} from '../lib/worktree-path.mjs';
import {spiContractDir} from '../lib/spi-directory.mjs';
import {worktreeLock} from '../lib/invariants.mjs';
/** @import {Input,Outcome,Response,Registration} from '../lib/worktree-provider-contracts.mjs' */

const contract='worktree-lifecycle@1';
/** @param {unknown} value @returns {value is Input} */
function request(value) {
  return !!value && typeof value==='object' && 'id' in value && typeof value.id==='string' &&
    'contract' in value && value.contract===contract && 'op' in value && typeof value.op==='string' &&
    'context' in value && !!value.context && typeof value.context==='object' && 'workspace' in value.context &&
    typeof value.context.workspace==='string' && isAbsolute(value.context.workspace) &&
    'params' in value && !!value.params && typeof value.params==='object' && 'template' in value.params && value.params.template===template &&
    (!('name' in value.params) || typeof value.params.name==='string') &&
    (!('source' in value.params) || typeof value.params.source==='string');
}
/** @param {string} dir @param {...string} args @returns {string} */
function git(dir,...args) {
  return execFileSync('git',['-C',dir,...args],{encoding:'utf8',timeout:10000,stdio:['ignore','pipe','pipe']});
}
/** @param {string} dir @returns {Registration[]} */
function registrations(dir) {
  return git(dir,'worktree','list','--porcelain','-z').trimEnd().split('\0\0').filter(Boolean).map(raw=>{
    const fields=raw.split('\0');
    return {path:fields[0]?.slice(9) ?? '',locked:fields.some(line=>/^locked(?: |$)/.test(line)),
      branch:fields.find(line=>line.startsWith('branch '))?.slice(7) ?? ''};
  });
}
/** Keep ownership outside the working files so ordinary edits cannot confer cleanup rights.
 * @param {string} checkout @returns {string} */
function ownerFile(checkout) {
  return join(git(checkout,'rev-parse','--absolute-git-dir').trim(),'rulebook-owner');
}
/** @param {string} source @returns {void} */
function ensureIdle(source) {
  const occupants=execFileSync('lsof',['-a','-d','cwd','-Fn'],{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']});
  if (!occupants.includes('n/') || occupants.split('\n').some(entry=>entry==='n'+source || entry.startsWith('n'+source+sep))) {
    throw new Error('Cannot confirm the worktree is idle');
  }
  if (git(source,'status','--porcelain','--untracked-files=all').trim()) throw new Error('Dirty worktree');
}
/** @param {Input} input @returns {Outcome} */
function run(input) {
  const root=realpathSync(input.context.workspace);
  if (!enrolled(root) || realpathSync(process.cwd())!==root) throw new Error('Inactive workspace');
  const [main,...linked]=registrations(root);
  if (!main || !enrolled(main.path)) throw new Error('Main checkout is inactive');
  if (worktreeLock(root,null)?.value!==template) throw new Error('Missing lock');
  const repo=basename(main.path);
  const home=realpathSync(homedir());
  const base=join(home,'.worktrees');
  /** @param {string} dir */
  const canonical=dir=>canonicalTarget({base:main.path,target:dir},home,template);
  if (input.op==='scan') {
    const count=linked.filter(item=>!canonical(item.path) && enrolled(item.path)).length;
    return {message:count ? String(count)+' worktree(s) outside the locked layout. Review with wt_scan_rogues.' : ''};
  }
  const source=input.params.source;
  const name=input.params.name ?? basename(source ?? '');
  const target=join(base,repo,name);
  if (basename(target)!==name || !canonical(target) || [base,dirname(target),target].some(part=>
    lstatSync(part,{throwIfNoEntry:false})?.isSymbolicLink())) throw new Error('Expected a canonical task slug and unlinked destination');
  if (input.op==='create') {
    if (existsSync(target) || root!==main.path) throw new Error('Destination exists or creation requested from a linked checkout');
    const branch='rulebook/'+name;
    if (git(root,'branch','--list',branch).trim()) throw new Error('Branch already exists');
    const cli=process.argv[2];
    if (!cli || !isAbsolute(cli)) throw new Error('Worktrees CLI required');
    const raw=execFileSync(process.execPath,[cli,'create','--repo',root,'--slug',name,
      '--branch',branch,'--base','HEAD','--no-env','--worktrees-root',base],
      {encoding:'utf8',timeout:26000,stdio:['ignore','pipe','pipe']});
    const result=/** @type {unknown} */ (JSON.parse(raw));
    if (!result || typeof result!=='object' || !('ok' in result) || result.ok!==true ||
        !('createdPath' in result) || result.createdPath!==target ||
        !registrations(root).some(item=>item.path===target && item.branch==='refs/heads/'+branch)) throw new Error('Unverified creation');
    writeFileSync(ownerFile(target),git(target,'rev-parse','HEAD'),{flag:'wx',mode:0o600});
    return {message:'Created worktree',path:target};
  }
  const record=linked.find(item=>item.path===source);
  if (!source || !record || record.locked || !record.branch || !enrolled(source)) throw new Error('Missing, locked, detached or inactive source');
  if (input.op==='remove') {
    if (source!==target || record.branch!=='refs/heads/rulebook/'+name) throw new Error('Not a Rulebook branch');
    const head=git(source,'rev-parse','HEAD');
    if (readFileSync(ownerFile(source),'utf8')!==head || git(main.path,'rev-parse','HEAD')!==head) {
      return {message:'Retained for post-merge cleanup'};
    }
    ensureIdle(source);
    git(main.path,'worktree','remove',source);
    git(main.path,'branch','-d','rulebook/'+name);
    return {message:'Removed unchanged worktree'};
  }
  if (input.op!=='preview' && input.op!=='adopt') throw new Error('Unknown operation');
  if (source===root || canonical(source) || /\/(?:\.codex|\.claude|\.gemini)\//.test(source) ||
      existsSync(target)) throw new Error('Current, managed or conflicting worktree');
  ensureIdle(source);
  if (input.op==='preview') return {message:'Preview only',path:target};
  mkdirSync(dirname(target),{recursive:true});
  git(main.path,'worktree','move',source,target);
  return {message:'Adopted worktree',path:target};
}
/** @param {string} raw @returns {Response} */
function handle(raw) {
  let id='req';
  try {
    const data=/** @type {unknown} */ (JSON.parse(raw));
    if (!request(data)) throw new Error('Invalid worktree lifecycle request');
    id=data.id;
    return {id,ok:true,result:run(data)};
  } catch (error) {
    return {id,ok:false,result:{message:error instanceof Error?error.message:String(error)}};
  }
}
/** @param {string} cli @returns {string} */
function register(cli) {
  if (!cli || !lstatSync(cli).isFile()) throw new Error('Pass the path to the Worktrees CLI');
  const dir=join(spiContractDir(contract),'providers');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file=join(dir,'worktrees.json');
  const staging=file+'.'+process.pid;
  writeFileSync(staging,JSON.stringify({spiVersion:'0.2',contract,contractVersion:'1.0.0',id:'worktrees',
    features:['scan','preview','adopt','create','remove'],transport:'exec',
    exec:{command:process.execPath,args:[fileURLToPath(import.meta.url),resolve(cli)]}},null,2)+'\n',{mode:0o600,flag:'wx'});
  renameSync(staging,file);
  return file;
}
if (process.argv[2]==='register') process.stdout.write(register(process.argv[3] ?? '')+'\n');
else process.stdout.write(JSON.stringify(handle(readFileSync(0,'utf8')))+'\n');
