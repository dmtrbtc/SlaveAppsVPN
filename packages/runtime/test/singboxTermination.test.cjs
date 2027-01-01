const {test}=require('node:test')
const assert=require('node:assert/strict')
const {EventEmitter}=require('node:events')
const {SingboxProcessManager}=require('../dist/singbox/SingboxProcessManager')
const {SingboxEngine}=require('../dist/engine/SingboxEngine')
const {EngineEventBus}=require('../dist/engine/EngineEvents')
const flush=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve()}
const fake=()=>{const m=new SingboxProcessManager(new EngineEventBus());const p=new EventEmitter();const signals=[];p.pid=123;p.kill=s=>{signals.push(s);return true};m.process=p;return {m,p,signals}}
test('singbox termination only completes after confirmed forced exit',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake();let done=false
 const pending=m.kill().then(()=>{done=true})
 t.mock.timers.tick(5000);await flush();const prematurely=done
 p.emit('exit',0);await pending
 assert.deepEqual(signals,['SIGTERM','SIGKILL'])
 assert.equal(prematurely,false);assert.equal(m.getPid(),null)
 assert.equal(p.listenerCount('exit'),0)
})
test('singbox missing exit rejects and retains handle for retry',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake()
 const outcome=m.kill().then(()=>({ok:true}),e=>({ok:false,message:String(e)}))
 t.mock.timers.tick(5000);await flush();t.mock.timers.tick(5000);await flush()
 const result=await outcome
 assert.equal(result.ok,false);assert.match(result.message,/exit|termination/i)
 assert.equal(m.process,p);assert.equal(m.getPid(),123)
 const next=m.kill();p.emit('exit',0);await next
 assert.equal(m.getPid(),null);assert.deepEqual(signals,['SIGTERM','SIGKILL','SIGTERM'])
})
test('singbox concurrent cleanup shares one termination result',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake()
 const a=m.kill(),b=m.kill();p.emit('exit',0);await Promise.all([a,b])
 assert.deepEqual(signals,['SIGTERM']);assert.equal(m.getPid(),null)
})
test('singbox start cannot overwrite config while prior process termination unconfirmed',async()=>{
 const e=new SingboxEngine();e.initConfig={workingDir:'synthetic'};e.api={};let write=0,spawn=0
 e.processManager.getPid=()=>123;e.processManager.kill=async()=>{throw Error('termination unconfirmed')}
 e.writeConfig=async()=>{write++};e.processManager.spawn=async()=>{spawn++;throw Error('prior process alive')}
 await assert.rejects(e.start({generatorSettings:{tunEnabled:false}}))
 assert.equal(write,0);assert.equal(spawn,0)
})
test('singbox dispose does not report idle if process termination unconfirmed',async()=>{
 const e=new SingboxEngine();e.fsm.transition('starting');e.fsm.transition('running')
 e.processManager.getPid=()=>123;e.processManager.kill=async()=>{throw Error('termination unconfirmed')}
 await assert.rejects(e.dispose(),/termination unconfirmed/)
 assert.notEqual(e.getState(),'idle')
})
test('singbox normal exit confirmation resolves without escalation',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake();const pending=m.kill()
 p.emit('exit',0);await pending;t.mock.timers.tick(10000)
 assert.deepEqual(signals,['SIGTERM']);assert.equal(m.getPid(),null)
})

test('singbox signal failure removes pending escalation and retains process',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake()
 p.kill=s=>{signals.push(s);throw Error('synthetic signal failure')}
 await assert.rejects(m.kill(),/synthetic signal failure/)
 assert.equal(m.getPid(),123)
 assert.equal(p.listenerCount('exit'),0)
 t.mock.timers.tick(10000)
 assert.deepEqual(signals,['SIGTERM'])
})
