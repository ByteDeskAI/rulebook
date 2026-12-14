export interface Input {id:string;contract:string;op:string;context:{workspace:string};params:{template:string;source?:string;name?:string}}
export interface Outcome {message:string;path?:string}
export interface Response {id:string;ok:boolean;result:Outcome}
export interface Registration {path:string;locked:boolean;branch:string}
export type Operation='scan'|'create'|'adopt'|'preview'|'remove';
export interface WorktreeRequest {op:Operation; root:string; harness?:string; name?:string; source?:string}
export interface WorktreeResult {ok:boolean; message:string; path?:string}
export interface LifecycleSettings {hooks?:{WorktreeCreate:Handler[];WorktreeRemove:Handler[]}}
interface Handler {hooks:{type:'command';command:string;timeout:number}[]}
export interface WorktreeCapability {
  harness:string;
  shellHook:'Bash'|'run_command'|null;
  nativeCreation:'session-settings'|'unobserved';
  provider:string|null;
  adoption:'explicit'|'unavailable';
}
export interface LifecycleBinding {id:string; command:string; args:string[]}
