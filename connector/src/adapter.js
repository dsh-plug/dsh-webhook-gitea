// src/index.ts
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import z from "@deepseek-ai/schemastery";

// src/handler.ts
import { createHmac, timingSafeEqual } from "node:crypto";
import { snapshotJsonValue } from "@deepseek-ai/dsh-util-values";
import { WebhookDeliveryId, WebhookSourceId } from "@deepseek-ai/dsh-webhook";

// src/body.ts
var WebhookHttpError = class extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
  status;
  name = "WebhookHttpError";
};
function contentLength(request) {
  const value = request.headers["content-length"];
  if (value === void 0) return void 0;
  if (!/^(0|[1-9]\d*)$/.test(value)) {
    throw new WebhookHttpError(400, "invalid Content-Length");
  }
  const length = Number(value);
  if (!Number.isSafeInteger(length)) throw new WebhookHttpError(413, "request body is too large");
  return length;
}
async function readBoundedUtf8Body(request, maxBodyBytes) {
  const declared = contentLength(request);
  if (declared !== void 0 && declared > maxBodyBytes) {
    request.resume();
    throw new WebhookHttpError(413, "request body is too large");
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const raw of request) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      size += chunk.byteLength;
      if (size > maxBodyBytes) {
        request.resume();
        throw new WebhookHttpError(413, "request body is too large");
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof WebhookHttpError) throw error;
    throw new WebhookHttpError(400, "request body was aborted");
  }
  if (!request.complete) throw new WebhookHttpError(400, "request body was aborted");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
  } catch {
    throw new WebhookHttpError(400, "request body is not valid UTF-8");
  }
}

// src/handler.ts
var HEX_SHA256 = /^[0-9a-f]{64}$/;
var UNKNOWN_SCOPE = "unknown";
function optionalHeader(request, name2) {
  const values = request.headersDistinct[name2];
  if (values === void 0) return void 0;
  if (values.length !== 1) throw new WebhookHttpError(400, `ambiguous ${name2} header`);
  const value = values[0];
  if (value === void 0 || value.trim() === "") {
    throw new WebhookHttpError(400, `empty ${name2} header`);
  }
  return value;
}
function requiredHeader(request, name2) {
  const value = optionalHeader(request, name2);
  if (value === void 0) throw new WebhookHttpError(400, `missing ${name2} header`);
  return value;
}
function signatureDigest(request) {
  const native = optionalHeader(request, "x-gitea-signature");
  if (native !== void 0) {
    const digest = native.trim().toLowerCase();
    if (!HEX_SHA256.test(digest)) throw new WebhookHttpError(401, "invalid webhook signature");
    return digest;
  }
  const compatible = optionalHeader(request, "x-hub-signature-256");
  if (compatible !== void 0) {
    const value = compatible.trim();
    if (!value.toLowerCase().startsWith("sha256=")) {
      throw new WebhookHttpError(401, "invalid webhook signature");
    }
    const digest = value.slice("sha256=".length).toLowerCase();
    if (!HEX_SHA256.test(digest)) throw new WebhookHttpError(401, "invalid webhook signature");
    return digest;
  }
  throw new WebhookHttpError(400, "missing x-gitea-signature header");
}
function verifySignature(secret, body, candidate) {
  const expected = Buffer.from(createHmac("sha256", secret).update(body, "utf8").digest("hex"), "hex");
  const reported = Buffer.from(candidate, "hex");
  if (expected.length !== reported.length) return false;
  return timingSafeEqual(expected, reported);
}
function isJsonContentType(value) {
  if (value === void 0) return false;
  const parts = value.split(";").map((part) => part.trim());
  const [mediaType, parameter, ...extra] = parts;
  if (mediaType?.toLowerCase() !== "application/json") return false;
  if (parameter === void 0) return true;
  return extra.length === 0 && /^charset=(?:utf-8|"utf-8")$/i.test(parameter);
}
function respond(response, status, message) {
  if (message === void 0) {
    response.writeHead(status);
    response.end();
    return;
  }
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  response.end(message);
}
function parsePayload(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new WebhookHttpError(400, "request body is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WebhookHttpError(400, "Gitea webhook payload must be a JSON object");
  }
  const snapshot = snapshotJsonValue(parsed);
  if (snapshot === void 0) throw new WebhookHttpError(400, "Gitea webhook payload is not lossless JSON");
  return snapshot;
}
function createGiteaWebhookHandler(ctx, config) {
  return async (request, response) => {
    try {
      if (request.method !== "POST") {
        response.setHeader("allow", "POST");
        throw new WebhookHttpError(405, "method not allowed");
      }
      if (!isJsonContentType(request.headers["content-type"])) {
        throw new WebhookHttpError(415, "content type must be application/json");
      }
      const body = await readBoundedUtf8Body(request, config.maxBodyBytes);
      const candidate = signatureDigest(request);
      const deliveryId = requiredHeader(request, "x-gitea-delivery");
      const eventName = requiredHeader(request, "x-gitea-event");
      const eventType = optionalHeader(request, "x-gitea-event-type")?.trim() ?? eventName;
      const scope = optionalHeader(request, "x-gitea-hook-installation-target-type")?.trim() ?? UNKNOWN_SCOPE;
      const credential = await ctx.credentials.resolve(config.secretEnv);
      if (credential === void 0 || credential.value === "") {
        throw new WebhookHttpError(503, "Gitea webhook secret is unavailable");
      }
      if (!verifySignature(credential.value, body, candidate)) {
        throw new WebhookHttpError(401, "invalid webhook signature");
      }
      const payload = parsePayload(body);
      const delivery = {
        kind: "gitea",
        source: WebhookSourceId(config.source),
        deliveryId: WebhookDeliveryId(deliveryId),
        event: { name: eventName, eventType, scope, payload },
        receivedAt: Date.now()
      };
      try {
        ctx.webhookRuntime.dispatch(delivery);
      } catch {
        ctx.logger.warn("webhook-gitea: dispatch unavailable");
        throw new WebhookHttpError(503, "webhook runtime is unavailable");
      }
      respond(response, 202);
    } catch (error) {
      if (error instanceof WebhookHttpError) {
        respond(response, error.status, error.message);
        return;
      }
      ctx.logger.warn("webhook-gitea: request failed");
      respond(response, 503, "webhook ingress is unavailable");
    }
  };
}

// src/index.ts
var name = "webhook-gitea";
var inject = ["webServer", "webhookRuntime", "credentials"];
var Config = z.object({
  source: z.string().required(),
  path: z.string().required(),
  secretEnv: z.string().role("credential-ref").required(),
  maxBodyBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required()
});
function assertConfig(config) {
  if (config.source.trim() !== config.source || config.source === "") {
    throw new Error("webhook-gitea source must be a non-empty trimmed string");
  }
  if (!config.path.startsWith("/") || config.path === "/" || config.path.endsWith("/") || config.path.includes("?") || config.path.includes("#")) {
    throw new Error("webhook-gitea path must be an absolute non-root pathname without a trailing slash, query, or fragment");
  }
}
function apply(ctx, config) {
  assertConfig(config);
  const route = {
    kind: "exact",
    auth: "anonymous",
    path: config.path,
    handler: createGiteaWebhookHandler(ctx, {
      source: config.source,
      secretEnv: credentialRef(config.secretEnv),
      maxBodyBytes: config.maxBodyBytes
    })
  };
  ctx.effect(
    () => ctx.webServer.register(route),
    `webhook-gitea: ${config.path}`
  );
}
export {
  Config,
  apply,
  inject,
  name
};
//# sourceMappingURL=index.js.map
