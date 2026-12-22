---
---

The backend Phala deploy tolerates a slow API start-up: when `phala deploy --wait` stops waiting after 300 s, the deploy polls `/api/server-info` for up to 10 more minutes and continues once it serves the deployed revision and version.
