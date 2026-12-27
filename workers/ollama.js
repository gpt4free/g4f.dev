/**
 * Cloudflare Worker for Ollama - OpenAI Compatible API
 * 
 * This worker provides an OpenAI-compatible API endpoint that proxies
 * requests to ollama.com.
 * 
 * Environment Variables:
 * - OLLAMA_API_KEY: API key for ollama.com (required)
 */

const OLLAMA_COM_API = "https://ollama.com/api/chat";
const OLLAMA_COM_TAGS = "https://ollama.com/api/tags";

const MODEL_ALIASES = {
  "gpt-oss-120b": "gpt-oss:120b",
  "gpt-oss-20b": "gpt-oss:20b"
};

/**
 * Resolve model aliases
 */
function resolveModel(model) {
  return MODEL_ALIASES[model] || model;
}

async function getError(response) {
  try {
    const data = await response.clone().json();
    if (data.error) {
      let errorMessage = data.error.message || data.error;
      errorMessage = errorMessage.replace(/\s*\([^)]+\)\s*/g, ' ').trim();
      data.error = {};
      data.error.message = errorMessage;
    }
    return data;
  } catch (e) {
    return {error: {message: await response.clone().text()}};
  }
}

/**
 * Convert OpenAI messages format to Ollama format
 */
function convertMessages(messages) {
  const toolNames = {};
  // A message with tool calls has no content. Without it the results that
  // follow have no question.
  return messages.filter(msg => msg.content || msg.tool_calls?.length || msg.role === "tool").map(msg => {
    const converted = {...msg, content: msg.content ?? ""};
    if (Array.isArray(msg.content)) {
      converted.content = msg.content.map(part => part?.text || "").filter(Boolean).join("\n");
      const images = msg.content.filter(part => part?.type === "image_url")
        .map(part => String(part.image_url?.url ?? part.image_url ?? ""));
      if (images.some(url => !/^data:[^,]*;base64,/.test(url))) {
        throw Object.assign(new Error("Images must be sent as base64 data URLs"), { status: 400 });
      }
      if (images.length) converted.images = images.map(url => url.slice(url.indexOf(",") + 1));
    }
    if (Array.isArray(msg.tool_calls)) {
      converted.tool_calls = msg.tool_calls.map(call => {
        let args = call.function?.arguments;
        if (typeof args === "string") {
          try { args = JSON.parse(args || "{}"); } catch { args = {}; }
        }
        toolNames[call.id] = call.function?.name;
        return {...call, function: {...call.function, arguments: args ?? {}}};
      });
    }
    if (msg.role === "tool") {
      converted.tool_name = msg.name || toolNames[msg.tool_call_id];
    }
    return converted;
  });
}

/**
 * The key of the caller. "g4f_" and "gfs_" keys are for this site.
 */
function getProviderKey(request) {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  return authHeader.substring(7).split(/\s+/)
    .find(t => t && !t.startsWith("g4f_") && !t.startsWith("gfs_")) || null;
}

/**
 * OpenAI parameters that have another name in Ollama
 */
function convertOptions({ max_tokens, max_completion_tokens, ...options }) {
  const limit = max_completion_tokens ?? max_tokens;
  if (limit != null) options.num_predict = limit;
  return options;
}

/**
 * Convert OpenAI tools format to Ollama format
 */
function convertTools(tools) {
  if (!tools || !Array.isArray(tools)) return undefined;
  return tools.map(tool => {
    if (tool.type === "function") {
      return {
        type: "function",
        function: {
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters
        }
      };
    }
    return tool;
  });
}

/**
 * Handle GET /v1/models - List available models
 */
