/**
 * gateway-selftest-test.mjs — the five-capability probe must distinguish a
 * usable gateway from one that can chat but cannot call tools.
 *
 * A fake OpenAI-compatible server covers both shapes without any external
 * model: the whole point of the tool is to answer the question *before* a real
 * model wastes a turn, so the test must not itself need a real model.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { diagnoseGateway, selfTest } from '../tools/gateway-selftest.mjs';

let passed = 0;
async function ok(name, fn) {
  try { await fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (error) { console.error(`  FAIL ${name}: ${error.message}`); throw error; }
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try { await fn(`http://127.0.0.1:${port}/v1`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

/** A gateway that supports all five capabilities. Strict about extra fields:
 *  local OpenAI-compatible servers often 400 on `temperature`/`tool_choice`,
 *  and the probe must not manufacture that failure. */
function fullGateway(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-forensics-model' }] }));
    return;
  }
  readBody(req).then((body) => {
    if ('temperature' in body || 'tool_choice' in body) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'unsupported field for this server' } }));
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"想一下"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"只读"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"挂载"}}]}\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    if (Array.isArray(body.tools) && body.tools.length) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ping_tool', arguments: '{"nonce":"ok"}' } }] } }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '就绪' } }] }));
  });
}

/** Qwen-style gateway: thinking stays off unless enable_thinking is passed. */
function qwenThinkingGateway(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'qwen3-test' }] }));
    return;
  }
  readBody(req).then((body) => {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const thinking = body.chat_template_kwargs?.enable_thinking === true;
      if (thinking) res.write('data: {"choices":[{"delta":{"reasoning_content":"先想清楚"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"只读"}}]}\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '就绪', tool_calls: [{ id: 'c', type: 'function', function: { name: 'ping_tool', arguments: '{}' } }] } }] }));
  });
}

/** A gateway that chats and streams but silently ignores `tools`. */
function noToolGateway(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'chat-only-model' }] }));
    return;
  }
  readBody(req).then((body) => {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"好的"}}]}\n\ndata: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '我不会调用工具，但我会聊天。' } }] }));
  });
}

await ok('helper self-test passes', () => { assert.ok(selfTest()); });

await ok('a full gateway passes all five checks', async () => {
  await withServer(fullGateway, async (baseURL) => {
    const result = await diagnoseGateway({ baseURL, timeoutMs: 5000 });
    const byId = Object.fromEntries(result.items.map((item) => [item.id, item]));
    assert.equal(result.reachable, true);
    assert.equal(result.model, 'fake-forensics-model');
    assert.equal(byId.models.ok, true);
    assert.equal(byId.chat.ok, true);
    assert.equal(byId.stream.ok, true);
    assert.equal(byId.reasoning.ok, true);
    assert.equal(byId.reasoning.optional, true, 'reasoning is informational');
    assert.equal(byId.tool.ok, true);
    assert.equal(result.ok, true);
  });
});

await ok('a chat-only gateway fails the tool check (the reason this tool exists)', async () => {
  await withServer(noToolGateway, async (baseURL) => {
    const result = await diagnoseGateway({ baseURL, timeoutMs: 5000 });
    const tool = result.items.find((item) => item.id === 'tool');
    assert.equal(result.reachable, true);
    assert.equal(tool.ok, false);
    assert.match(tool.detail, /tool_calls/);
    assert.equal(result.ok, false);
  });
});

await ok('a Qwen gateway only exposes reasoning after enable_thinking is requested', async () => {
  await withServer(qwenThinkingGateway, async (baseURL) => {
    const result = await diagnoseGateway({ baseURL, model: 'qwen3-test', timeoutMs: 5000 });
    const reasoning = result.items.find((item) => item.id === 'reasoning');
    assert.equal(reasoning.optional, true, 'the retry should surface reasoning');
    assert.match(reasoning.detail, /reasoning/);
    assert.equal(result.ok, true);
  });
});

await ok('an unreachable gateway reports reachable:false instead of pretending', async () => {
  // Port 1 is not listening; the probe must classify it as "nothing verified".
  const result = await diagnoseGateway({ baseURL: 'http://127.0.0.1:1/v1', timeoutMs: 1500 });
  assert.equal(result.reachable, false);
  assert.equal(result.ok, false);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].id, 'models');
});

console.log(`\ngateway-selftest: ${passed} checks OK`);
