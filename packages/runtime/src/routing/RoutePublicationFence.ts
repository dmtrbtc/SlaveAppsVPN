/**
 * Standalone fixture-only publication fence. NOT a native evidence producer,
 * IPC endpoint, route executor, or approval authority. One owner/instance;
 * call invalidate synchronously BEFORE every mutation under the owner barrier.
 * All methods are synchronous; never run caller callbacks under the barrier.
 */
export const MAX_ATTEMPT_MS = 15_000;

export type AppContext = Readonly<{
  platform: 'windows'; pid: number; creationId: string; admitted: true; unambiguous: true;
} | {
  platform: 'android'; uid: number; userId: number; appId: number;
  admitted: true; unambiguous: true; excluded: false;
}>;
export type AppliedRouteStamp = Readonly<{
  instanceId: string; generation: number;
  configSha256: string; rulesSha256: string; selectorSha256: string;
  routingRevision: number; dnsRevision: number; providerRevision: number;
  admissionRevision: number; selectionRevision: number;
}>;
/** All fields must be supplied by a trusted owner; this type authenticates nothing. */
export type FixtureCurrent = Readonly<{
  evidence: 'FIXTURE_ACCEPTED'; engine: 'mihomo'; mode: 'rule';
  currentConfirmed: true; sequenceComplete: true; desiredMatchesApplied: true; transitioning: false;
  stamp: AppliedRouteStamp; operationId: string; runtimeEpoch: number; networkEpoch: number;
  acceptedSequence: number; desiredRevision: number; subscriberId: string; windowEpoch: number;
  contextId: string; app: AppContext;
}>;
/** Opaque in-memory capability; only identity, never serialized fields, is accepted. */
export type CaptureToken = Readonly<{ readonly requestId: number }>;
export type FenceNotice = Readonly<{
  kind: 'CLEAR'; status: 'UNKNOWN'; requestId: number; cacheRevision: number; sequence: number;
}>;
export type CaptureResult = Readonly<{kind:'CAPTURED'; token:CaptureToken; notice:FenceNotice} |
  {kind:'UNKNOWN'; notice:FenceNotice} | {kind:'SUPPRESSED'}>;
export type Publication = Readonly<{
  kind:'FIXTURE_RESULT'; status:'FIXTURE_ONLY' | 'UNKNOWN'; requestId:number;
  cacheRevision:number; sequence:number;
}>;
export type PublishResult = Publication | FenceNotice | Readonly<{kind:'SUPPRESSED'}>;
export type InvalidationReason = 'beginChange'|'provider'|'dns'|'selector'|'admission'|'network'|'tun'|'instance'|'runtime'|'window'|'disconnect'|'cancel'|'sequenceGap'|'desired'|'unknown';
const SUPPRESSED = Object.freeze({kind:'SUPPRESSED'} as const);
const MAX = Number.MAX_SAFE_INTEGER;
const int = (v:unknown): v is number => typeof v==='number' && Number.isSafeInteger(v) && v>=0;
const positive = (v:unknown):v is number => int(v) && v>0;
const id = (v:unknown):v is string => typeof v==='string' && /^[A-Za-z0-9._:-]{1,128}$/.test(v);
const sha = (v:unknown):v is string => typeof v==='string' && /^[a-f0-9]{64}$/.test(v);

