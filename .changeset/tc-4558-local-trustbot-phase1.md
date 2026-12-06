---
"@tinychat/frontend": minor
---

TrustBot's chat header and panel now name where its model runs: on this device, on TinyCloud's confidential model, or with your own AI provider account. Adds the foundation for choosing a model in TrustBot settings (`Model & runtime`): TinyCloud (Confidential) stays the default, with a local model or your own API key as opt-in options behind a connection test. The bots gateway can now route to Anthropic, OpenAI, Google Gemini, OpenRouter, or a local Ollama or OpenAI-compatible server on this machine (loopback only); TinyCloud's hosted model remains the default. Details: TC-4558.
