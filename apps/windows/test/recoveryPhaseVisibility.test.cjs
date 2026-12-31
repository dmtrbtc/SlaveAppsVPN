const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const ts=require('typescript')
const filename=path.resolve(__dirname,'../src/renderer/src/components/connection/ConnectionPhaseTracker.tsx')
const jsx=(type,props,key)=>({type,props,key})
function descendants(node){if(!node||typeof node!=='object')return [];if(Array.isArray(node))return node.flatMap(descendants);if(typeof node.type==='function')return descendants(node.type(node.props));return [node,...descendants(node.props?.children)]}
function text(node){if(node==null||typeof node==='boolean')return '';if(Array.isArray(node))return node.map(text).join(' ');if(typeof node==='object'){if(typeof node.type==='function')return text(node.type(node.props));return text(node.props?.children)}return String(node)}
function fixture(){
 const slots=[],effects=[],timers=new Map();let cursor=0,pending=[],next=0,now=0,scheduled=0
 const react={
  useRef:initial=>{const i=cursor++;if(!slots[i])slots[i]={current:initial};return slots[i]},
  useState:initial=>{const i=cursor++;if(!Object.hasOwn(slots,i))slots[i]=typeof initial==='function'?initial():initial;return [slots[i],v=>{slots[i]=typeof v==='function'?v(slots[i]):v}]},
  useEffect:(fn,deps)=>{const i=cursor++;const old=effects[i];if(!old||deps.some((d,j)=>d!==old.deps[j]))pending.push(()=>{old?.clean?.();effects[i]={deps,clean:fn()}})}
 }
 const mocks={react,'react/jsx-runtime':{jsx,jsxs:jsx,Fragment:'fragment'},'framer-motion':{motion:{div:'motion.div'},AnimatePresence:'AnimatePresence'},'lucide-react':{Check:'Check',X:'X',Circle:'Circle'},'../../lib/utils':{cn:(...a)=>a.filter(Boolean).join(' ')}}
 const code=ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText
 const exports={};new Function('exports','require','setTimeout','clearTimeout',code)(exports,name=>{if(!Object.hasOwn(mocks,name))throw Error(`unexpected module ${name}`);return mocks[name]},(fn,delay)=>{const id=++next;scheduled++;timers.set(id,{fn,at:now+delay});return id},id=>timers.delete(id))
 function render(state){cursor=0;pending=[];const tree=exports.ConnectionPhaseTracker({connectionState:state});for(const fn of pending)fn();return tree}
 return {render,advance(ms){now+=ms;for(const [id,t] of [...timers].sort((a,b)=>a[1].at-b[1].at)){if(t.at<=now&&timers.has(id)){timers.delete(id);t.fn()}}},get scheduled(){return scheduled},get pending(){return timers.size}}
}
for(const state of ['connecting','reconnecting'])test('unresolved '+state+' cannot show completed runtime/DNS/handshake/connectivity stages after time passes',()=>{
  const f=fixture();f.render(state);f.render(state);f.advance(4850);const tree=f.render(state)
  assert.equal(descendants(tree).filter(n=>n.type==='Check').length,0,`${state}: no positive stage proof`)
  assert.equal(f.scheduled,0,`${state}: no fabricated completion timers`)
})
test('active transition has accessible indeterminate status and no unsupported phase count or progress',()=>{
 for(const [state,label] of [['connecting','\u0423\u0441\u0442\u0430\u043d\u0430\u0432\u043b\u0438\u0432\u0430\u0435\u043c \u0441\u043e\u0435\u0434\u0438\u043d\u0435\u043d\u0438\u0435\u2026'],['reconnecting','\u0412\u043e\u0441\u0441\u0442\u0430\u043d\u0430\u0432\u043b\u0438\u0432\u0430\u0435\u043c \u0441\u043e\u0435\u0434\u0438\u043d\u0435\u043d\u0438\u0435\u2026']]){
  const f=fixture();const tree=f.render(state);const all=descendants(tree)
  const status=all.find(n=>n.props?.role==='status');assert.ok(status,`${state}: accessible status`);assert.ok(text(status).includes(label));assert.ok(text(status).includes('\u041e\u0436\u0438\u0434\u0430\u0435\u043c \u0440\u0435\u0437\u0443\u043b\u044c\u0442\u0430\u0442 \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f.'))
  assert.ok(!all.some(n=>n.props?.role==='progressbar'||n.props?.['aria-valuenow']!==undefined));assert.ok(!all.some(n=>n.type==='Check'))
 }
})
test('connected, error, disconnecting/canceled never render pending progress; no late timers',()=>{
 for(const state of ['connected','error','disconnecting','disconnected']){
  const f=fixture();f.render('reconnecting');f.advance(1000);assert.equal(f.render(state),null,state);f.advance(60000);assert.equal(f.render(state),null,state);assert.equal(f.pending,0)
 }
})
