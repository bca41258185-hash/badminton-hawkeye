
const {chromium}=require('/usr/local/lib/pnpm/5/node_modules/playwright-core');
const assert=require('node:assert/strict');
const {pathToFileURL}=require('node:url');
const root=require('node:path').resolve(__dirname,'..');
const pageURL=pathToFileURL(root+'/index.html').href;
(async()=>{
 const b=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true,args:['--no-sandbox','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
 global.out=[];const log=(k,v)=>{out.push(k+': '+JSON.stringify(v));};
 async function mk(vp,mobile,perm){const ctx=await b.newContext({viewport:vp,hasTouch:!!mobile,isMobile:!!mobile,permissions:perm?['camera']:[]});const p=await ctx.newPage();p.logs=[];p.on('console',m=>{if(['error','warning'].includes(m.type()))p.logs.push(m.type()+': '+m.text())});p.on('pageerror',e=>p.logs.push('PAGEERROR '+e));p.on('requestfailed',r=>p.logs.push('REQFAIL '+r.url()));await p.goto(pageURL);await p.waitForTimeout(1500);return p;}
 // demo (no camera permission)
 const d=await mk({width:1280,height:800},false,false);
 const st=()=>d.evaluate(()=>__hawkeye.getState());
 let s=await st();log('initial',s);
 assert(s.mode==='demo','default demo');
 // ball detected
 const seen=new Set();let det=0;
 for(let i=0;i<40;i++){s=await st();if(s.ball && s.measured)det++;if(s.verdict)seen.add(s.verdict);await d.waitForTimeout(250);}
 log('detected frames of 40',det);log('verdicts over 10s',[...seen]);
 assert(det>=28);assert(seen.has('IN')&&seen.has('OUT'),'in/out toggles');
 // fixed ball
 await d.evaluate(()=>__hawkeye.setDemoBall(6.7,3.05));await d.waitForTimeout(800);s=await st();log('fixed in',s.court,s.verdict);assert(s.verdict==='IN');
 await d.evaluate(()=>__hawkeye.setDemoBall(14.5,3.05));await d.waitForTimeout(800);s=await st();log('fixed out',s.court,s.verdict);assert(s.verdict==='OUT');
 await d.evaluate(()=>__hawkeye.setDemoBall(null));
 async function fixed(x,y) {
   await d.evaluate(([x,y])=>__hawkeye.setDemoBall(x,y),[x,y]);
   await d.waitForTimeout(600);
   const {court,verdict,reason}=await st();
   log('fixed '+[x,y],{court,verdict,reason});
   assert(court && Math.hypot(court.x-x,court.y-y)<.35,'position '+[x,y]);
   assert.equal(await d.locator('#reason').innerText(),reason);
   assert(await d.locator('#reason').isVisible());
   return [verdict,reason];
 }
 await fixed(10,1.7);
 await fixed(8.68,2);
 await d.evaluate(()=>__hawkeye.setDemoShuttle(false));
 await d.waitForTimeout(1000);
 assert.equal((await st()).ball,null);
 await d.evaluate(()=>__hawkeye.setDemoShuttle(true));
 for (const [match,type,x,y,v,r] of [
   ['singles','rally',5,.2,'OUT','出界：超過單打邊線'],
   ['doubles','rally',5,.2,'IN','界內：在雙打邊線內'],
   ['singles','serve',8,2,'OUT','發球未過前發球線'],
   ['singles','serve',4,2,'OUT','發球失誤：落在己方半場'],
   ['singles','serve',10,4,'OUT','發球未落在對角發球區'],
   ['doubles','serve',13,2,'OUT','發球超過雙打後發球線'],
   ['doubles','serve',10,1.5,'IN','發球成功：落在對角發球區']
 ]) {
   await d.evaluate(r=>__hawkeye.setRules(r),{match,type,serverHalf:'left',serverScore:0});
   assert.deepEqual(await fixed(x,y),[v,r]);
 }
 await d.screenshot({path:root+'/review/serve-mode.png'});
 await d.evaluate(()=>__hawkeye.setDemoBall(null));
 await d.locator('#serverScore').fill('3');
 assert.equal(await d.locator('#serverCourt').innerText(),'左發球區');
 await d.locator('#serverHalf').selectOption('right');
 const savedRules = (await st()).rules;
 assert.deepEqual(savedRules,{match:'doubles',type:'serve',serverHalf:'right',serverScore:3});
 // drag corner
 const before=(await st()).corners;
 const cv=await d.evaluate(()=>{const c=document.querySelector('canvas');const r=c.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}});
 log('canvas',cv);
 const c0=before[0];const px=cv.x+(Array.isArray(c0)?c0[0]:c0.x)*cv.w, py=cv.y+(Array.isArray(c0)?c0[1]:c0.y)*cv.h;
 await d.mouse.move(px,py);await d.mouse.down();await d.mouse.move(px+60,py+40,{steps:8});await d.mouse.up();await d.waitForTimeout(300);
 const after=(await st()).corners;log('corner0 before/after',[before[0],after[0]]);
 assert(JSON.stringify(before[0])!==JSON.stringify(after[0]),'corner moved');
 await d.reload();await d.waitForTimeout(1200);assert.deepEqual((await st()).rules,savedRules);const re=(await st()).corners;log('persisted',JSON.stringify(re[0])===JSON.stringify(after[0]));assert(JSON.stringify(re[0])===JSON.stringify(after[0]));
 await d.evaluate(()=>__hawkeye.setCorners([[0.5,0.5],[0.5,0.5],[0.5,0.5],[0.5,0.5]])).catch(e=>log('degenerate err',String(e)));await d.waitForTimeout(500);
 log('degenerate logs',d.logs);
 await d.evaluate(()=>localStorage.clear());await d.reload();await d.waitForTimeout(1500);
 await fixed(9.5,1.8);
 await d.screenshot({path:root+'/review/desktop-demo.png'});
 log('desktop logs',d.logs);assert.equal(d.logs.length,0);
 // fake camera
 const c=await mk({width:1280,height:800},false,true);
 await c.evaluate(()=>__hawkeye.setMode('camera'));await c.waitForTimeout(2000);
 const cs=await c.evaluate(()=>__hawkeye.getState());log('camera',{mode:cs.mode,ball:cs.ball,verdict:cs.verdict});
 const vid=await c.evaluate(()=>{const v=document.querySelector('video');return v?{w:v.videoWidth,h:v.videoHeight,rs:v.readyState}:null});log('video',vid);
 await c.screenshot({path:root+'/review/desktop-camera.png'});log('camera logs',c.logs);assert.equal(c.logs.length,0);
 // mobile portrait + landscape
 const m=await mk({width:390,height:844},true,false);await m.evaluate(()=>__hawkeye.setDemoBall(9.5,1.8));await m.waitForTimeout(1200);
 await m.screenshot({path:root+'/review/mobile-portrait.png'});
 const ov=await m.evaluate(()=>({sw:document.documentElement.scrollWidth,cw:document.documentElement.clientWidth,sh:document.documentElement.scrollHeight,ch:window.innerHeight}));log('mobile overflow',ov);
 const ms=await m.evaluate(()=>__hawkeye.getState());log('mobile',{ball:!!ms.ball,verdict:ms.verdict});assert(ms.ball&&ms.verdict==='IN','mobile IN');
 log('mobile logs',m.logs);assert.equal(m.logs.length,0);
 const l=await mk({width:844,height:390},true,false);await l.evaluate(()=>__hawkeye.setDemoBall(4,3.5));await l.waitForTimeout(1000);await l.screenshot({path:root+'/review/mobile-landscape.png'});log('landscape logs',l.logs);
 assert.equal(l.logs.length,0);
 console.log(out.join('\n'));
 await b.close();
})().catch(e=>{console.log((global.out||[]).join('\n'));console.log('FAIL',e.stack.split('\n').slice(0,4).join('\n'));process.exit(1)});