/** Read exact own data properties, never getters; extra/missing fields fail closed. */
function record(v:unknown,keys:readonly string[]):Record<string,unknown>|null {
  if (!v || typeof v!=='object' || (Object.getPrototypeOf(v)!==Object.prototype && Object.getPrototypeOf(v)!==null)) return null;
  const props=Object.getOwnPropertyDescriptors(v);
  if (Reflect.ownKeys(props).length!==keys.length || keys.some(k=>!Object.prototype.hasOwnProperty.call(props,k) || !('value' in props[k]!))) return null;
  return Object.fromEntries(keys.map(k=>[k,props[k]!.value]));
}
const stampKeys=['instanceId','generation','configSha256','rulesSha256','selectorSha256','routingRevision','dnsRevision','providerRevision','admissionRevision','selectionRevision'] as const;
const frameKeys=['evidence','engine','mode','currentConfirmed','sequenceComplete','desiredMatchesApplied','transitioning','stamp','operationId','runtimeEpoch','networkEpoch','acceptedSequence','desiredRevision','subscriberId','windowEpoch','contextId','app'] as const;
function appIdentity(v:unknown): readonly unknown[] | null {
  const win=record(v,['platform','pid','creationId','admitted','unambiguous']);
  if (win?.platform==='windows' && positive(win.pid) && win.pid<=0xffffffff && id(win.creationId) && win.admitted===true && win.unambiguous===true) return ['windows',win.pid,win.creationId];
  const a=record(v,['platform','uid','userId','appId','admitted','unambiguous','excluded']);
  if (a?.platform!=='android' || !int(a.uid) || a.uid>0x7fffffff || !int(a.userId) || !int(a.appId) || a.appId<10000 || a.appId>19999 || a.uid!==a.userId*100000+a.appId || a.admitted!==true || a.unambiguous!==true || a.excluded!==false) return null;
  return ['android',a.uid,a.userId,a.appId];
}
/** Fixed order of primitive fields; no object retained or silently omitted. */
interface Binding { key:string; runtimeKey:string; runtimeEpoch:number; instanceId:string; acceptedSequence:number; revisions:number[]; subscriberId:string; windowEpoch:number }
function binding(raw:unknown):Binding|null {
  try {
    const a=record(raw,frameKeys);
    if (!a || a.evidence!=='FIXTURE_ACCEPTED' || a.engine!=='mihomo' || a.mode!=='rule' || a.currentConfirmed!==true || a.sequenceComplete!==true || a.desiredMatchesApplied!==true || a.transitioning!==false || !id(a.operationId) || !id(a.subscriberId) || !id(a.contextId) || !int(a.runtimeEpoch) || !int(a.networkEpoch) || !positive(a.acceptedSequence) || !int(a.desiredRevision) || !int(a.windowEpoch)) return null;
    const s=record(a.stamp,stampKeys); const app=appIdentity(a.app);
    if (!s || !app || !id(s.instanceId) || !positive(s.generation) || !sha(s.configSha256) || !sha(s.rulesSha256) || !sha(s.selectorSha256) || !positive(s.routingRevision) || !positive(s.dnsRevision) || !positive(s.providerRevision) || !positive(s.admissionRevision) || !positive(s.selectionRevision)) return null;
    return {key:JSON.stringify([a.operationId,a.runtimeEpoch,a.networkEpoch,a.acceptedSequence,a.desiredRevision,a.subscriberId,a.windowEpoch,a.contextId,...stampKeys.map(k=>s[k]),...app]),runtimeKey:JSON.stringify([a.operationId,a.runtimeEpoch,a.networkEpoch,a.desiredRevision,...stampKeys.map(k=>s[k])]),runtimeEpoch:a.runtimeEpoch,instanceId:s.instanceId,acceptedSequence:a.acceptedSequence,revisions:[s.generation,s.routingRevision,s.dnsRevision,s.providerRevision,s.admissionRevision,s.selectionRevision,a.networkEpoch,a.desiredRevision],subscriberId:a.subscriberId,windowEpoch:a.windowEpoch};
  } catch { return null; }
}
interface Pending { token:CaptureToken; bound:string; started:number; deadline:number; revision:number }
export class RoutePublicationFence {
  private cacheRevision=0;
  private requestId=0;
  private sequence=0;
  private closed=false;
  private lastTime=-1;
  private pending:Pending|null=null;
  private lastAccepted:Binding|null=null;
  private needReconcile=false;
  private inCall=false;
  /** Calls are synchronous. Reentrant input (e.g. unexpected proxy) closes the fence. */
  private enter():boolean {
    if (this.closed) return false;
    if (this.inCall) { this.closed=true; this.pending=null; return false; }
    this.inCall=true; return true;
  }
  private leave():void { this.inCall=false; }
  private tick(now:number):boolean {
    if (!int(now) || now<this.lastTime) return false;
    this.lastTime=now; return true;
  }
  private clear():FenceNotice {
    this.pending=null;
    if (this.sequence===MAX) this.closed=true;
    else this.sequence++;
    return Object.freeze({kind:'CLEAR',status:'UNKNOWN',requestId:this.requestId,cacheRevision:this.cacheRevision,sequence:this.sequence});
  }
  private invalidateInternal():FenceNotice {
    this.needReconcile=true;
    if (this.cacheRevision===MAX) this.closed=true;
    else this.cacheRevision++;
    return this.clear();
  }
  /** The returned CLEAR must be enqueued before any mutation by the future owner. */
  invalidate(reason:InvalidationReason,token?:CaptureToken):FenceNotice|typeof SUPPRESSED {
    if (!this.enter()) return SUPPRESSED;
    try {
      if (reason==='cancel' && (!this.pending || token!==this.pending.token)) return SUPPRESSED;
      if (reason==='instance' || reason==='runtime' || reason==='disconnect') this.closed=true;
      return this.invalidateInternal();
    } finally { this.leave(); }
  }
  /** A new request clears prior result and consumes prior attempt, without bumping cache revision. */
  capture(frame:unknown,now:number,ttlMs=MAX_ATTEMPT_MS):CaptureResult {
    if (!this.enter()) return SUPPRESSED;
    try {
      if (this.requestId===MAX) { this.closed=true; return {kind:'UNKNOWN',notice:this.clear()}; }
      this.requestId++;
      const notice=this.clear();
      const timeOk=this.tick(now); // valid owner time advances even when the frame is rejected
      const bound=binding(frame);
      if (bound && this.lastAccepted && (bound.runtimeEpoch!==this.lastAccepted.runtimeEpoch || bound.instanceId!==this.lastAccepted.instanceId)) this.closed=true;
      if (this.closed || bound===null || !timeOk || !positive(ttlMs) || ttlMs>MAX_ATTEMPT_MS || now>MAX-ttlMs) { this.needReconcile=true; return {kind:'UNKNOWN',notice}; }
      const prev=this.lastAccepted;
      if (prev && (bound.runtimeEpoch!==prev.runtimeEpoch || bound.instanceId!==prev.instanceId ||
          bound.acceptedSequence<prev.acceptedSequence ||
          (bound.acceptedSequence===prev.acceptedSequence && (this.needReconcile || bound.runtimeKey!==prev.runtimeKey)) ||
          bound.revisions.some((v,i)=>v<prev.revisions[i]!) || bound.windowEpoch<prev.windowEpoch ||
          (bound.windowEpoch===prev.windowEpoch && bound.subscriberId!==prev.subscriberId))) { this.needReconcile=true; return {kind:'UNKNOWN',notice}; }
      this.lastAccepted=bound; this.needReconcile=false;
      const token=Object.freeze({requestId:this.requestId});
      this.pending={token,bound:bound.key,started:now,deadline:now+ttlMs,revision:this.cacheRevision};
      return Object.freeze({kind:'CAPTURED',token,notice});
    } finally { this.leave(); }
  }
  /** Only returns fixture-labelled data or fail-closed UNKNOWN. Never native OBSERVED. */
  tryPublish(token:unknown,freshFrame:unknown,now:number,fixtureOutcome:unknown):PublishResult {
    if (!this.enter()) return SUPPRESSED;
    try {
      const p=this.pending;
      if (!p || token!==p.token) return SUPPRESSED; // Do not perturb newer request/time.
      this.pending=null; // one shot, including failure
      const timeOk=this.tick(now); // matching attempt advances owner time before validation
      const bound=binding(freshFrame);
      if (bound && this.lastAccepted && (bound.runtimeEpoch!==this.lastAccepted.runtimeEpoch || bound.instanceId!==this.lastAccepted.instanceId)) this.closed=true;
      if (this.closed || bound?.key!==p.bound || p.revision!==this.cacheRevision || !timeOk || now<p.started || now>=p.deadline || (fixtureOutcome!=='FIXTURE_PASS' && fixtureOutcome!=='UNKNOWN')) return this.invalidateInternal();
      if (this.sequence===MAX) {this.closed=true; return this.invalidateInternal();}
      this.sequence++;
      return Object.freeze({kind:'FIXTURE_RESULT',status:fixtureOutcome==='FIXTURE_PASS'?'FIXTURE_ONLY':'UNKNOWN',requestId:p.token.requestId,cacheRevision:this.cacheRevision,sequence:this.sequence});
    } finally { this.leave(); }
  }
  /** Terminal lifecycle closure. Use a new owner for a new runtime/window. */
  close():FenceNotice|typeof SUPPRESSED {
    if (!this.enter()) return SUPPRESSED;
    try {this.closed=true;return this.invalidateInternal();} finally {this.leave();}
  }
}
