# TokenArmor

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org/)
[![CI](https://github.com/1nsharma-labs/tokenarmor/actions/workflows/ci.yml/badge.svg)](https://github.com/1nsharma-labs/tokenarmor/actions/workflows/ci.yml)
[![Fund](https://img.shields.io/badge/Sponsor-Polar.sh-7C3AED.svg)](https://polar.sh/1nsharma-labs)

> Zero-dependency AI Gateway & Token FinOps Firewall for **OpenAI**, **Anthropic**, **Gemini**, **Ollama**, and **vLLM** — featuring exact SHA-256 prompt caching, SQLite cost telemetry, Prometheus `/metrics`, and fail-closed budget & PII guardrails.

## Architecture

```mermaid
flowchart LR
    C["Client / OpenAI SDK"] -->|"POST /v1/chat/completions"| S["TokenArmor Gateway (:8090)"]
    S --> P["PII & Secret Scrubber"]
    P --> K{"Prompt Cache Lookup"}
    K -->|"Cache Hit (<5ms, $0)"| R["Cached Response + FinOps Log"]
    K -->|"Cache Miss"| B["Budget Quota Check"]
    B -->|"Within Budget"| U["Protocol Router"]
    U --> O["OpenAI"]
    U --> A["Anthropic"]
    U --> G["Gemini"]
    U --> L["Ollama / vLLM"]
```

## Key Features & Performance

- **Zero External Dependencies:** Pure Node.js 22+ (`node:http`, `node:sqlite`, `node:crypto`, native `fetch`).
- **Sub-5ms Cache Hits:** Deterministic SHA-256 LRU prompt cache serves repeated requests at `$0.00` upstream cost.
- **Universal Protocol Routing:** Call `claude-*`, `gemini-*`, `ollama/*`, `vllm/*`, or `gpt-*` through one OpenAI-compatible `/v1/chat/completions` endpoint.
- **Persistent FinOps & Prometheus:** Real-time SQLite transaction ledger (`/api/stats`, `/api/keys`) and OpenMetrics `/metrics` endpoint.
- **Fail-Closed Upstream Guard:** Rejects missing provider keys (`401`) or unreachable local inference engines (`502`) explicitly instead of returning fake completions.

## 30-Second Quickstart

```bash
git clone https://github.com/1nsharma-labs/tokenarmor.git
cd tokenarmor
npm start
```

Gateway endpoints:
- **Proxy:** `http://localhost:8090/v1/chat/completions`
- **Dashboard UI:** `http://localhost:8090/`
- **Prometheus Metrics:** `http://localhost:8090/metrics`
- **Health Check:** `http://localhost:8090/api/health`

```bash
curl http://localhost:8090/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello TokenArmor"}]}'
```

## Development

```bash
npm run build
npm run lint
npm test
```

## License

[MIT](./LICENSE) © 2026 [1nsharma-labs](https://github.com/1nsharma-labs)
