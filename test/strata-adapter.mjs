/** Test adapter for the already-loaded local endpoint; no secrets or model reloads. */
import {LlmAdapter,attributionHeaders} from '@deepseek-ai/dsh-llm';
export function wireMessages(messages){return messages.map(m=>{
 const text=(m.content || []).filter(b=>b.type==='text').map(b=>b.text).join('\n');
 if(m.role==='tool')return {role:'tool',tool_call_id:m.toolCallId || m.source?.callId,content:text};
 const out={role:m.role,content:text || null};
 if(m.role==='assistant'){
  const reason=(m.content || []).filter(b=>b.type==='reasoning').map(b=>b.text).join('\n');if(reason)out.reasoning_content=reason;
  const calls=(m.content || []).filter(b=>b.type==='tool-call');if(calls.length)out.tool_calls=calls.map(b=>({id:b.id,type:'function',function:{name:b.name,arguments:b.arguments}}));
 }
 return out;
});}
export class StrataAdapter extends LlmAdapter {
 constructor({baseURL='http://127.0.0.1:47831/v1',model='swift-iq3_s',record,temperature=0.7}={}){super();this.baseURL=baseURL;this.model=model;this.record=record;this.temperature=temperature;this.records=[];}
 async resolveModel(provider,id){return {provider,id,name:id,context:{contextWindow:200000},inputModalities:['text']};}
 async *stream(options){
  const start=performance.now(),record={purpose:options.purpose || 'agent',model:options.model,inputMessages:options.messages.length,maxTokens:options.maxTokens || 4096,temperature:this.temperature,firstTokenMs:null,firstTextMs:null};
  const body={model:options.model,messages:wireMessages(options.messages),max_tokens:record.maxTokens,temperature:this.temperature,top_p:0.95,seed:42,stream:true,stream_options:{include_usage:true}};
  if(options.tools?.length)body.tools=options.tools.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.parameters}}));
  const response=await fetch(this.baseURL+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',...attributionHeaders()},body:JSON.stringify(body),signal:AbortSignal.any([...(options.signal?[options.signal]:[]),AbortSignal.timeout(240000)])});
  if(!response.ok)throw new Error('Local Strata HTTP '+response.status+': '+(await response.text()).slice(0,1000));
  let buffer='',indexMap=new Map(),nextIndex=0,finish='stop',seenText=false;
  const indexFor=k=>{if(!indexMap.has(k))indexMap.set(k,nextIndex++);return indexMap.get(k);};
  const reader=response.body.getReader(),decoder=new TextDecoder();
  try{
   while(true){const r=await reader.read();if(r.done)break;buffer+=decoder.decode(r.value,{stream:true});const lines=buffer.split('\n');buffer=lines.pop();
    for(const line of lines){if(!line.startsWith('data:'))continue;const raw=line.slice(5).trim();if(!raw || raw==='[DONE]')continue;
     let value;try{value=JSON.parse(raw);}catch{continue;}
     if(value.error)throw new Error(JSON.stringify(value.error));
     if(value.usage){record.usage=value.usage;yield {type:'usage',usage:{inputTokens:value.usage.prompt_tokens || 0,outputTokens:value.usage.completion_tokens || 0,totalTokens:value.usage.total_tokens || 0,...(value.usage.prompt_tokens_details?.cached_tokens?{cacheReadTokens:value.usage.prompt_tokens_details.cached_tokens}:{})}};}
     if(value.timings)record.serverTimings=value.timings;
     const choice=value.choices?.[0];if(!choice)continue;
     if(choice.finish_reason)finish=choice.finish_reason;
     const d=choice.delta || {};
     if(d.reasoning_content || d.reasoning){record.firstTokenMs??=performance.now()-start;yield {type:'reasoning-delta',index:indexFor('reasoning'),text:d.reasoning_content || d.reasoning};}
     if(d.content){record.firstTokenMs??=performance.now()-start;record.firstTextMs??=performance.now()-start;seenText=true;yield {type:'text-delta',index:indexFor('text'),text:d.content};}
     for(const call of d.tool_calls || []){record.firstTokenMs??=performance.now()-start;const key='tool-'+call.index;const previous=indexMap.get('id-'+key);if(call.id)indexMap.set('id-'+key,call.id);yield {type:'tool-call-delta',index:indexFor(key),id:call.id || previous || key,...(call.function?.name?{name:call.function.name}:{}),argumentsDelta:call.function?.arguments || ''};}
    }
   }
  }finally{reader.releaseLock();record.elapsedMs=performance.now()-start;this.records.push(record);await this.record?.(record);}
  yield {type:'finish',reason:{kind:finish==='length'?'max-tokens':finish==='tool_calls'?'tool-use':'stop'}};
 }
}
