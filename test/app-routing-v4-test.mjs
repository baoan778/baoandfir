import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerTools } from '../lib/tools.js';
import { resolveSkill } from '../lib/skill-roots.js';
const dir = await mkdtemp(join(tmpdir(),'dfir-app-v4-'));
// Session bindings must not land in the live profile: `dfir_open` persists one
// per case under <DSH_HOME>/profiles/<profile>/data/dfir-lite-bindings, so an
// unisolated test leaves test litter in the real profile forever (145 such
// files had accumulated in the desktop profile before this was isolated).
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const apk=join(dir,'target.apk'), server=join(dir,'server.E01');
let wrongIdentity=true;
try {
  await writeFile(apk,'synthetic APK'); await writeFile(server,'synthetic server');
  const list=[];
  registerTools({tools: { guard() { return () => {}; }, register(d){list.push(d);},guard(){}},get(){return {get:()=>dir};}}, { modelClass: 'unknown', liteOptions:{flowOptions:{enforceLeases:false},
    gesRunner:async()=>({ok:false,stdout:'',stderr:'synthetic unavailable'}),
    appRunner:async input=> input.action==='health' ? {ok:true,data:{}} : {ok:true,data:{cid:'1',aid:'2',filePath:wrongIdentity?join(dir,'different.apk'):apk}},
  }});
  const by=Object.fromEntries(list.map(t=>[t.name,t])), exec={agent:{session:{id:'app-server'}}};
  const call=(name,args)=>by[name].execute(args,exec);
  await call('dfir_open',{caseName:'synthetic',evidence:[{path:server,kind:'server'},{path:apk,kind:'app'}],questions:[{id:'Q1',text:'APP 源码？',evidenceRefs:['ev-2']},{id:'Q2',text:'服务器业务库？',evidenceRefs:['ev-1']}]});
  await call('dfir_source',{action:'inspect',evidenceRef:'ev-1'});
  await call('dfir_source',{action:'fallback',evidenceRef:'ev-1',reason:'火眼服务未启动，服务器需要定向挂载或仿真',query:'server vm'});
  const inspected=await call('dfir_source',{action:'inspect',evidenceRef:'ev-2'});
  // 产品卡不入库：只有装了商业套件（或设了 BAOANDFIR_SKILL_DIRS）的机器才会
  // 返回 thunder 卡；公开仓库/CI 上这两条按缺席跳过，其余路由断言照旧。
  if (resolveSkill('thunder-app-analysis')) {
    assert.ok(inspected.skills.some(s=>s.name==='thunder-app-analysis'));
    assert.ok(inspected.skills.some(s=>s.name==='thunder-app-static-analysis'));
  } else {
    console.log('note: commercial APPAnalysis skills absent on this host; thunder routing assertions skipped');
  }
  // 有产品卡时先撞「精确导入」身份门禁；没有产品卡时先撞 prepare 门禁（缺 Skill）。
  // 两者都是拒绝，顺序差异来自本机是否装了商业套件。
  const hasProduct = Boolean(resolveSkill('thunder-app-analysis'));
  await assert.rejects(
    call('dfir_app',{action:'static',cid:'1',aid:'2',evidenceRefs:['ev-2']}),
    hasProduct ? /精确导入/ : /prepare/,
  );
  await assert.rejects(call('dfir_source',{action:'bind-app',evidenceRef:'ev-2',cid:'1',aid:'2'}),/exact APK/);
  wrongIdentity=false;
  await call('dfir_source',{action:'bind-app',evidenceRef:'ev-2',cid:'1',aid:'2'});
  await assert.rejects(call('dfir_app',{action:'source',cid:'1',aid:'2',evidenceRefs:['ev-2']}),/prepare/);
  if (resolveSkill('thunder-app-analysis')) {
    const product=await call('dfir_source',{action:'prepare',evidenceRef:'ev-2',capability:'app-source'});
    assert.ok(product.skills[0].content.length>200);
  } else {
    // 没有产品卡时 prepare 必须拒绝并给出可操作提示（设 BAOANDFIR_SKILL_DIRS 或装商业套件），
    // 而不是把整个 inspect/路由链路打断。
    await assert.rejects(
      call('dfir_source',{action:'prepare',evidenceRef:'ev-2',capability:'app-source'}),
      /Required product Skill not found|BAOANDFIR_SKILL_DIRS/,
    );
  }
  await assert.rejects(
    call('dfir_app',{action:'static',cid:'OTHER',aid:'2',evidenceRefs:['ev-2']}),
    hasProduct ? /不能猜/ : /prepare/,
  );
  await assert.rejects(
    call('dfir_app',{action:'raw',argv:['analysis'],evidenceRefs:['ev-2']}),
    /raw/,
  );
  await assert.rejects(call('dfir_emulate',{action:'create',confirm:true,imagePaths:[server],evidenceRefs:['ev-1']}),/BootMagix/);
  const boot=await call('dfir_source',{action:'prepare',evidenceRef:'ev-1',capability:'emulation'});
  assert.equal(boot.skills[0].name,'create-vm'); assert.ok(boot.skills[0].content.length>200);
  await call('dfir_scope',{action:'question',questionId:'Q1',evidenceRefs:['ev-1','ev-2'],reason:'本题需要关联 APP 与同案服务器记录'});
  const p=await call('dfir_checkpoint',{action:'plan'}); assert.ok(p.plan.groups.find(g=>g.questionIds.includes('Q1')).evidenceRefs.includes('ev-1'));
  console.log('APP/server routing passed: real product Skill reads, exact APK binding, wrong IDs refused, BootMagix preparation required. No commercial analysis or VM started.');
} finally {await rm(dir,{recursive:true,force:true});}
