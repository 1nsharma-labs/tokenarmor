import assert from 'node:assert';
import http from 'node:http';

import { calculateCost, detectProvider } from '../core/src/models/catalog.js';
import { PromptCache } from '../core/src/cache/cache.js';
import { FinOpsTracker } from '../core/src/finops/tracker.js';
import { LicenseVerifier } from '../ee/license/verifier.js';
import { scrubText } from '../ee/security/piiScrubber.js';
import { server, startServer } from '../core/src/server.js';

function createUpstreamTestServer() {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');

    if (req.url === '/v1/chat/completions' || req.url === '/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-upstream-test',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'gpt-4o-mini',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `Echo from upstream: ${body.messages?.[0]?.content || ''}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, port: addr.port });
    });
  });
}

function makeRequest(port, path, method = 'GET', data = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(body) });
          } catch {
            resolve({ status: res.statusCode, headers: res.headers, data: body });
          }
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(JSON.stringify(data));
    req.end();
  });
}

async function runTests() {
  console.log('Starting TokenArmor test suite...\n');

  // 1. Model catalog & pricing
  const costGPT4o = calculateCost('gpt-4o', 1000, 2000);
  assert.strictEqual(costGPT4o.provider, 'openai');
  assert.strictEqual(costGPT4o.totalCost, 0.0225);
  assert.strictEqual(detectProvider('claude-3-5-sonnet'), 'anthropic');
  assert.strictEqual(detectProvider('ollama/llama3.2'), 'ollama');

  // 2. Exact SHA-256 prompt cache
  const cache = new PromptCache();
  const messages = [{ role: 'user', content: 'What is FinOps?' }];
  const key1 = cache.generateKey('gpt-4o-mini', messages, 0.7);
  const key2 = cache.generateKey('gpt-4o-mini', messages, 0.7);
  assert.strictEqual(key1, key2);
  cache.set(key1, { reply: 'FinOps is cloud cost management' }, { total_tokens: 50 }, 0.0001);
  assert.strictEqual(cache.get(key1)?.reply, 'FinOps is cloud cost management');
  assert.strictEqual(cache.getStats().hits, 1);

  // 3. FinOps tracker
  const tracker = new FinOpsTracker();
  tracker.record({ model: 'gpt-4o-mini', inputTokens: 500, outputTokens: 200, latencyMs: 120, isCacheHit: false });
  tracker.record({ model: 'gpt-4o-mini', inputTokens: 500, outputTokens: 200, latencyMs: 3, isCacheHit: true });
  const overview = tracker.getOverview();
  assert.ok(overview.totalRequests >= 2);
  assert.ok(overview.cacheHits >= 1);

  // 4. Offline cryptographic license verifier
  const verifier = new LicenseVerifier('test-secret-key-123');
  const generatedKey = verifier.generateKey('AcmeCorp', 30, 'ENT');
  const verifyResult = verifier.verifyKey(generatedKey);
  assert.strictEqual(verifyResult.valid, true);
  assert.strictEqual(verifyResult.tier, 'ENTERPRISE');

  // 5. PII & secret scrubber
  const { scrubbed, redactedCount } = scrubText(
    'Contact john.doe@example.com or +1-555-123-4567. Key: sk-1234567890abcdef1234567890',
  );
  assert.strictEqual(redactedCount, 3);
  assert.ok(scrubbed.includes('[REDACTED_EMAIL]'));
  assert.ok(scrubbed.includes('[REDACTED_PHONE]'));
  assert.ok(scrubbed.includes('[REDACTED_SECRET_KEY]'));

  // 6. Live gateway + local upstream integration
  const upstream = await createUpstreamTestServer();
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${upstream.port}/v1`;
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${upstream.port}`;

  const gatewayPort = 18099;
  await startServer(gatewayPort, '127.0.0.1');

  try {
    const health = await makeRequest(gatewayPort, '/api/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.data.status, 'healthy');

    const models = await makeRequest(gatewayPort, '/v1/models');
    assert.strictEqual(models.status, 200);
    assert.ok(models.data.data.length > 5);

    // Fail-closed 401 when no API key is configured
    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const unauth = await makeRequest(gatewayPort, '/v1/chat/completions', 'POST', {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Unauthorized check' }],
    });
    assert.strictEqual(unauth.status, 401);
    if (prevKey) process.env.OPENAI_API_KEY = prevKey;

    const payload = {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'What is TokenArmor?' }],
      temperature: 0.7,
    };

    const firstCall = await makeRequest(gatewayPort, '/v1/chat/completions', 'POST', payload, {
      Authorization: 'Bearer test-upstream-token',
    });
    assert.strictEqual(firstCall.status, 200);
    assert.strictEqual(firstCall.headers['x-tokenarmor-cache'], 'MISS');

    const secondCall = await makeRequest(gatewayPort, '/v1/chat/completions', 'POST', payload, {
      Authorization: 'Bearer test-upstream-token',
    });
    assert.strictEqual(secondCall.status, 200);
    assert.strictEqual(secondCall.headers['x-tokenarmor-cache'], 'HIT');

    const ollamaCall = await makeRequest(gatewayPort, '/v1/chat/completions', 'POST', {
      model: 'ollama/llama3.2',
      messages: [{ role: 'user', content: 'Run local query' }],
    });
    assert.strictEqual(ollamaCall.status, 200);
    assert.strictEqual(ollamaCall.headers['x-tokenarmor-cost-usd'], '0');

    const metrics = await makeRequest(gatewayPort, '/metrics');
    assert.strictEqual(metrics.status, 200);
    assert.ok(metrics.data.includes('tokenarmor_requests_total'));
    assert.ok(metrics.data.includes('tokenarmor_cache_hits_total'));

    const newKeyReq = await makeRequest(gatewayPort, '/api/keys', 'POST', {
      name: 'Growth Engineering',
      monthlyBudgetUSD: 250.0,
    });
    assert.strictEqual(newKeyReq.status, 201);
    assert.ok(newKeyReq.data.key.key.startsWith('tarm_live_'));

    console.log('ALL TOKENARMOR TESTS PASSED!');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.server.close(resolve));
  }
}

runTests().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
