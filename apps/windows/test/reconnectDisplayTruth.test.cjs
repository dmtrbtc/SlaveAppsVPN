const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const ts=require('typescript')
const base=path.resolve(__dirname,'../src/renderer/src')
const jsx=(type,props,key)=>({type,props,key})
function descendants(node){if(!node||typeof node!=='object')return [];if(Array.isArray(node))return node.flatMap(descendants);if(typeof node.type==='function')return descendants(node.type(node.props));return [node,...descendants(node.props?.children)]}
function text(node){if(node==null||typeof node==='boolean')return '';if(Array.isArray(node))return node.map(text).join(' ');if(typeof node==='object'){if(typeof node.type==='function')return text(node.type(node.props));return text(node.props?.children)}return String(node)}
function load(relative,mocks,globals={}){
 const js=ts.transpileModule(fs.readFileSync(path.join(base,relative),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText
 const exports={};new Function('exports','require',...Object.keys(globals),js)(exports,name=>{if(!Object.hasOwn(mocks,name))throw Error(`unexpected module ${name}`);return mocks[name]},...Object.values(globals));return exports
}
function actualMetaFixture(vpnApi = {}){
 let now=1000,statusListener;const stateInit={state:'disconnected',mode:'bypass',connectedAt:null,lastError:null};let data
 const create=()=>init=>{const set=change=>{data={...data,...(typeof change==='function'?change(data):change)}};const get=()=>data;data=init(set,get);const store=fn=>fn(data);store.getState=get;return store}
 const events=new Proxy({}, {get:(_,key)=>fn=>{if(key==='onVpnStatus')statusListener=fn;return ()=>{}}})
 const m=load('stores/vpn.store.ts',{'./reserve-session':{inAuto:()=>false,configuredPrimary:()=>null,enableAuto(){},stopReserve(){}},zustand:{create},'zustand/middleware':{subscribeWithSelector:f=>f},'@slave-vpn/shared':{INITIAL_VPN_STATUS:stateInit,EMPTY_TRAFFIC_STATS:{}},'../lib/api':{vpnApi,settingsApi:{},events},'../lib/platform':{IS_MOBILE:false},'./connection-target':{CONNECTION_AUTO_GROUP:'SLAVE-AUTO'}},{Date:{now:()=>now}})
 m.useVpnStore.getState().subscribeToEvents();return {store:m,emit(state,at,extra={}){now=at;statusListener({...stateInit,state,...extra});return m.useVpnStore.getState()},props(){const s=m.useVpnStore.getState();return {attempts:m.selectReconnectAttempts(s),startedAt:m.selectConnectionStartedAt(s)}}}
}
function viewFixture(){
 const slots=[],effects=[];let cursor=0,pending=[],scheduled=0,now=1000000
 const react={useState:initial=>{const i=cursor++;if(!Object.hasOwn(slots,i))slots[i]=initial;return [slots[i],v=>{slots[i]=typeof v==='function'?v(slots[i]):v}]},useEffect:(fn,deps)=>{const i=cursor++;const old=effects[i];if(!old||deps.some((d,j)=>d!==old.deps[j]))pending.push(()=>{old?.clean?.();effects[i]={deps,clean:fn()}})}}
 const {ReconnectDisplay}=load('components/connection/ReconnectDisplay.tsx',{react,'react/jsx-runtime':{jsx,jsxs:jsx,Fragment:'fragment'},'framer-motion':{motion:{div:'motion.div',p:'motion.p'}},'lucide-react':{RefreshCw:'RefreshCw'},'../../lib/utils':{cn:(...a)=>a.filter(Boolean).join(' ')}},{Date:{now:()=>now},setInterval:()=>++scheduled,clearInterval:()=>{}})
 return {render(props){cursor=0;pending=[];const tree=ReconnectDisplay(props);for(const cb of pending)cb();return tree},get scheduled(){return scheduled}}
}
test('actual VPN store receives repeated recovery statuses but synthetic transition count remains 1, initial start remains old',()=>{
 const f=actualMetaFixture();f.emit('connecting',1000);f.emit('connected',2000);for(let n=0;n<5;n++)f.emit('reconnecting',900000+n*10000);assert.deepEqual(f.props(),{attempts:1,startedAt:1000})
 f.emit('error',1000001);assert.equal(f.props().startedAt,null);f.emit('disconnected',1000002);assert.equal(f.props().attempts,0)
})
test('first recovery status cannot present state-entry count as attempt number or 20 percent progress',()=>{
 const f=actualMetaFixture();f.emit('connecting',1000);f.emit('connected',2000);f.emit('reconnecting',900000);const v=viewFixture();v.render(f.props());const tree=v.render(f.props());assert.ok(!/\u041f\u043e\u043f\u044b\u0442\u043a\u0430\s+1|\u041f\u0435\u0440\u0432\u0430\u044f \u043f\u043e\u043f\u044b\u0442\u043a\u0430/i.test(text(tree)),text(tree));assert.ok(!descendants(tree).some(n=>typeof n.props?.animate?.width==='string'&&n.props.animate.width.endsWith('%')))
})
test('later synthetic counts cannot claim exhausted/unstable network or progress',()=>{
 const v=viewFixture();for(const attempts of [2,4,5,20,NaN]){const tree=v.render({attempts,startedAt:null});assert.ok(!descendants(tree).some(n=>typeof n.props?.animate?.width==='string'&&n.props.animate.width.endsWith('%')));assert.ok(!/\u0441\u0435\u0442\u044c \u043d\u0435\u0441\u0442\u0430\u0431\u0438\u043b\u044c\u043d\u0430|\u043b\u0438\u043c\u0438\u0442 \u043f\u043e\u043f\u044b\u0442\u043e\u043a/i.test(text(tree)));assert.ok(!descendants(tree).some(n=>typeof n.props?.className==='string'&&n.props.className.includes('text-error')))}
})
test('initial connection duration is not recovery elapsed time; no interval or fake duration',()=>{
 const v=viewFixture();v.render({attempts:1,startedAt:1000});const tree=v.render({attempts:1,startedAt:1000});assert.equal(v.scheduled,0);assert.doesNotMatch(text(tree),/\d/)
})
test('recovery view keeps neutral visible status and real cancel guidance without introducing actions',()=>{
 const v=viewFixture();const tree=v.render({attempts:4,startedAt:1000,canCancelRecovery:true});assert.match(text(tree),/\u0412\u043e\u0441\u0441\u0442\u0430\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435 \u0441\u043e\u0435\u0434\u0438\u043d\u0435\u043d\u0438\u044f/);assert.match(text(tree),/\u043d\u0430\u0436\u043c\u0438\u0442\u0435 \u043a\u043d\u043e\u043f\u043a\u0443 \u043f\u043e\u0434\u043a\u043b\u044e\u0447\u0435\u043d\u0438\u044f/);assert.ok(!descendants(tree).some(n=>n.props?.onClick||n.props?.role==='progressbar'))
})

// Exercise the real Dashboard -> RightColumn -> display and Orb -> store paths.
// Only the UI framework, unrelated widgets and platform I/O are doubles.
function dashboardFixture(store) {
  const ui = {
    react: { useCallback: fn => fn },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'framer-motion': {
      motion: { div: 'motion.div', button: 'motion.button' },
      AnimatePresence: 'AnimatePresence',
      useReducedMotion: () => true,
    },
    'lucide-react': { Shield: 'Shield', RefreshCw: 'RefreshCw' },
    '../../lib/utils': { cn: (...classes) => classes.filter(Boolean).join(' ') },
  }
  const modules = {
    ...ui,
    '../lib/utils': {},
    '../android/app-visibility': {},
    '../stores/vpn.store': store,
  }
  for (const name of ['AuroraOrb', 'ReconnectDisplay', 'ConnectionPhaseTracker']) {
    const file = 'components/connection/' + name
    modules['../' + file] = load(file + '.tsx', ui)
  }
  for (const widget of [
    'connection/ConnectionQualityBadge', 'connection/ConnectionTargetSelector',
    'connection/TrafficRouteIndicator', 'traffic/TrafficSparkline',
    'connections/ActiveConnectionsPanel', 'profile/ProfileSwitcher',
    'update/UpdateBanner', 'subscriptions/SubscriptionExpiryBanner',
    'ui/badge', 'ui/button', 'ui/stat-tile',
  ]) {
    modules['../components/' + widget] = {}
  }
  const { DashboardPage } = load('pages/DashboardPage.tsx', modules)
  return () => descendants(DashboardPage())
}

for (const [recovery, canCancel] of [
  [undefined, false], [null, false], ['waiting', true], ['reconnecting', true],
]) {
  test('Dashboard cancellation matches the actual orb for networkRecovery=' + recovery, () => {
    const calls = []
    const fixture = actualMetaFixture({
      connect: () => calls.push('connect'),
      disconnect: () => calls.push('disconnect'),
    })
    const render = dashboardFixture(fixture.store)
    fixture.emit('connected', 1000)
    fixture.emit('reconnecting', 2000, recovery === undefined ? {} : { networkRecovery: recovery })
    const nodes = render()
    const buttons = nodes.filter(node => node.type === 'motion.button')
    assert.equal(buttons.length, 1)
    const button = buttons[0].props
    assert.equal(button.disabled, !canCancel)
    const paragraphs = nodes.filter(node => node.type === 'p').map(text)
    const hints = paragraphs.filter(line => line.includes('нажмите кнопку подключения'))
    assert.equal(hints.length, canCancel ? 1 : 0, 'guidance must match the available action')
    assert.ok(nodes.some(node => node.type === 'span' && text(node) === 'Восстановление соединения'))
    assert.deepEqual(calls, [])
    // Also invoke the disabled handler directly to check its own guard.
    button.onClick()
    assert.deepEqual(calls, canCancel ? ['disconnect'] : [])
    const state = fixture.store.useVpnStore.getState()
    assert.equal(state.status.state, canCancel ? 'disconnecting' : 'reconnecting')
  })
}
