import { encodeSelectorGraph, type EffectiveSelectorNode } from '../prediction/predictAcceptedMihomoRoute'
import { predictMihomoRoute, type PredictedRouteAction } from '../prediction/predictMihomoRoute'
import { createRouteObservationFixtureSnapshot, evaluateRouteObservationFixture, type ObservationFixtureAttempt, type ObservationFixtureCurrent, type ObservationEvidence, type ObservationFixtureSnapshot, type FreshHttpsTransport, type ObservationBinding } from './routeObservationFixture'

/** Standalone fixture collector, NOT an authenticated native evidence source.
 * Trusted local fixture producer only. Do not expose handles or DTOs via IPC.
 * Native owner, clock provenance and lifecycle fence integration are NOT implemented.
 */
const MAX_EVENTS=128, MAX_ATTEMPT_MS=15000, MAX_ATTEMPTS=256
const SOURCES=['native-engine','native-direct-observer','native-proxy-observer','fixture-server','fixture-client','native-lifecycle'] as const
export type FixtureSource=typeof SOURCES[number]
const roles:Record<FixtureSource,readonly string[]>={
 'native-engine':['engine-decision','native-reject'], 'native-direct-observer':['direct-egress'], 'native-proxy-observer':['proxy-forwarded'],
 'fixture-server':['server-accepted'], 'fixture-client':['client-https-response','client-closed','degraded'], 'native-lifecycle':['invalidated']
}
const own=(o:object,k:string)=>Object.prototype.hasOwnProperty.call(o,k)
const int=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0
const positive=(x:unknown):x is number=>int(x)&&x>0
const opaque=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(x)
const hash=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
function requireThat(v:unknown):asserts v {if(!v)throw Error('fixture collector invalid')}
function exact(v:unknown,keys:readonly string[]):v is Record<string,unknown>{return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>own(v,k))}
// Freeze only copied primitive own data, never invoke getters/toJSON. The
// producer must provide already frozen normal DTOs. Proxies are not a security boundary.
type DTO=null|string|boolean|number|DTO[]|{[k:string]:DTO}
function copy(raw:unknown):DTO {
 let count=0,text=0;const ancestors=new WeakSet<object>()
 const take=(v:unknown,d:number):DTO=>{
  requireThat(++count<=20000&&d<=10)
  if(v===null||typeof v==='boolean')return v
  if(typeof v==='number'){requireThat(Number.isSafeInteger(v));return v}
  if(typeof v==='string'){text+=v.length;requireThat(v.length<=4096&&text<=1024*1024);return v}
  requireThat(v&&typeof v==='object'&&Object.isFrozen(v)&&!ancestors.has(v))
  ancestors.add(v);try{
   const proto=Object.getPrototypeOf(v),props=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(props)
   function field(k:string){const x=props[k];requireThat(x&&'value'in x&&!x.writable&&!x.configurable);return take(x.value,d+1)}
   if(Array.isArray(v)){requireThat(proto===Array.prototype||proto===null);const len=props.length;requireThat(len&&'value'in len&&int(len.value)&&len.value<=512&&keys.length===len.value+1);const a:DTO[]=[];for(let i=0;i<len.value;i++)a.push(field(String(i)));return Object.freeze(a) as DTO[]}
   requireThat((proto===Object.prototype||proto===null)&&keys.length<=32&&keys.every(k=>typeof k==='string'&&k.length<=128&&k!=='__proto__'))
   const o:Record<string,DTO>=Object.create(null);for(const k of (keys as string[]).sort())o[k]=field(k);return Object.freeze(o)
  }finally{ancestors.delete(v)}
 };return take(raw,0)
}
const stampFields=['instanceId','generation','configSha256','rulesSha256','selectorSha256','routingRevision','dnsRevision','providerRevision','admissionRevision','selectionRevision'] as const
const revs=['generation','routingRevision','dnsRevision','providerRevision','admissionRevision','selectionRevision'] as const
function validBinding(v:unknown):v is ObservationBinding {
 if(!exact(v,['requestId','nonce','flowId','streamId','host','port','stamp','networkEpoch','app'])||!opaque(v.requestId)||typeof v.nonce!=='string'||!/^[a-f0-9]{32,64}$/.test(v.nonce)||!opaque(v.flowId)||!opaque(v.streamId)||v.host!=='route-observation.test'||v.port!==443||!int(v.networkEpoch)||!exact(v.stamp,stampFields)||!opaque(v.stamp.instanceId)||!revs.every(k=>positive((v.stamp as Record<string,unknown>)[k]))||!hash(v.stamp.configSha256)||!hash(v.stamp.rulesSha256)||!hash(v.stamp.selectorSha256))return false
 const a=v.app
 if(!a||typeof a!=='object')return false
 const base=['provenance','admission','platform','contextId']
 if(exact(a,[...base,'pid','processCreationId'])&&a.platform==='windows')return a.provenance==='native-os-admission'&&a.admission==='engine-admitted'&&opaque(a.contextId)&&positive(a.pid)&&a.pid<=0xffffffff&&opaque(a.processCreationId)
 if(exact(a,[...base,'uid'])&&a.platform==='android')return a.provenance==='native-os-admission'&&a.admission==='engine-admitted'&&opaque(a.contextId)&&int(a.uid)&&a.uid<=0x7fffffff&&a.uid%100000>=10000&&a.uid%100000<=19999
 return false
}
function validTransport(t:unknown):t is FreshHttpsTransport{return exact(t,['protocol','fresh','redirects','retries','reused','multiplexed','quic'])&&t.protocol==='https-tcp'&&t.fresh===true&&t.redirects===0&&t.retries===0&&t.reused===false&&t.multiplexed===false&&t.quic===false}
function validAttempt(a:unknown):a is ObservationFixtureAttempt{return exact(a,['provenance','acceptance','kernel','routingMode','nonceUse','binding','openedAt','deadline','transport'])&&a.provenance==='fixture-opened'&&a.acceptance==='native-accepted'&&a.kernel==='mihomo'&&a.routingMode==='rule'&&a.nonceUse==='fresh-single-use'&&validBinding(a.binding)&&int(a.openedAt)&&int(a.deadline)&&a.deadline>a.openedAt&&a.deadline-a.openedAt<=MAX_ATTEMPT_MS&&validTransport(a.transport)}
const encoded=(x:unknown)=>JSON.stringify(x) // only our copied, sorted-own-key plain DTO
async function sha(s:string):Promise<string>{const bytes=new TextEncoder().encode(s);return Array.from(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('')}
interface Prepared {attempt:ObservationFixtureAttempt; expectedAction:PredictedRouteAction; expectedRuleIndex:number}
const PREPARED=new WeakMap<object,Prepared>()
export type FixtureMaterialHandle=Readonly<{kind:'prepared-fixture-material'}>
/** All hashes verified against fixture material outside the short collector section.
 * Synthetic config UTF-8 bytes only; native config canonicalization NOT established. */
export async function prepareRouteObservationFixtureMaterial(raw:unknown):Promise<FixtureMaterialHandle|null>{
 try{
  const d=copy(raw);requireThat(exact(d,['attempt','scope','appAdmission','configUtf8','orderedRules','selectorGraph'])&&d.scope==='FIXTURE_ONLY'&&validAttempt(d.attempt)&&typeof d.configUtf8==='string'&&d.configUtf8.startsWith('fixture:')&&Array.isArray(d.orderedRules)&&d.orderedRules.length>0&&d.orderedRules.every(x=>typeof x==='string'&&x.length>0)&&Array.isArray(d.selectorGraph)&&exact(d.appAdmission,['unambiguous','excluded','osAndEngine'])&&d.appAdmission.unambiguous===true&&d.appAdmission.excluded===false&&d.appAdmission.osAndEngine===true)
  const a=d.attempt;const st=a.binding.stamp
  requireThat(d.selectorGraph.every(node=>exact(node,["kind","name","type","members","membershipComplete"])&&node.kind==="group"||exact(node,["kind","name","protocol","egress","alternateEgressExcluded"])&&node.kind==="leaf"))
  const graph=encodeSelectorGraph(d.selectorGraph as unknown as EffectiveSelectorNode[])
  const computed=await Promise.all([sha(d.configUtf8),sha("["+d.orderedRules.map(x=>JSON.stringify(x)).join(",")+"]"),sha(graph)])
  requireThat(computed[0]===st.configSha256&&computed[1]===st.rulesSha256&&computed[2]===st.selectorSha256)
  const predicted=predictMihomoRoute({hostname:a.binding.host,orderedRules:d.orderedRules as string[],context:{kernel:'mihomo',routingMode:'rule',rulesStatus:'available',trafficScope:'engine-admitted',proxyGroupVerified:true}});requireThat(predicted.kind==='PREDICTED')
  const handle=Object.freeze({kind:'prepared-fixture-material'}as const);PREPARED.set(handle,{attempt:a,expectedAction:predicted.action,expectedRuleIndex:predicted.ruleIndex});return handle
 }catch{return null}
}
export type AttemptHandle=Readonly<{kind:'fixture-attempt'}>
export type ChannelHandle=Readonly<{kind:'fixture-source'}>
export type SealHandle=Readonly<{kind:'sealed-fixture'}>
export type CollectorReply='ACCEPTED'|'DUPLICATE'|'UNKNOWN'|'SUPPRESSED'
export type FixtureResult=Readonly<{kind:'FIXTURE_ONLY';basis:'correlated-fixture-evidence'}|{kind:'UNKNOWN'}|{kind:'SUPPRESSED'}>
interface Channel {cap:ChannelHandle; source:FixtureSource; next:number; lastAt:number; endAt:number|null; receipts:Map<number,string>}
interface Active {cap:AttemptHandle; attempt:ObservationFixtureAttempt; expectedAction:PredictedRouteAction; expectedRuleIndex:number; key:string; channels:Map<ChannelHandle,Channel>; events:ObservationEvidence[]; eventIds:Set<string>; seal:SealHandle|null; snapshot:ObservationFixtureSnapshot|null; state:'open'|'sealed'|'consumed'|'invalid'; commonCutoff:number|null; closedAt:number}
const unknown=Object.freeze({kind:'UNKNOWN'}as const),suppressed=Object.freeze({kind:'SUPPRESSED'}as const)
/** Owner-scoped local capabilities; separate instance ID and clock identity must
 * come from a trusted fixture harness. Never claim these as native attestation. */
export class RouteObservationCollector {
 private active:Active|null=null;private readonly nonces=new Set<string>();private readonly requests=new Set<string>();private readonly flows=new Set<string>();private readonly streams=new Set<string>();private lastTime=-1;private issuedCount=0;private closed=false;private busy=false
 constructor(private readonly instanceId:string,private readonly clock:object){if(!opaque(instanceId)||!clock||typeof clock!=='object')this.closed=true}
 private enter(){if(this.closed)return false;if(this.busy){this.closed=true;if(this.active)this.poison(this.active);return false}this.busy=true;return true}
 private leave(){this.busy=false}
 private tick(clock:unknown,now:unknown):now is number {if(clock!==this.clock||!int(now)||now<this.lastTime)return false;this.lastTime=now;return true}
 private poison(a:Active){a.state='invalid';a.snapshot=null;/* retain an issued, unconsumed seal identity for invalid-current clock reconciliation */a.events.length=0;return 'UNKNOWN' as const}
 open(material:unknown,clock:unknown,now:number):Readonly<{kind:'OPEN';attempt:AttemptHandle;channels:Readonly<Record<FixtureSource,ChannelHandle>>}>|typeof unknown|typeof suppressed {
  if(!this.enter())return suppressed;try{
   if(!material||typeof material!=='object')return unknown
   const prepared=PREPARED.get(material);if(!prepared)return suppressed;PREPARED.delete(material)
   const attempt=prepared.attempt,b=attempt.binding
   const timeOk=this.tick(clock,now)
   if(this.issuedCount>=MAX_ATTEMPTS){if(this.active)this.poison(this.active);this.closed=true;return unknown}
   this.issuedCount++
   // Consume every recognized unique material identity even if the opening fails.
   const duplicate=this.nonces.has(b.nonce)||this.requests.has(b.requestId)||this.flows.has(b.flowId)||this.streams.has(b.streamId)
   this.nonces.add(b.nonce);this.requests.add(b.requestId);this.flows.add(b.flowId);this.streams.add(b.streamId)
   if(b.stamp.instanceId!==this.instanceId){if(this.active)this.poison(this.active);this.closed=true;return unknown}
   if(this.active&&(this.active.state==='open'||this.active.state==='sealed')){this.poison(this.active);return unknown}
   if(duplicate)return unknown
   if(!timeOk||now!==attempt.openedAt||now>=attempt.deadline)return unknown
   const cap=Object.freeze({kind:'fixture-attempt'}as const),channels=new Map<ChannelHandle,Channel>(),out={}as Record<FixtureSource,ChannelHandle>
   for(const source of SOURCES){const c=Object.freeze({kind:'fixture-source'}as const);channels.set(c,{cap:c,source,next:1,lastAt:attempt.openedAt,endAt:null,receipts:new Map()});out[source]=c}
   this.active={cap,attempt,expectedAction:prepared.expectedAction,expectedRuleIndex:prepared.expectedRuleIndex,key:encoded(b),channels,events:[],eventIds:new Set(),seal:null,snapshot:null,state:'open',commonCutoff:null,closedAt:0}
   return Object.freeze({kind:'OPEN',attempt:cap,channels:Object.freeze(out)})
  }finally{this.leave()}
 }
 /** Transport duplicates are idempotent only for exact same source/sequence/event. */
 receive(handle:unknown,sourceHandle:unknown,clock:unknown,receivedAt:number,sequence:number,raw:unknown):CollectorReply {
  if(!this.enter())return 'SUPPRESSED';try{
   const a=this.active;if(!a||handle!==a.cap)return 'SUPPRESSED'
   const timeOk=this.tick(clock,receivedAt)
   if(a.state==='invalid')return 'UNKNOWN'
   const ch=a.channels.get(sourceHandle as ChannelHandle);if(!ch)return this.poison(a)
   try{
    const e=copy(raw);requireThat(timeOk&&receivedAt<a.attempt.deadline&&positive(sequence)&&e&&typeof e==='object'&&!Array.isArray(e)&&opaque(e.eventId)&&int(e.at)&&e.at>=a.attempt.openedAt&&e.at<=receivedAt&&e.at<a.attempt.deadline&&(a.commonCutoff===null||e.at<=a.commonCutoff)&&e.source===ch.source&&typeof e.kind==='string'&&roles[ch.source].includes(e.kind)&&validBinding(e.binding)&&encoded(e.binding)===a.key)
    if(e.kind==='engine-decision')requireThat(e.action===a.expectedAction&&e.match==='rule'&&e.ruleIndex===a.expectedRuleIndex)
    const key=encoded(e),prior=ch.receipts.get(sequence)
    if(prior!==undefined){if(prior===key)return 'DUPLICATE';return this.poison(a)}
    requireThat(a.state==='open'&&ch.endAt===null&&sequence===ch.next&&e.at>=ch.lastAt&&a.events.length<MAX_EVENTS&&!a.eventIds.has(e.eventId))
    ch.receipts.set(sequence,key);ch.next++;ch.lastAt=e.at;a.eventIds.add(e.eventId);a.events.push(e as unknown as ObservationEvidence)
    // These are explicit evidence of failure/invalidity. Never wait for success.
    if(e.kind==='degraded'||e.kind==='invalidated')return this.poison(a)
    return 'ACCEPTED'
   }catch{return this.poison(a)}
  }finally{this.leave()}
 }
 /** Every source must explicitly close, including zero-event observers. */
 end(handle:unknown,sourceHandle:unknown,clock:unknown,receivedAt:number,finalSequence:number,sourceClosedAt:number):CollectorReply {
  if(!this.enter())return 'SUPPRESSED';try{
   const a=this.active;if(!a||handle!==a.cap)return 'SUPPRESSED'
   const timeOk=this.tick(clock,receivedAt);if(a.state==='invalid')return 'UNKNOWN'
   const ch=a.channels.get(sourceHandle as ChannelHandle);if(!ch)return this.poison(a)
   if(!timeOk||receivedAt>=a.attempt.deadline||!int(finalSequence)||finalSequence!==ch.next-1||!int(sourceClosedAt)||sourceClosedAt<=a.attempt.openedAt||sourceClosedAt<ch.lastAt||sourceClosedAt>receivedAt||sourceClosedAt>=a.attempt.deadline)return this.poison(a)
   if(ch.endAt!==null)return ch.endAt===sourceClosedAt?'DUPLICATE':this.poison(a)
   if(a.state!=='open')return this.poison(a)
   // Every observer attests the same explicit observation cutoff, including zero-event streams.
   if(a.commonCutoff!==null&&sourceClosedAt!==a.commonCutoff)return this.poison(a)
   if([...a.channels.values()].some(other=>other.lastAt>sourceClosedAt))return this.poison(a)
   a.commonCutoff=sourceClosedAt;ch.endAt=sourceClosedAt;return 'ACCEPTED'
  }finally{this.leave()}
 }
 seal(handle:unknown,clock:unknown,now:number,currentRaw:unknown,transportRaw:unknown):Readonly<{kind:'SEALED';seal:SealHandle}>|typeof unknown|typeof suppressed {
  if(!this.enter())return suppressed;try{
   const a=this.active;if(!a||handle!==a.cap)return suppressed
   if(a.state==='invalid'){this.tick(clock,now);return unknown}if(a.state!=='open')return suppressed
   const timeOk=this.tick(clock,now)
   try{
    requireThat(timeOk&&now<a.attempt.deadline&&a.commonCutoff!==null&&a.commonCutoff<=now&&[...a.channels.values()].every(ch=>ch.endAt===a.commonCutoff&&ch.lastAt<=a.commonCutoff!))
    const current=copy(currentRaw) as unknown as ObservationFixtureCurrent,transport=copy(transportRaw)
    requireThat(!this.closed&&a.state==='open'&&validTransport(transport))
    const closedAt=a.commonCutoff;requireThat(closedAt!==null&&closedAt<=now)
    // R3 performs its own strict validation, role semantics and correlation.
    const dto=Object.freeze({attempt:a.attempt,completion:Object.freeze({provenance:'fixture-sealed',complete:true,binding:a.attempt.binding,current,transport,closedAt,now,evidence:Object.freeze([...a.events])})})
    const snapshot=createRouteObservationFixtureSnapshot(dto);requireThat(snapshot)
    const handle=Object.freeze({kind:'sealed-fixture'}as const);a.state='sealed';a.seal=handle;a.snapshot=snapshot;a.closedAt=closedAt
    return Object.freeze({kind:'SEALED',seal:handle})
   }catch{this.poison(a);return unknown}
  }finally{this.leave()}
 }
 /** One-shot fixture-only result. A conflicting late receipt invalidates the active seal. */
 consume(handle:unknown,seal:unknown,clock:unknown,now:number):FixtureResult {
  if(!this.enter())return suppressed;try{
   const a=this.active;if(!a||handle!==a.cap||!a.seal||seal!==a.seal)return suppressed
   if(a.state==='invalid'){this.tick(clock,now);return unknown}
   if(a.state!=='sealed'||!a.snapshot)return suppressed
   const timeOk=this.tick(clock,now);if(!timeOk||now>=a.attempt.deadline){this.poison(a);return unknown}
   const s=a.snapshot;a.snapshot=null;a.seal=null;a.state='consumed'
   const verdict=evaluateRouteObservationFixture(s)
   return verdict.kind==='OBSERVED'&&verdict.basis==='correlated-fixture-evidence'?Object.freeze({kind:'FIXTURE_ONLY',basis:'correlated-fixture-evidence'}):unknown
  }finally{this.leave()}
 }
 cancel(handle:unknown):CollectorReply {if(!this.enter())return 'SUPPRESSED';try{const a=this.active;return a&&handle===a.cap?this.poison(a):'SUPPRESSED'}finally{this.leave()}}
 close():void {if(this.active)this.poison(this.active);this.closed=true}
}
