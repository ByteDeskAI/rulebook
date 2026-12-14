import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, existsSync, writeFileSync, readFileSync, readdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {spawnSync,execFileSync} from 'node:child_process';
import {projectEnabled,saveProjectConfig,saveGlobalConfig,globalRulesDir,resolveRepoRoot} from '../lib/config.mjs';
import {bootstrapRulebook} from '../lib/bootstrap.mjs';
import {absorbHarnessChanges,adoptScope} from '../lib/adopt.mjs';
import {migrateRepo} from '../lib/migrator.mjs';
import {applySync,prepareRuleDraft,upsertRule,removeRule} from '../lib/compiler.mjs';
import {explainRules} from '../lib/hub-status.mjs';
import {auditRepo} from '../lib/auditor.mjs';
import {worktreeLock,commandContext} from '../lib/invariants.mjs';
import {WORKTREE_TEMPLATE as template,gitTarget,repositoryName} from '../lib/worktree-path.mjs';
import {evaluateGuardRequest} from '../lib/guard-provider.mjs';
import {parseFrontmatter,validateRuleFrontmatter} from '../lib/frontmatter.mjs';
import {validatePolicyDocument,evaluateCommandAgainstPolicies,compileCodexStarlarkPolicy,computeClaudeSettingsPermissions,upsertPolicy,removePolicy} from '../lib/policy.mjs';
import type {Policy} from '../lib/policy-contracts.mjs';
import {claudeWorktreeSettings,worktreeRequest} from '../lib/worktree-provider.mjs';
import {pullHubRules} from '../lib/hub-pull.mjs';
import {subscribeToHub} from '../lib/hub-subscriptions.mjs';
interface Fixture {root:string;home:string;env:NodeJS.ProcessEnv}
function put(file:string,body:string):void {
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,body);
}
function fixture(t:TestContext):Fixture {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'invariant-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'example');
  mkdirSync(root);
  const env:NodeJS.ProcessEnv={...process.env,HOME:home,USERPROFILE:home,RULEBOOK_HOME:join(home,'state'),
    HARNESS_SPI_HOME:join(home,'spi'),HARNESS_SPI_BIND_POLICY_GUARD_V1:'builtin',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'};
  return {root,home,env};
}
function hook(f:Fixture,event:string,body:object,harness='claude',code=0):string {
  const result=spawnSync(process.execPath,[resolve('scripts/hook.mjs'),event,'--harness',harness],{
    cwd:f.root,env:f.env,encoding:'utf8',input:JSON.stringify(body),
  });
  assert.equal(result.status,code,result.stderr);
  return result.stdout;
}
const rule='---\nmode: always\nlocked: true\ninvariants: { worktree.root: "'+template+'" }\n---\n# Location\n';

test('no automatic enrollment, side effects, guard decisions or inherited enforcement outside opted-in checkouts',t=>{
  const f=fixture(t);
  const {root,env,home}=f;
  mkdirSync(join(root,'.git'));
  saveGlobalConfig({global:{installed:true},autoInit:{enabled:true}},env);
  put(join(globalRulesDir(env),'location.md'),rule);
  put(join(root,'AGENTS.md'),'custom');
  const before=readdirSync(home,{recursive:true}).sort();
  assert.equal(projectEnabled(root),false);
  assert.equal(projectEnabled(null),false);
  assert.deepEqual(explainRules({repoRoot:root,env}).worktreeCapabilities,[]);
  const mcp=spawnSync(process.execPath,[resolve('scripts/rulebook.mjs'),'mcp','--no-hot-reload'],{
    cwd:root,env,encoding:'utf8',input:'',timeout:5000,
  });
  assert.equal(mcp.status,0,mcp.stderr);
  assert.deepEqual(claudeWorktreeSettings(root,env),{});
  assert.equal(worktreeRequest({op:'scan',root},env).ok,false);
  for (const event of ['session-start','pre-tool','post-tool','worktree-create']) {
    assert.equal(hook(f,event,{cwd:root,tool_name:'Bash',tool_input:{command:'git worktree add ../wrong'}}),'');
  }
  assert.equal(hook(f,'post-tool',{tool_name:'Write',tool_input:{file_path:join(root,'AGENTS.md')}}),'');
  assert.ok('skipped' in bootstrapRulebook({repoRoot:root,env,auto:true}));
  assert.equal(absorbHarnessChanges({repoRoot:root,env,fromEvent:true}).ok,false);
  assert.equal(applySync(root,{force:true}).ok,false);
  assert.equal(upsertRule(root,{name:'hi',mode:'always',body:'x',sync:false}).ok,false);
  assert.equal(removeRule(root,'hi').ok,false);
  assert.equal(upsertPolicy({repoRoot:root,id:'hi'}).ok,false);
  assert.equal(removePolicy('hi',{repoRoot:root}).ok,false);
  assert.equal(worktreeLock(root,null,env),null);
  assert.deepEqual(readdirSync(home,{recursive:true}).sort(),before);
  assert.equal(readFileSync(join(root,'AGENTS.md'),'utf8'),'custom');
  for (const contents of ['{','{}','{"version":3}','{"initialized":true,"version":2}','{"version":3,"initialized":false}',
    '{"version":3,"initialized":true,"enabled":false}', '{"version":3,"initialized":true,"scope":"global"}']) {
    put(join(root,'.rules','config.json'),contents);
    assert.equal(projectEnabled(root),false,contents);
    assert.equal(hook(f,'pre-tool',{tool_input:{command:'git worktree add bad'}}),'');
  }
  assert.equal(pullHubRules({repoRoot:root,env}).ok,false);
  assert.equal(subscribeToHub({repoRoot:root,env,hubName:'demo'}).ok,false);
  saveProjectConfig(root,{initialized:false});
  assert.throws(()=>adoptScope({repoRoot:root,env}),/disabled/);
  assert.throws(()=>migrateRepo(root,{dryRun:false}),/disabled/);
  saveProjectConfig(root,{enabled:false,initialized:true});
  assert.throws(()=>migrateRepo(root,{dryRun:false}),/disabled/);
  put(join(root,'.rules/config.json'),'{');
  assert.throws(()=>migrateRepo(root,{dryRun:false}),/disabled/);
  saveProjectConfig(root,{initialized:false});
  assert.equal(bootstrapRulebook({scope:'project',repoRoot:root,env}).ok,true);
  saveProjectConfig(root,{initialized:true});
  put(join(root,'.rulebookignore'),'');
  assert.equal(projectEnabled(root),false);
  rmSync(join(root,'.rulebookignore'));
  const child=join(root,'inner');
  mkdirSync(join(child,'.git'),{recursive:true});
  assert.equal(resolveRepoRoot(child),child);
  assert.equal(hook(f,'pre-tool',{cwd:child,tool_input:{command:'git worktree add bad'}}),'');
  symlinkSync(join(root,'.rules'),join(child,'.rules'));
  assert.equal(projectEnabled(child),false);
  assert.equal(hook(f,'pre-tool',{tool_input:{command:'git -C inner worktree add bad'}}),'');
});

test('flat invariant maps and list syntax round trip, reject ambiguous and invalid declarations',()=>{
  const doc=parseFrontmatter(rule.replace('invariants:', '# rulebook:v1 invariants:'));
  assert.deepEqual(doc.data.invariants,['worktree.root='+template]);
  assert.deepEqual(validateRuleFrontmatter(doc.data).errors,[]);
  const draft=prepareRuleDraft({mode:'always',body:'new',name:'lock'},rule,'lock.md');
  assert.ok(draft.ok);
  assert.equal(parseFrontmatter(draft.content).data.locked,true);
  assert.deepEqual(parseFrontmatter(draft.content).data.invariants,doc.data.invariants);
  const multi=parseFrontmatter("---\nmode: always\ninvariants: { test.first: '1', test.second: 'two' }\n---");
  assert.deepEqual(multi.data.invariants,['test.first=1','test.second=two']);
  for(const text of ['{bad}','{key.name: "x"} extra','[]','yes','[bad]','[3]','[a.b=1,a.b=2]','[a.b=2]\ninvariants: []']){
    const parsed=parseFrontmatter('---\nmode: always\ninvariants: '+text+'\n---');
    assert.ok(parsed.errors.length || validateRuleFrontmatter(parsed.data).errors.length,text);
  }
});

test('cross-scope conflicts identify native source evidence without rewriting prose',t=>{
  const {root,env}=fixture(t);
  saveProjectConfig(root,{initialized:true});
  saveGlobalConfig({global:{installed:true}},env);
  put(join(globalRulesDir(env),'root.md'),rule);
  put(join(root,'.rules','other.md'),rule.replace(template,'~/other').replace('locked: true','locked: false'));
  put(join(root,'.claude/rules/custom.md'),rule.replace(template,'~/other'));
  const text=['# Native','\x60\x60\x60','\x60../.worktrees/example/42-test\x60','\x60\x60\x60',
    'Never create \x60../.worktrees/example/42-test\x60','Use \x60~/.worktrees/example/42-test\x60',
    'It lands at \x60org/.worktrees/example/<task>-<slug>\x60'].join('\n');
  put(join(root,'AGENTS.md'),text);
  put(join(root,'CLAUDE.md'),rule);
  put(join(root,'.agents/rules/file.md'),'<!-- Generated by rulebook -->\n'+text);
  symlinkSync(join(root,'AGENTS.md'),join(root,'AGENTS.override.md'));
  const info=explainRules({repoRoot:root,env});
  assert.equal(info.ok,false);
  assert.equal(info.invariants.length,2);
  assert.equal(info.lockedViolations.length,2);
  assert.ok(info.lockedViolations.some(i=>i.file==='.claude/rules/custom.md' && i.line===4));
  assert.ok(info.warnings.some(w=>w.startsWith('AGENTS.md:7:')));
  const report=auditRepo(root,{env});
  assert.equal(report.findings.filter(x=>x.code==='possible_invariant_conflict').length,1);
  assert.equal(report.findings.filter(x=>x.code==='locked_invariant_conflict').length,2);
  assert.equal(readFileSync(join(root,'AGENTS.md'),'utf8'),text);
  put(join(root,'.rules','lock.md'),rule);
  assert.equal(applySync(root).ok,false);
  assert.ok(explainRules({repoRoot:root,env}).lockedViolations.length>=2);
  assert.equal(explainRules({scope:'global',env}).invariants[0]?.key,'worktree.root');
});

test('Git destinations, compound commands, repository identity, ambiguous paths, and native projection parity',t=>{
  const {root,home,env}=fixture(t);
  saveProjectConfig(root,{initialized:true});
  put(join(root,'.rules','location.md'),rule);
  const context=commandContext(root,root,'codex',env);
  const pattern=['git','worktree','add'];
  const policy:Policy={id:'paths',rules:[{kind:'command',pattern,decision:'allow',path_args:{allow_under:['~/.worktrees/**']}}]};
  assert.ok(validatePolicyDocument(policy).ok);
  for(const args of [{},{allow_under:[]},{allow_under:['relative']},{allow_under:['~/other']}]) {
    assert.ok(!validatePolicyDocument({id:'paths',rules:[{kind:'command',pattern,path_args:args}]}).ok);
  }
  assert.doesNotMatch(compileCodexStarlarkPolicy(policy,'test'),/prefix_rule/);
  assert.deepEqual(computeClaudeSettingsPermissions([policy]).allow,[]);
  const evaluate=(cmd:string):string=>evaluateCommandAgainstPolicies(cmd,[policy],context).decision;
  const dest='~/.worktrees/example/42-fix-it';
  for (const cmd of ['git worktree add '+dest,'git -C . -c a=b worktree add -b fix/test '+dest+' HEAD',
    'git worktree add "$HOME/.worktrees/example/42-fix-it"','git worktree add --detach -- '+dest,'git worktree add --lock --reason why '+dest,'cd . && env A=b /usr/bin/git worktree add '+dest]) {
    assert.equal(evaluate(cmd),'allow',cmd);
  }
  for (const cmd of ['git worktree add','git worktree add ~/.worktrees/bad/42-fix-it','git worktree add ~/.worktrees/example/wrong',
    'git worktree add "'+dest+'"',"git worktree add '$HOME/.worktrees/example/42-fix-it'",
    'git worktree add '+dest+'/other','git worktree add ../outside','git worktree add '+dest+' && git worktree add /tmp/bad',
    'git --git-dir repo worktree add '+dest,'git --work-tree=repo worktree add '+dest,'git worktree add '+dest+'/../../../../outside']) {
    assert.equal(evaluate(cmd),'deny',cmd);
  }
  assert.equal(evaluate('git worktree list'),'default');
  assert.equal(evaluate('git status\ngit worktree add ../wrong'),'deny');
  assert.equal(evaluateCommandAgainstPolicies('git worktree add /permitted/project',[{id:'custom',rules:[
    {kind:'command',pattern,decision:'allow',path_args:{allow_under:['/permitted/**']}},
  ]}]).decision,'allow');
  assert.equal(evaluateCommandAgainstPolicies('git worktree add /outside',[policy],{home}).decision,'deny');
  assert.equal(gitTarget([],root,home),null);
  mkdirSync(join(home,'.worktrees'));
  symlinkSync(root,join(home,'.worktrees','example'));
  assert.equal(evaluate('git worktree add '+dest),'deny');
  const ref=join(root,'.git','worktrees','branch');
  const linked=join(home,'checkout');
  put(join(linked,'.git'),'gitdir: '+ref);
  assert.equal(repositoryName(linked),'example');
  put(join(linked,'.git'),'gitdir: '+root);
  assert.equal(repositoryName(linked),'checkout');
  const guard=evaluateGuardRequest(JSON.stringify({op:'evaluate-command',params:{cwd:root,command:'git worktree add /bad'}}),env);
  assert.ok(guard.ok && 'decision' in guard.result && guard.result.decision==='deny');
});

test('hook protocols enforce real payloads, missing and disabled providers stay visible',t=>{
  const f=fixture(t);
  const {root,env}=f;
  saveProjectConfig(root,{initialized:true,harnesses:['claude','codex','antigravity','copilot']});
  put(join(root,'.rules','lock.md'),rule);
  const command='git worktree add /elsewhere';
  const event={tool_name:'Bash',tool_input:{command}};
  assert.match(hook(f,'pre-tool',event),/permissionDecision":"deny/);
  assert.match(hook(f,'pre-tool',event,'codex'),/permissionDecision":"deny/);
  assert.match(hook(f,'pre-tool',{toolCall:{name:'run_command',args:{CommandLine:command}}},'antigravity'),/decision":"deny/);
  assert.equal(hook(f,'pre-tool',{tool_input:{command:'git worktree add ~/.worktrees/example/45-yes'}}),'');
  assert.deepEqual(claudeWorktreeSettings(root,env),{});
  assert.match(worktreeRequest({root,op:'scan'},env).message,/provider/);
  const support=explainRules({repoRoot:root,env}).worktreeCapabilities;
  assert.deepEqual(support.find(item=>item.harness==='codex'),{harness:'codex',provider:null,adoption:'unavailable',
    shellHook:'Bash',nativeCreation:'unobserved'});
  assert.equal(support.find(item=>item.harness==='copilot')?.shellHook,null);
  assert.equal(support.find(item=>item.harness==='antigravity')?.shellHook,'run_command');
  assert.match(hook(f,'session-start',{cwd:root},'antigravity'),/injectSteps.*provider/);
  assert.equal(worktreeRequest({root,op:'preview',source:f.home},env).ok,false);
  put(join(root,'.rules','lock.md'),rule.replace(template,'~/other'));
  assert.match(worktreeRequest({root,op:'scan'},env).message,/Unsupported/);
});

test('worktree SPI round trip runs only against a disposable Git repository and rechecks ownership',t=>{
  const f=fixture(t);
  const {root,home,env}=f;
  env['GIT_AUTHOR_NAME']='Fixture';
  env['GIT_AUTHOR_EMAIL']='dev@example.org';
  env['GIT_COMMITTER_NAME']='Fixture';
  env['GIT_COMMITTER_EMAIL']='dev@example.org';
  env['PATH']=join(home,'bin')+':'+env['PATH'];
  const git=(...args:string[]):string=>execFileSync('git',['-C',root,...args],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  const adapter=resolve('scripts/worktree-adapter.mjs');
  const cli=join(home,'cli.mjs');
  put(cli,`import {execFileSync} from 'node:child_process';
    import {join,basename} from 'node:path';
    const flag=k=>process.argv[process.argv.indexOf('--'+k)+1];
    const createdPath=join(flag('worktrees-root'),basename(flag('repo')),flag('slug'));
    if(process.env.FAIL_CREATION!=='yes')execFileSync('git',['worktree','add','-b',flag('branch'),createdPath,flag('base')]);
    console.log(JSON.stringify({ok:true,createdPath}));`);
  const probe=join(home,'bin/lsof');
  put(probe,'#!/bin/sh\necho n/\n');
  execFileSync('chmod',['+x',probe]);
  git('init','-b','main');
  saveProjectConfig(root,{initialized:true});
  put(join(root,'.rules','lock.md'),rule);
  git('add','.rules');
  git('commit','-m','fixture');
  const descriptor=execFileSync(process.execPath,[adapter,'register',cli],{env,encoding:'utf8'}).trim();
  const settings=claudeWorktreeSettings(root,env);
  const loaded=explainRules({repoRoot:root,env}).worktreeCapabilities;
  assert.deepEqual(loaded.find(item=>item.harness==='claude'),{harness:'claude',provider:'worktrees',
    shellHook:'Bash',nativeCreation:'session-settings',adoption:'explicit'});
  assert.ok(settings.hooks?.WorktreeCreate.length);
  assert.ok(settings.hooks?.WorktreeRemove.length);
  assert.ok(worktreeRequest({root,op:'scan'},env).ok);
  assert.deepEqual(claudeWorktreeSettings(root,{...env,HARNESS_SPI_BIND_WORKTREE_LIFECYCLE_V1:'disabled'}),{});
  const name='42-hook';
  const dest=join(home,'.worktrees','example',name);
  const create=():string=>hook(f,'worktree-create',{name}).trim();
  assert.equal(create(),dest);
  assert.equal(worktreeRequest({root,op:'scan',harness:'claude'},env).message,'');
  assert.equal(hook(f,'worktree-create',{name},'claude',1),'');
  assert.equal(worktreeRequest({root,op:'create',name:'Bad/Name'},env).ok,false);
  assert.equal(worktreeRequest({root,op:'create',name:'42-missing'},{...env,FAIL_CREATION:'yes'}).ok,false);
  assert.ok(existsSync(join(dest,'.git')));
  assert.equal(hook(f,'worktree-remove',{worktree_path:dest}),'');
  assert.equal(existsSync(dest),false);
  git('branch','rulebook/42-taken');
  assert.equal(worktreeRequest({root,op:'create',name:'42-taken'},env).ok,false);
  const source=join(home,'noncanonical');
  git('worktree','add','-b','feature',source);
  assert.match(worktreeRequest({op:'scan',root},env).message,/1 worktree/);
  const adopt={root,op:'preview',source,name:'43-adopt'} as const;
  assert.equal(worktreeRequest(adopt,env).ok,true);
  assert.ok(existsSync(source));
  assert.equal(worktreeRequest({...adopt,root:source},env).ok,false);
  assert.equal(worktreeRequest({root:source,op:'create',name:'52-another'},env).ok,false);
  git('worktree','lock',source);
  assert.equal(worktreeRequest(adopt,env).ok,false);
  git('worktree','unlock',source);
  put(join(source,'pending'),'x');
  assert.match(worktreeRequest(adopt,env).message,/Dirty/);
  rmSync(join(source,'pending'));
  put(probe,'#!/bin/sh\necho n'+source+'/subdir\n');
  assert.match(worktreeRequest(adopt,env).message,/idle/);
  put(probe,'#!/bin/sh\necho n/\n');
  const moved=worktreeRequest({...adopt,op:'adopt'},env);
  assert.ok(moved.ok && moved.path && existsSync(moved.path),moved.message);
  assert.equal(existsSync(source),false);
  assert.equal(worktreeRequest({op:'remove',root,source:moved.path},env).ok,false);
  assert.equal(worktreeRequest({op:'preview',root,source:moved.path,name:'54-double'},env).ok,false);
  assert.equal(create(),dest);
  git('-C',dest,'commit','--allow-empty','-m','preserve');
  assert.match(worktreeRequest({op:'remove',root,source:dest},env).message,/Retained/);
  assert.ok(existsSync(dest));
  const invoke=(raw:string):string=>execFileSync(process.execPath,[adapter,cli],{cwd:root,env,input:raw,encoding:'utf8'});
  assert.match(invoke('{}'),/Invalid/);
  const input={id:'test',contract:'worktree-lifecycle@1',context:{workspace:root},op:'other',params:{source:dest,template}};
  assert.match(invoke(JSON.stringify(input)),/Unknown operation/);
  const provider=(body:string):void=>put(descriptor,JSON.stringify({id:'fake',contract:'worktree-lifecycle@1',transport:'exec',
    exec:{command:process.execPath,args:['-e',body]}}));
  provider('console.log("bad")');
  assert.match(worktreeRequest({op:'scan',root},env).message,/Invalid response/);
  provider('console.log("{}")');
  assert.equal(worktreeRequest({op:'scan',root},env).ok,false);
  provider('process.exit(1)');
  assert.equal(worktreeRequest({op:'scan',root},env).ok,false);
  rmSync(join(root,'.rules','lock.md'));
  assert.match(invoke(JSON.stringify(input)),/Missing lock/);
  put(join(root,'.rulebookignore'),'');
  assert.match(invoke(JSON.stringify(input)),/Inactive/);
});