async function handleListModels(request, env) {
  const models = [];

  // Extract API key from Authorization header or env
  const apiKey = getProviderKey(request) || env.OLLAMA_API_KEY;

  try {
    const response = await fetch(OLLAMA_COM_TAGS, {
      headers: apiKey ? { "Authorization": `Bearer ${apiKey}` } : {}
    });
    if (response.ok) {
      const data = await response.json();
      if (data.models) {
        for (const model of data.models) {
          models.push({
            id: model.name,
            object: "model",
            created: Math.floor(Date.now() / 1000),
            owned_by: "ollama",
            ...model
          });
        }
      }
    }
  } catch (e) {
    console.log("Ollama.com not available:", e.message);
  }

  return new Response(JSON.stringify({
    object: "list",
    data: models
  }), {
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Handle POST /v1/chat/completions - Chat completion
 */
async function handleChatCompletion(request, env, ctx) {
  const body = await request.json();
  let {model, messages, tools, stream, response_format, reasoning_effort, ...options} = body;
  model = resolveModel(model);
  messages = convertMessages(messages || []);
  stream = stream || false;

  // Extract API key from Authorization header or env
  const apiKey = getProviderKey(request) || env.OLLAMA_API_KEY;

  if (!apiKey) {
    return new Response(JSON.stringify({
      error: {
        message: "API key is required",
        type: "auth_error",
        code: 401
      }
    }), {
      status: 401,
      headers: { "Content-Type": "application/json" }
    });
  }

  return await handleOllamaComRequest(env, ctx, null, model, messages, stream, apiKey, body, tools, options);
}

/**
 * Handle request to ollama.com
 */
async function handleOllamaComRequest(env, ctx, clientIP, model, messages, stream, apiKey, body, tools = null, options = null) {
  // Build request body
  const requestBody = {
    model,
    messages,
    stream
  };

  if (tools) {
    requestBody.tools = tools;
  }

  if (options) {
    requestBody.options = convertOptions(options);
  }

  // Convert OpenAI response_format to Ollama format
  if (body.response_format?.type === "json_object") {
    requestBody.format = "json";
  } else if (body.response_format?.json_schema?.schema) {
    requestBody.format = body.response_format.json_schema.schema;
  }

  if (body.reasoning_effort) {
    // Ollama knows "low", "medium" and "high", or no thinking.
    requestBody.think = { none: false, minimal: "low" }[body.reasoning_effort] ?? body.reasoning_effort;
  }

  // Add tools if provided
  if (body.tools) {
    requestBody.tools = convertTools(body.tools);
  }

  // Add tool_choice if provided
  if (body.tool_choice) {
    requestBody.tool_choice = body.tool_choice;
  }

  const response = await fetch(OLLAMA_COM_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(requestBody)
  });

  if (!response.ok) {
    return new Response(JSON.stringify(await getError(response)), {
      status: response.status,
      headers: { "Content-Type": "application/json" }
    });
  }

  if (stream) {
    return handleOllamaComStream(env, ctx, clientIP, response, model);
  } else {
    return handleOllamaComNonStream(env, ctx, clientIP, response, model);
  }
}

/**
 * Handle streaming response from ollama.com
 */
function handleOllamaComStream(env, ctx, clientIP, response, model) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  (async () => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let lastData = {};
    let toolCallCount = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.trim()) continue;
          
          try {
            const data = JSON.parse(line);
            lastData = data;
            const chunk = createStreamChunk(data, model, toolCallCount);
            toolCallCount += data.message?.tool_calls?.length || 0;
            await writer.write(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          } catch (e) {
            await writer.write(encoder.encode(`data: ${JSON.stringify({error: {message: e.message}})}\n\n`));
            console.error("Parse error:", e);
          }
        }
      }

      // Send usage chunk before [DONE] if we have usage data
      if (lastData.prompt_eval_count || lastData.eval_count) {
        const usageChunk = {
          id: `chatcmpl-${Date.now()}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: model,
          choices: [],
          usage: {
            prompt_tokens: lastData.prompt_eval_count || 0,
            completion_tokens: lastData.eval_count || 0,
            total_tokens: (lastData.prompt_eval_count || 0) + (lastData.eval_count || 0)
          }
        };
        await writer.write(encoder.encode(`data: ${JSON.stringify(usageChunk)}\n\n`));
      }

      // Send final chunk
      await writer.write(encoder.encode("data: [DONE]\n\n"));
    } catch (e) {
      console.error("Stream error:", e);
    } finally {
      await writer.close();
    }
  })();

  return new Response(readable, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "Connection": "keep-alive"
    }
  });
}

/**
 * Handle non-streaming response from ollama.com
 */
async function handleOllamaComNonStream(env, ctx, clientIP, response, model) {
  let fullContent = "";
  let thinkingContent = "";
  let toolCalls = null;
  let lastData = {};

  // Read all of it first: a long answer comes in several pieces, and none of
  // them is JSON on its own.
  for (const line of (await response.text()).split("\n")) {
    if (!line.trim()) continue;
    try {
      const data = JSON.parse(line);
      lastData = data;
      if (data.message?.thinking) {
        thinkingContent += data.message.thinking;
      }
      if (data.message?.content) {
        fullContent += data.message.content;
      }
      if (data.message?.tool_calls) {
        toolCalls = [...(toolCalls || []), ...data.message.tool_calls];
      }
    } catch (e) {}
  }

  return new Response(JSON.stringify(createCompletionResponse(
    env, ctx, clientIP, model, fullContent, thinkingContent, toolCalls, lastData
  )), {
    headers: { "Content-Type": "application/json" }
  });
}

/**
 * Create a streaming chunk in OpenAI format
 */
function createStreamChunk(data, model, toolCallCount = 0) {
  const delta = {};
  
  if (data.message?.thinking) {
    // Include reasoning/thinking in the response
    delta.reasoning_content = data.message.thinking;
  }
  if (data.message?.content) {
    delta.content = data.message.content;
  }
  if (data.message?.role) {
    delta.role = data.message.role;
  }
  if (data.message?.tool_calls) {
    delta.tool_calls = data.message.tool_calls.map((tc, index) => ({
      // Counted over all chunks: calls with the same index are one call.
      index: toolCallCount + index,
      id: tc.id || `call_${Date.now()}_${Math.random().toString(36).substr(2, 9)}_${index}`,
      type: "function",
      function: {
        name: tc.function?.name || tc.name,
        arguments: typeof tc.function?.arguments === "string"
          ? tc.function.arguments
          : JSON.stringify(tc.function?.arguments || tc.arguments || {})
      }
    }));
  }

  // Determine finish_reason
  let finishReason = null;
  if (data.done) {
    // The calls come before the last chunk.
    finishReason = data.message?.tool_calls || toolCallCount ? "tool_calls"
      : data.done_reason === "length" ? "length" : "stop";
  }

  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [{
      index: 0,
      delta: delta,
      finish_reason: finishReason
    }]
  };
}

/**
 * Create a completion response in OpenAI format
 */
function createCompletionResponse(env, ctx, clientIP, model, content, thinkingContent, toolCalls, lastData) {
  const message = {
    role: "assistant",
    content: content
  };

  // Include reasoning if present
  if (thinkingContent) {
    message.reasoning_content = thinkingContent;
  }

  // Include tool_calls if present
  if (toolCalls && toolCalls.length > 0) {
    message.tool_calls = toolCalls.map((tc, index) => ({
      index: tc.function?.index || index,
      id: tc.id || `call_${Date.now()}_${Math.random().toString(36).substr(2, 9)}_${index}`,
      type: "function",
      function: {
        name: tc.function?.name || tc.name,
        arguments: typeof tc.function?.arguments === "string" 
          ? tc.function.arguments 
          : JSON.stringify(tc.function?.arguments || tc.arguments || {})
      }
    }));
  }

  // Determine finish_reason
  const finishReason = (toolCalls && toolCalls.length > 0) ? "tool_calls"
    : lastData.done_reason === "length" ? "length" : "stop";

  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model,
    choices: [{
      index: 0,
      message: message,
      finish_reason: finishReason
    }],
    usage: {
      prompt_tokens: lastData.prompt_eval_count || 0,
      completion_tokens: lastData.eval_count || 0,
      total_tokens: (lastData.prompt_eval_count || 0) + (lastData.eval_count || 0)
    }
  };
}

/**
 * Handle CORS preflight requests
 */
function handleOptions() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }
  });
}

/**
 * Add CORS headers to response
 */
function addCorsHeaders(response) {
  const newHeaders = new Headers(response.headers);
  newHeaders.set("Access-Control-Allow-Origin", "*");
  newHeaders.delete("Access-Control-Allow-Credentials");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders
  });
}

/**
 * Strip the /api/ollama mount prefix used when this worker is served from
 * g4f.space instead of its dedicated ollama.g4f.space subdomain.
 */
function stripMountPrefix(pathname) {
  const prefix = "/api/ollama";
  if (pathname === prefix) return "/";
  if (pathname.startsWith(prefix + "/")) return pathname.slice(prefix.length);
  return pathname;
}

import { createSharedKeyRateLimiter, hasServerKeyMarker, rateLimitExceededResponse } from "./request-guards.js";

// Shared env key: cap spend per IP (own-key requests are not counted).
const sharedKeyRateLimiter = createSharedKeyRateLimiter();

/**
 * Main request handler
 */
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = stripMountPrefix(url.pathname);

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return handleOptions();
    }

    let response;

    try {
      // Route requests
      if (path.endsWith("/models") && request.method === "GET") {
        response = await handleListModels(request, env);
      } else if (path.endsWith("/chat/completions") && request.method === "POST") {
        const authHeader = request.headers.get("Authorization") || "";
        const hasUserKey = authHeader.startsWith("Bearer ") &&
          authHeader.substring(7).split(/\s+/).some((t) => t && !t.startsWith("g4f_") && !t.startsWith("gfs_"));
        const usesSharedKey = hasServerKeyMarker(request) ||
          (!hasUserKey && Boolean(env.OLLAMA_API_KEY));
        const rate = sharedKeyRateLimiter.check(request, env, usesSharedKey);
        response = rate && !rate.allowed
          ? rateLimitExceededResponse(rate)
          : await handleChatCompletion(request, env, ctx);
      } else if (path === "/" || path === "/health") {
        response = new Response(JSON.stringify({
          status: "ok",
          service: "Ollama OpenAI-Compatible API",
          endpoints: ["/models", "/chat/completions"]
        }), {
          headers: { "Content-Type": "application/json" }
        });
      } else {
        response = new Response(JSON.stringify({
          error: {
            message: "Not found",
            type: "invalid_request_error",
            code: 404
          }
        }), {
          status: 404,
          headers: { "Content-Type": "application/json" }
        });
      }
    } catch (error) {
      response = new Response(JSON.stringify({
        error: {
          message: error.message,
          type: error.status ? "invalid_request_error" : "internal_error",
          code: error.status || 500
        }
      }), {
        status: error.status || 500,
        headers: { "Content-Type": "application/json" }
      });
    }

    return addCorsHeaders(response);
  }
};