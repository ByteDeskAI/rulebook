import {realpathSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {discoverContractCandidates,getTransportCfg} from './spi-directory.mjs';
import {worktreeLock} from './invariants.mjs';
import {WORKTREE_TEMPLATE,canonicalTarget} from './worktree-path.mjs';
import {projectEnabled} from './config.mjs';
import os from 'node:os';
import path from 'node:path';
/** @import {WorktreeRequest,WorktreeResult,LifecycleSettings,LifecycleBinding} from './worktree-provider-contracts.mjs' */

const contract = 'worktree-lifecycle@1';

/** @param {string} root @param {NodeJS.ProcessEnv} env @returns {LifecycleBinding|null} */
function provider(root,env) {
  const found = discoverContractCandidates({contractId:contract,workspaceRoot:root,env,
    bindEnvVar:'HARNESS_SPI_BIND_WORKTREE_LIFECYCLE_V1',requiredFeatures:['scan','create','preview','adopt','remove']});
  const id = found.envVal ?? found.wsBind?.provider ?? found.userBind?.provider;
  const entry = id ? found.eligible.find(p=>p.id===id) : found.eligible[0];
  if (!entry) return null;
  const exec = getTransportCfg(entry.descriptor,'exec');
  return exec?.command ? {id:entry.id,command:exec.command,args:exec.args ?? []} : null;
}

/** Report capabilities without starting a provider or claiming the harness has loaded a hook.
 * @param {string} root @param {import('./compiler-contracts.mjs').Invariant[]} invariants
 * @param {NodeJS.ProcessEnv} env @returns {import('./worktree-provider-contracts.mjs').WorktreeCapability[]}
 */
export function worktreeCapabilities(root,invariants,env) {
  const locks=invariants.filter(item=>item.locked && item.key==='worktree.root');
  const harnesses=[...new Set(locks.flatMap(item=>item.harnesses))].filter(name=>projectEnabled(root,name));
  const binding=harnesses.length ? provider(root,env) : null;
  return harnesses.map(harness=>{
    const supported=locks.find(item=>item.harnesses.includes(harness))?.value===WORKTREE_TEMPLATE;
    const id=supported && binding ? binding.id : null;
    return {harness,provider:id,adoption:id?'explicit':'unavailable',
      shellHook:harness==='antigravity'?'run_command':['claude','codex'].includes(harness)?'Bash':null,
      nativeCreation:id && harness==='claude'?'session-settings':'unobserved'};
  });
}

/** @param {WorktreeRequest} request @param {NodeJS.ProcessEnv} [env] @returns {WorktreeResult} */
export function worktreeRequest(request,env=process.env) {
  const {root,op,harness,name,source} = request;
  const lock = worktreeLock(root,harness ?? null,env);
  if (!lock) return {ok:false,message:'No active worktree.root lock'};
  if (lock.value !== WORKTREE_TEMPLATE) return {ok:false,message:'Unsupported worktree.root template'};
  if (source && !projectEnabled(source)) return {ok:false,message:'Source checkout is not enabled'};
  const binding = provider(root,env);
  if (!binding) return {ok:false,message:'No worktree-lifecycle@1 provider registered'};
  const id = randomUUID();
  const input = JSON.stringify({spi:'0.2',contract,id,op,context:{workspace:root},params:{name,source,template:lock.value}});
  const result = spawnSync(binding.command,binding.args,{cwd:root,env,input,encoding:'utf8',
    timeout:op==='scan'?2500:30000,maxBuffer:128*1024});
  if (result.status===0) {
    try {
      /** @type {unknown} */
      const reply = JSON.parse(result.stdout);
      if (reply && typeof reply==='object' && 'id' in reply && reply.id===id &&
          'ok' in reply && typeof reply.ok==='boolean' && 'result' in reply &&
          reply.result && typeof reply.result==='object' && 'message' in reply.result &&
          typeof reply.result.message==='string') {
        const {message} = reply.result;
        if (!reply.ok || op==='scan' || op==='remove') return {ok:reply.ok,message};
        if ('path' in reply.result && typeof reply.result.path==='string' &&
            path.isAbsolute(reply.result.path) && path.basename(reply.result.path)===name &&
            canonicalTarget({base:root,target:reply.result.path},realpathSync(env['HOME'] ?? os.homedir()),lock.value)) {
          return {ok:true,message,path:reply.result.path};
        }
      }
    } catch { /* Non-protocol output is a failed operation. */ }
  }
  return {ok:false,message:'Invalid response or failed worktree provider: '+binding.id};
}

/** Ephemeral settings avoid replacing native creation in unrelated projects.
 * @param {string} root @param {NodeJS.ProcessEnv} [env] @returns {LifecycleSettings}
 */
export function claudeWorktreeSettings(root,env=process.env) {
  if (worktreeLock(root,'claude',env)?.value !== WORKTREE_TEMPLATE || !provider(root,env)) return {};
  const runner = fileURLToPath(new URL('../scripts/hook.mjs',import.meta.url));
  const command = [process.execPath,runner].map(part=>"'"+part.replaceAll("'","'\\''")+"'").join(' ');
  return {hooks:{
    WorktreeCreate:[{hooks:[{type:'command',command:command+' worktree-create --harness claude',timeout:35}]}],
    WorktreeRemove:[{hooks:[{type:'command',command:command+' worktree-remove --harness claude',timeout:35}]}],
  }};
}
