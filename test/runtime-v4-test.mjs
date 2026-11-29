/** Exercise the installed DSH registry and monotonic guard pipeline. */
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools';
import * as nativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { registerTools } from '../lib/tools.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = await mkdtemp(join(tmpdir(),'dfir-real-runtime-'));
// Session bindings must not land in the live profile: `dfir_open` persists one
// per case, so an unisolated test writes test litter into
// <DSH_HOME>/profiles/<profile>/data/dfir-lite-bindings and leaves it there
// forever. 145 such files had accumulated in the real desktop profile before
// this line existed.
process.env.DFIR_BINDINGS_DIR = join(dir, 'bindings');
const old = process.cwd();
const ctx = new Context();
ctx.provide('systemPrompt');
ctx.set('systemPrompt',{ tools() {}, section() {} });
// Since DSH 0.2.2 a service only finishes wiring when Cordis mounts it; a bare
// `new ToolRuntime(ctx)` leaves `execute` without a native executor.
await ctx.plugin(ToolRuntime, {});
await ctx.plugin(nativeExecutor, {});
const registry = ctx.get('tools');
let actualReads=0;
ctx.tools.register(defineTool({ name:'read_file',description:'synthetic read probe',parameters:{path:{type:'string',required:true}},output:{schema:{type:'object',additionalProperties:true},render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}]},async execute(){actualReads++;return {ok:true};} }));
registerTools(ctx,{ modelClass: 'unknown', liteOptions:{flowOptions:{enforceLeases:false},gesRunner:async()=>({ok:false,error:'synthetic unavailable',stdout:'',stderr:''})}});
let n=0;
// DSH 0.2.2 batch dispatch: calls carry JSON arguments and settle inside
// `results[i].result`. The helper keeps the old `(name,args) -> result` shape.
const call=async(name,args)=>{const batch=await registry.execute({calls:[{id:`t${++n}`,name,arguments:JSON.stringify(args)}],signal:new AbortController().signal});return batch.results[0].result;};
try {
  process.chdir(dir); await writeFile('pc.E01','synthetic');
  const denied=await call('read_file',{path:join(dir,'pc.E01')}); assert.equal(denied.isError,true);assert.equal(actualReads,0);
  const opened=await call('dfir_open',{caseName:'runtime',evidence:[{path:join(dir,'pc.E01'),kind:'computer'}],questions:[{id:'Q1',text:'版本？'}]});
  assert.equal(opened.isError,false,JSON.stringify(opened));
  const gate=await call('read_file',{path:join(dir,'pc.E01')}); assert.equal(gate.isError,true);assert.equal(actualReads,0);
  const source=await call('dfir_source',{action:'inspect',evidenceRef:'ev-1'}); assert.equal(source.isError,false,JSON.stringify(source));
  const stillGated=await call('read_file',{path:join(dir,'pc.E01')}); assert.equal(stillGated.isError,false);assert.equal(actualReads,1);
  const fallback=await call('dfir_source',{action:'fallback',evidenceRef:'ev-1',reason:'火眼服务不可用，需用本地工具读取此登记检材',query:'registry'});assert.equal(fallback.isError,false,JSON.stringify(fallback));
  const outside=await call('read_file',{path:join(dir,'unrelated.E01')});assert.equal(outside.isError,true);assert.equal(actualReads,1);
  const allowed=await call('read_file',{path:join(dir,'pc.E01')});assert.equal(allowed.isError,false,JSON.stringify(allowed));assert.equal(actualReads,2);
  console.log('Installed DSH ToolRuntime pipeline passed: guard denial prevents body dispatch; scope and output canonicalization exercised.');
} finally { process.chdir(old); await rm(dir,{recursive:true,force:true}); }
