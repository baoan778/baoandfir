/** Shared precondition gates for the tests that need the real host model. */
import {existsSync} from 'node:fs';

/**
 * The strata tests drive a REAL local model endpoint. When nothing listens on
 * that port every call dies with "LlmError: fetch failed", which looks like a
 * plugin defect and masks the tests that do have signal. Probe first and let
 * the caller skip with an explicit reason instead of failing.
 */
export async function strataEndpoint(baseURL='http://127.0.0.1:47831/v1',timeoutMs=2500){
  try{
    const res=await fetch(baseURL+'/models',{signal:AbortSignal.timeout(timeoutMs)});
    return {available:true,baseURL,status:res.status};
  }catch(error){
    return {available:false,baseURL,reason:String(error?.cause?.code || error?.name || error.message)};
  }
}

/**
 * Bench runs additionally need a prepared bench home with a fixture describing
 * the frozen inputs. Without it the run cannot start, and "failed" would be a
 * misleading verdict.
 */
export function benchFixture(home,fixturePath){
  const file=fixturePath || (home ? home+'/bench-fixture.json' : null);
  if(!file)return {available:false,reason:'DFIR_BENCH_FIXTURE / DFIR_BENCH_HOME 未设置'};
  if(!existsSync(file))return {available:false,file,reason:'fixture 不存在'};
  return {available:true,file};
}

/** Print one grep-able SKIP line and exit 0 so the runner counts it separately. */
export function skip(reason){
  console.log('SKIP '+reason);
  process.exit(0);
}
