/** Mount through Cordis so undeclared service reads cannot hide behind `new`. */
import assert from 'node:assert/strict';
import {Context} from '@deepseek-ai/cordis';
import {SessionProjectionRegistry} from '@deepseek-ai/dsh-session-projection';
import {SessionStore} from '@deepseek-ai/dsh-session';
import {LlmRuntime} from '@deepseek-ai/dsh-llm';
import {TokenMeter} from '@deepseek-ai/dsh-token-meter';
import {SystemPrompt} from '@deepseek-ai/dsh-system-prompt';
import {ToolRuntime} from '@deepseek-ai/dsh-tools';
import * as preset from '../lib/preset-entry.js';
import {LiteCompactionEngine} from '../lib/lite-compaction.js';
import {BasicCompactionEngine} from '@deepseek-ai/dsh-compaction-basic';

const ctx=new Context();
// All services are sibling plugins, as in a real preset. Root `new Service`
// construction makes them visible to descendants and masks missing injection.
await ctx.plugin(SessionProjectionRegistry);
await ctx.plugin(SessionStore);
await ctx.plugin(LlmRuntime);
await ctx.plugin(TokenMeter);
try {
 const fiber=ctx.plugin(LiteCompactionEngine,{auto:false,maxTokens:8192,headroomTokens:8192});
 assert.equal(fiber.state,0,'must wait for systemPrompt rather than reading an undeclared service');
 await ctx.plugin(SystemPrompt,{includeHarnessIdentity:false,includeRuntimeContext:true,personaPrefix:'',personaSuffix:''});
 await fiber;
 assert.equal(fiber.state,2,String(fiber._error || 'plugin must be active'));
 assert.ok(ctx.compaction,'the actual compaction service must be published');
 assert.ok(ctx.compaction instanceof BasicCompactionEngine);
 assert.ok(ctx.compaction instanceof LiteCompactionEngine);
 assert.equal(ctx.compaction.config.maxTokens,8192);
 await ctx.plugin(ToolRuntime);
 const providers=[];await ctx.plugin({name:'test-skill-service',apply(scope){scope.provide('skills');scope.set('skills',{registerProvider(factory){providers.push(factory());return ()=>{};}});}});
 const forensics=ctx.plugin(preset,{ modelClass: 'unknown' });await forensics;assert.equal(forensics.state,2,String(forensics._error || 'preset must be active'));
 assert.equal(ctx.tools.schemas().filter(t=>t.name.startsWith('dfir_')).length,27);
 assert.equal(providers.length,1);
 await forensics.dispose();
 assert.equal(ctx.tools.schemas().filter(t=>t.name.startsWith('dfir_')).length,0);
 const reloaded=ctx.plugin(preset,{ modelClass: 'unknown' });await reloaded;assert.equal(reloaded.state,2);
 assert.equal(ctx.tools.schemas().filter(t=>t.name.startsWith('dfir_')).length,27);
 console.log('Real Cordis plugin lifecycle passed: declared dependencies, compaction service and runtime-context hook.');
}finally{await ctx.fiber.dispose();}
