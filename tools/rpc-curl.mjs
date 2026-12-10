// Curl-backed JSON-RPC transport for ethers v6.
// Node's https stack times out through this VM's egress proxy on
// rpc-test.qday.info while curl succeeds; route every RPC POST
// through a curl subprocess instead.
//
// Retry policy: the proxy fails in two ways. HTTP 0 means curl got
// no response at all (network down); retrying that for an hour only
// burns the alive window, so zero-status retries are capped low and
// every call has an overall deadline. HTTP 5xx/520-524 means the
// edge answered but the origin did not; those get more retries.
import { ethers } from "ethers";
import { execFile } from "node:child_process";

const CALL_DEADLINE_MS = 8 * 60 * 1000;
const RETRYABLE = [0, 500, 502, 503, 504, 520, 521, 522, 523, 524];

export function curlProvider(rpcUrl, chainId) {
  const req = new ethers.FetchRequest(rpcUrl);
  req.getUrlFunc = async (request) => {
    const body = request.body ? Buffer.from(request.body).toString("utf8") : "";
    const start = Date.now();
    let lastErr = null;
    let zeroCount = 0;
    for (let attempt = 1; attempt <= 8; attempt++) {
      try {
        const res = await curlOnce(rpcUrl, request.method ?? "POST", body);
        if (res.statusCode === 200) return res;
        lastErr = new Error(`rpc http ${res.statusCode}`);
        if (!RETRYABLE.includes(res.statusCode)) return res;
        if (res.statusCode === 0 && ++zeroCount >= 3) throw lastErr;
      } catch (e) {
        lastErr = e;
        if (e?.message?.startsWith("rpc http 0") && zeroCount >= 3) throw e;
      }
      if (Date.now() - start > CALL_DEADLINE_MS) throw lastErr ?? new Error("curl transport deadline");
      await new Promise(r => setTimeout(r, Math.min(4000 * attempt, 30000)));
    }
    throw lastErr ?? new Error("curl transport exhausted");
  };
  return new ethers.JsonRpcProvider(req, chainId, {
    staticNetwork: true, batchMaxCount: 1, pollingInterval: 15000,
  });
}

function curlOnce(rpcUrl, method, body) {
  return new Promise((resolve, reject) => {
    const args = ["-s", "--max-time", "120", "-w", "\n%{http_code}", "-X", method,
      "-H", "Content-Type: application/json", "--data-binary", body, rpcUrl];
    execFile("curl", args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return reject(new Error(`curl transport: ${err.message}`));
      const text = stdout.toString();
      const nl = text.lastIndexOf("\n");
      const statusCode = Number(text.slice(nl + 1)) || 0;
      const payload = text.slice(0, nl);
      resolve({
        statusCode,
        statusMessage: statusCode === 200 ? "OK" : "ERR",
        headers: { "content-type": "application/json" },
        body: new TextEncoder().encode(payload),
      });
    });
  });
}
