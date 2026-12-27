/**
 * MCP (Model Context Protocol) Client
 * Handles communication with MCP servers to fetch and use tools
 */

const MCP_TOOL_CACHE_KEY = 'mcp_tools_cache';
const MCP_REQUEST_TIMEOUT_MS = 20000;
// A tool may search the web, run a command or draw an image.
const MCP_TOOL_TIMEOUT_MS = 120000;
// OAuth access token per server URL (written by provider-oauth.js, which
// also refreshes it before it expires).
const MCP_AUTH_PREFIX = 'mcp_auth_token:';
const MCP_PROTOCOL_VERSION = '2025-06-18';

/** Parse `Bearer resource_metadata="…", scope="…"` from WWW-Authenticate. */
function parseWwwAuthenticate(header) {
    const out = {};
    if (!header) return out;
    const re = /([a-zA-Z_]+)="([^"]*)"/g;
    let m;
    while ((m = re.exec(header))) out[m[1]] = m[2];
    return { resourceMetadata: out.resource_metadata || null, scope: out.scope || null, error: out.error || null };
}

class MCPClient {
    constructor(options = {}) {
        this.servers = this.loadServers();
        this.tools = this.loadToolCache(); // server -> tools mapping
        this.selectedTools = this.loadSelectedTools();
        this.requestTimeoutMs = options.requestTimeoutMs || MCP_REQUEST_TIMEOUT_MS;
        this.toolTimeoutMs = options.toolTimeoutMs || options.requestTimeoutMs || MCP_TOOL_TIMEOUT_MS;
        this._fetchToolsPromises = new Map();
        this._fetchAllPromise = null;
        this._sessions = new Map();      // server URL -> { id, version } (id null: no session)
        this._sessionPromises = new Map();
        this._wsConnections = new Map(); // server URL -> open WebSocket transport
        this._wsConnecting = new Map();  // server URL -> pending WebSocket connection
        this.authRequired = new Map();   // server URL -> { resourceMetadata, scope }
        this._watchOAuthCallback();
    }

    _isWebSocketUrl(serverUrl) {
        return /^wss?:\/\//i.test(serverUrl || '');
    }

    /** Use the backend WebSocket fetch when the page provides it. */
    _transportFetch(url, init) {
        const fw = typeof window !== 'undefined' ? window.framework : null;
        if (fw && typeof fw.backendFetch === 'function') {
            return fw.backendFetch(url, init, fetch);
        }
        return fetch(url, init);
    }

    _wsConnect(serverUrl) {
        const existing = this._wsConnections.get(serverUrl);
        if (existing && existing.ws.readyState === 1) {
            return Promise.resolve(existing);
        }
        const connecting = this._wsConnecting.get(serverUrl);
        if (connecting) return connecting;
        const WS = typeof WebSocket !== 'undefined'
            ? WebSocket
            : (typeof window !== 'undefined' ? window.WebSocket : null);
        if (!WS) return Promise.reject(new Error('WebSocket is not available'));
        const timeoutMs = this.requestTimeoutMs;
        const promise = new Promise((resolve, reject) => {
            let ws;
            try {
                ws = new WS(serverUrl);
            } catch (error) {
                reject(error);
                return;
            }
            const conn = { ws, pending: new Map(), opened: false };
            const failPending = (error) => {
                for (const entry of conn.pending.values()) {
                    clearTimeout(entry.timer);
                    entry.reject(error);
                }
                conn.pending.clear();
            };
            const timer = setTimeout(() => {
                if (!conn.opened) {
                    try { ws.close(); } catch (e) { /* ignore */ }
                    reject(new Error(`Request timed out after ${timeoutMs}ms`));
                }
            }, timeoutMs);
            ws.onopen = () => {
                conn.opened = true;
                clearTimeout(timer);
                this._wsConnections.set(serverUrl, conn);
                resolve(conn);
            };
            ws.onmessage = (event) => {
                let message;
                try {
                    message = JSON.parse(event.data);
                } catch (e) {
                    return;
                }
                if (!message || typeof message !== 'object') return;
                if (message.id === undefined || message.id === null) return;
                const key = String(message.id);
                const entry = conn.pending.get(key);
                if (!entry) return;
                conn.pending.delete(key);
                clearTimeout(entry.timer);
                entry.resolve(message);
            };
            ws.onerror = () => {
                if (!conn.opened) {
                    clearTimeout(timer);
                    reject(new Error(`WebSocket connection failed: ${serverUrl}`));
                }
            };
            ws.onclose = () => {
                clearTimeout(timer);
                if (this._wsConnections.get(serverUrl) === conn) {
                    this._wsConnections.delete(serverUrl);
                }
                const error = new Error('WebSocket connection closed');
                if (!conn.opened) reject(error);
                failPending(error);
            };
        }).finally(() => {
            this._wsConnecting.delete(serverUrl);
        });
        this._wsConnecting.set(serverUrl, promise);
        return promise;
    }

    async _wsRequest(serverUrl, method, params) {
        const conn = await this._wsConnect(serverUrl);
        const id = this._nextRequestId();
        const timeoutMs = method === 'tools/call' ? this.toolTimeoutMs : this.requestTimeoutMs;
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                conn.pending.delete(String(id));
                reject(new Error(`Request timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            conn.pending.set(String(id), { resolve, reject, timer });
            try {
                conn.ws.send(JSON.stringify({
                    jsonrpc: '2.0',
                    id,
                    method,
                    params: params || {}
                }));
            } catch (error) {
                clearTimeout(timer);
                conn.pending.delete(String(id));
                reject(error);
            }
        });
    }

    _wsNotify(serverUrl, payload) {
        this._wsConnect(serverUrl).then((conn) => {
            if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(payload));
        }).catch(() => {});
    }

    // ---------------------------------------------------------------- auth

    getAuthToken(serverUrl) {
        try { return localStorage.getItem(MCP_AUTH_PREFIX + serverUrl) || null; } catch (e) { return null; }
    }

    /** 'required' (sign-in needed), 'signed-in', or null (no auth in use). */
    getAuthState(serverUrl) {
        if (this.authRequired.has(serverUrl)) return 'required';
        return this.getAuthToken(serverUrl) ? 'signed-in' : null;
    }

    /** Start the OAuth flow for a server (navigates away). */
    async signIn(serverUrl) {
        const PO = typeof window !== 'undefined' ? window.G4FProviderOAuth : null;
        if (!PO || !PO.discoverMcp) throw new Error('OAuth support not loaded');
        const info = await PO.discoverMcp(serverUrl, this.authRequired.get(serverUrl) || {});
        if (!info) throw new Error('This MCP server publishes no OAuth metadata');
        if (!PO.canSignIn(info)) throw new Error('This MCP server offers no client registration for this page');
        await PO.signIn(info, { storageKey: MCP_AUTH_PREFIX + serverUrl, mcpServerUrl: serverUrl });
    }

    signOut(serverUrl) {
        try {
            localStorage.removeItem(MCP_AUTH_PREFIX + serverUrl);
            localStorage.removeItem('g4f.provider_oauth:' + MCP_AUTH_PREFIX + serverUrl);
        } catch (e) { /* ignore */ }
        this._sessions.delete(serverUrl);
        const wsConn = this._wsConnections.get(serverUrl);
        if (wsConn) {
            try { wsConn.ws.close(); } catch (e) { /* ignore */ }
            this._wsConnections.delete(serverUrl);
        }
        this.tools.delete(serverUrl);
        this.saveToolCache();
    }

    /** After a sign-in redirect for one of our servers: reconnect it. */
    _watchOAuthCallback() {
        const PO = typeof window !== 'undefined' ? window.G4FProviderOAuth : null;
        if (!PO || !PO.callback) return;
        PO.callback.then((result) => {
            const url = result && result.context && result.context.mcpServerUrl;
            if (!url) return;
            this.authRequired.delete(url);
            this._sessions.delete(url);
            this.fetchTools(url).catch(() => {}).finally(() => {
                window.dispatchEvent(new CustomEvent('mcp-auth-changed', { detail: { serverUrl: url, state: this.getAuthState(url) } }));
            });
        }, () => {});
    }

    _markAuthRequired(serverUrl, response) {
        const info = parseWwwAuthenticate(response.headers.get('www-authenticate'));
        // The token was rejected (expired/revoked): drop it.
        if (this.getAuthToken(serverUrl)) this.signOut(serverUrl);
        this.authRequired.set(serverUrl, { resourceMetadata: info.resourceMetadata, scope: info.scope });
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mcp-auth-changed', { detail: { serverUrl, state: 'required' } }));
        }
        const error = new Error(`Sign-in required for ${serverUrl}`);
        error.authRequired = true;
        return error;
    }

    // ------------------------------------------------------------ sessions

    _headers(serverUrl, acceptHeader, withSession) {
        const headers = {
            'Content-Type': 'application/json',
            'Accept': acceptHeader || this._getDefaultAcceptHeader()
        };
        const token = this.getAuthToken(serverUrl);
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const session = withSession ? this._sessions.get(serverUrl) : null;
        if (session && session.id) headers['Mcp-Session-Id'] = session.id;
        if (session && session.version) headers['MCP-Protocol-Version'] = session.version;
        return headers;
    }

    /**
     * MCP lifecycle: initialize once per server and keep the session id the
     * server assigns (Streamable HTTP). Servers without sessions (like the
     * built-in g4f server) simply return none. Only 401 is fatal here.
     */
    async _ensureSession(serverUrl) {
        if (this._sessions.has(serverUrl)) return;
        if (this._sessionPromises.has(serverUrl)) return this._sessionPromises.get(serverUrl);
        const promise = (async () => {
            const id = this._nextRequestId();
            const initialize = {
                jsonrpc: '2.0', id, method: 'initialize',
                params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'g4f-chat', version: '1.0.0' } }
            };
            if (this._isWebSocketUrl(serverUrl)) {
                let payload = null;
                try {
                    payload = await this._wsRequest(serverUrl, initialize.method, initialize.params);
                } catch (error) {
                    return; // network error: let the real request report it
                }
                const version = payload && payload.result && payload.result.protocolVersion || null;
                this._sessions.set(serverUrl, { id: null, version });
                this._wsNotify(serverUrl, { jsonrpc: '2.0', method: 'notifications/initialized' });
                return;
            }
            let response;
            try {
                response = await this._fetchWithTimeout(serverUrl, {
                    method: 'POST',
                    headers: this._headers(serverUrl, null, false),
                    body: JSON.stringify(initialize)
                });
            } catch (error) {
                return; // network error: let the real request report it
            }
            if (response.status === 401) throw this._markAuthRequired(serverUrl, response);
            if (!response.ok) {
                this._sessions.set(serverUrl, { id: null, version: null });
                return;
            }
            let version = null;
            try {
                const payload = await this._readJsonRpcResponse(response, id);
                version = payload && payload.result && payload.result.protocolVersion || null;
            } catch (e) { /* tolerate odd initialize replies */ }
            const sessionId = response.headers.get('mcp-session-id');
            this._sessions.set(serverUrl, { id: sessionId || null, version });
            if (sessionId) {
                this._fetchWithTimeout(serverUrl, {
                    method: 'POST',
                    headers: this._headers(serverUrl, null, true),
                    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
                }).catch(() => {});
            }
        })().finally(() => this._sessionPromises.delete(serverUrl));
        this._sessionPromises.set(serverUrl, promise);
        return promise;
    }

    async _fetchWithTimeout(url, init) {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), this.requestTimeoutMs) : null;
        try {
            return await this._transportFetch(url, Object.assign({}, init, { signal: controller ? controller.signal : undefined }));
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * Default headers for tool execution
     */
    _getDefaultAcceptHeader() {
        return 'application/json, text/event-stream';
    }

    /**
     * Load cached tool lists so the UI can render immediately on startup.
     * The cache is refreshed from the server in the background.
     */
    loadToolCache() {
        try {
            const stored = localStorage.getItem(MCP_TOOL_CACHE_KEY);
            const entries = stored ? JSON.parse(stored) : [];
            return new Map(Array.isArray(entries) ? entries : []);
        } catch {
            return new Map();
        }
    }

    /**
     * Persist the tool lists so subsequent loads do not have to wait on the
     * network before showing anything.
     */
    saveToolCache() {
        try {
            const entries = [...this.tools].filter(([url]) => !url.startsWith('webmcp://'));
            localStorage.setItem(MCP_TOOL_CACHE_KEY, JSON.stringify(entries));
        } catch {
            // Cache persistence is best-effort (quota/private mode).
        }
    }

    _nextRequestId() {
        return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }

    /**
     * Parse a single SSE event into a JSON-RPC payload.
     */
    _parseSseEvent(eventText) {
        if (!eventText || !eventText.trim()) return null;

        const dataLines = eventText
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, ''));

        const payload = dataLines.length > 0 ? dataLines.join('\n') : eventText;
        try {
            return JSON.parse(payload);
        } catch {
            return null;
        }
    }

    /**
     * Check whether a payload is the response for the given request id.
     * Servers that omit ids (or return a bare result object) are still
     * accepted once they carry a result/error/tools payload.
     */
    _isResponseFor(payload, expectedId) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return false;
        }
        if (payload.id !== undefined && payload.id !== null) {
            return String(payload.id) === String(expectedId);
        }
        return Object.prototype.hasOwnProperty.call(payload, 'result')
            || Object.prototype.hasOwnProperty.call(payload, 'error')
            || Array.isArray(payload.tools);
    }

    /**
     * Read a JSON-RPC response from an MCP server.
     *
     * SSE streams may stay open after the response has been sent (for
     * server-sent events or long-lived sessions). Reading until the stream
     * closes makes tool loading appear to hang, so return as soon as the
     * matching response event arrives and cancel the remaining stream.
     */
    async _readJsonRpcResponse(response, expectedId) {
        const contentType = response.headers.get('content-type') || '';
        const isEventStream = contentType.includes('text/event-stream');

        if (!isEventStream || !response.body || typeof response.body.getReader !== 'function') {
            return response.json();
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let raw = '';
        let lastPayload = null;

        const handleEvent = (eventText) => {
            const payload = this._parseSseEvent(eventText);
            if (!payload) return null;
            lastPayload = payload;
            return this._isResponseFor(payload, expectedId) ? payload : null;
        };

        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;

                const text = decoder.decode(value, { stream: true });
                buffer += text;
                raw += text;

                let separator = /\r?\n\r?\n/.exec(buffer);
                while (separator) {
                    const eventText = buffer.slice(0, separator.index);
                    buffer = buffer.slice(separator.index + separator[0].length);

                    const payload = handleEvent(eventText);
                    if (payload) return payload;

                    separator = /\r?\n\r?\n/.exec(buffer);
                }
            }

            buffer += decoder.decode();
            if (buffer.trim()) {
                const payload = handleEvent(buffer);
                if (payload) return payload;
            }

            // Some servers ignore the Accept header and return plain JSON
            // even though the content type claims event-stream.
            const trimmed = raw.trim();
            if (trimmed) {
                try {
                    const payload = JSON.parse(trimmed);
                    lastPayload = payload;
                    if (this._isResponseFor(payload, expectedId)) return payload;
                } catch {
                    // Not plain JSON; fall through to the last parsed event.
                }
            }

            if (lastPayload) return lastPayload;
            throw new Error('Empty response from MCP server');
        } finally {
            // Stop reading immediately instead of waiting for the server to
            // close a long-lived SSE connection.
            try {
                await reader.cancel();
            } catch {
                // Ignore cancellation errors.
            }
        }
    }

    /**
     * Send a JSON-RPC request and return the decoded response payload.
     * The timeout covers both the initial request and reading the response.
     */
    async _requestJsonRpc(serverUrl, method, params, acceptHeader, retried = false) {
        await this._ensureSession(serverUrl);
        if (this._isWebSocketUrl(serverUrl)) {
            const payload = await this._wsRequest(serverUrl, method, params);
            this.authRequired.delete(serverUrl);
            return payload;
        }
        const id = this._nextRequestId();
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timeoutMs = method === 'tools/call' ? this.toolTimeoutMs : this.requestTimeoutMs;
        const timer = controller
            ? setTimeout(() => controller.abort(), timeoutMs)
            : null;

        try {
            const response = await this._transportFetch(serverUrl, {
                method: 'POST',
                headers: this._headers(serverUrl, acceptHeader, true),
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    method,
                    params: params || {},
                    id
                }),
                signal: controller ? controller.signal : undefined
            });

            if (response.status === 401) {
                throw this._markAuthRequired(serverUrl, response);
            }
            // Session expired (404) or the server wants one we do not have
            // (400 "Session ID required"): start a new session and retry once.
            if (!retried && (response.status === 404 || response.status === 400)) {
                const text = await response.clone().text().catch(() => '');
                const hadSession = !!(this._sessions.get(serverUrl) || {}).id;
                if ((response.status === 404 && hadSession) || /session/i.test(text)) {
                    this._sessions.delete(serverUrl);
                    if (timer) clearTimeout(timer);
                    return this._requestJsonRpc(serverUrl, method, params, acceptHeader, true);
                }
            }
            if (!response.ok) {
                throw new Error(`Request failed: ${response.status}`);
            }

            this.authRequired.delete(serverUrl);
            return await this._readJsonRpcResponse(response, id);
        } catch (error) {
            if (error && error.name === 'AbortError') {
                throw new Error(`Request timed out after ${timeoutMs}ms`);
            }
            throw error;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * Load MCP servers from localStorage
     */
    loadServers() {
        const stored = localStorage.getItem('mcp_servers');
        return stored ? JSON.parse(stored) : [];
    }

    /**
     * Save MCP servers to localStorage
     */
    saveServers() {
        localStorage.setItem('mcp_servers', JSON.stringify(this.servers));
    }

    /**
     * Load selected tools from localStorage
     */
    loadSelectedTools() {
        const stored = localStorage.getItem('mcp_selected_tools');
        return stored ? JSON.parse(stored) : [];
    }

    /**
     * Save selected tools to localStorage
     */
    saveSelectedTools() {
        localStorage.setItem('mcp_selected_tools', JSON.stringify(this.selectedTools));
    }

    /** The endpoint of a server: `/mcp` when only a host was entered; a
     *  given path or query (`/sse`, `/v1/mcp?key=…`) is kept as it is. */
    static normalizeServerUrl(value) {
        const text = String(value).trim();
        const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
        const isLocal = /^(localhost|127\.|\[::1\])/i.test(text);
        const url = new URL(hasScheme ? text : `${isLocal ? 'http' : 'https'}://${text}`);
        if (url.pathname === '/' && !url.search) url.pathname = '/mcp';
        return url.toString();
    }

    /**
     * Add an MCP server
     * @param {Object} server - Server configuration { name, url }
     */
    addServer(server) {
        if (!server.name || !server.url) {
            throw new Error('Server must have name and url');
        }

        server.url = MCPClient.normalizeServerUrl(server.url);

        // Check if server already exists
        const exists = this.servers.some(s => s.url === server.url);
        if (exists) {
            throw new Error('Server with this URL already exists');
        }

        const entry = {
            id: Date.now().toString(),
            name: server.name,
            url: server.url,
            enabled: true
        };
        if (server.auto) {
            entry.auto = true;
        }
        if (server.mobile) {
            entry.mobile = true;
        }
        if (server.serverSseAcceptHeader) {
            entry.serverSseAcceptHeader = server.serverSseAcceptHeader;
        }
        this.servers.push(entry);
        this.saveServers();
        
        // Fetch tools from the new server
        this.fetchTools(server.url).catch(() => {
            // The UI reports unreachable servers when its refresh completes.
        });
    }

    /**
     * Remove an MCP server
     * @param {string} serverId - Server ID to remove
     */
    removeServer(serverId) {
        // Find the server before removing it
        const server = this.servers.find(s => s.id === serverId);
        
        // Remove server from list
        this.servers = this.servers.filter(s => s.id !== serverId);
        this.saveServers();
        
        // Remove tools (and any OAuth token / session) of this server
        if (server) {
            this.signOut(server.url);
            this.authRequired.delete(server.url);
        }
        
        // Remove selected tools from this server
        this.selectedTools = this.selectedTools.filter(toolId => {
            return !toolId.startsWith(`${serverId}:`);
        });
        this.saveSelectedTools();
    }

    /**
     * Toggle server enabled state
     * @param {string} serverId - Server ID
     */
    toggleServer(serverId) {
        const server = this.servers.find(s => s.id === serverId);
        if (server) {
            server.enabled = !server.enabled;
            this.saveServers();
        }
    }

    /**
     * Fetch tools from an MCP server using JSON-RPC.
     * Concurrent requests for the same server share one network call.
     * @param {string} serverUrl - Server URL
     * @returns {Promise<Array>} List of tools
     */
    async fetchTools(serverUrl) {
        const inflight = this._fetchToolsPromises.get(serverUrl);
        if (inflight) return inflight;

        const promise = this._fetchTools(serverUrl)
            .finally(() => {
                this._fetchToolsPromises.delete(serverUrl);
            });
        this._fetchToolsPromises.set(serverUrl, promise);
        return promise;
    }

    async _fetchTools(serverUrl) {
        try {
            const data = await this._requestJsonRpc(
                serverUrl,
                'tools/list',
                {},
                this._getDefaultAcceptHeader()
            );

            if (data && data.error) {
                throw new Error(`JSON-RPC error: ${data.error.message}`);
            }

            const tools = data?.result?.tools || data?.result || data?.tools || [];

            this.tools.set(serverUrl, tools);
            this.saveToolCache();
            return tools;
        } catch (error) {
            // Unreachable/CORS-blocked MCP servers are expected (offline,
            // no backend); callers handle the rethrown error.
            console.warn(`Error fetching tools from ${serverUrl}:`, error);
            throw error;
        }
    }

    /**
     * Fetch tools from all enabled servers including WebMCP browser tools.
     * Concurrent refreshes share the same in-flight request.
     * @returns {Promise<Map>} Map of server URL to tools
     */
    async fetchAllTools() {
        if (this._fetchAllPromise) return this._fetchAllPromise;

        this._fetchAllPromise = this._fetchAllTools()
            .finally(() => {
                this._fetchAllPromise = null;
            });
        return this._fetchAllPromise;
    }

    async _fetchAllTools() {
        const promises = this.servers
            .filter(s => s.enabled)
            .map(server => 
                this.fetchTools(server.url)
                    .catch(err => {
                        return [];
                    })
            );

        await Promise.all(promises);

        // Fetch WebMCP browser native tools if available
        if (typeof window !== 'undefined') {
            const webMcp = window.webMCP || (navigator && navigator.modelContext);
            if (webMcp && typeof webMcp.listTools === 'function') {
                try {
                    const webTools = webMcp.listTools() || [];
                    this.tools.set('webmcp://browser', webTools);
                } catch (err) {
                    console.warn('Failed to list WebMCP browser tools:', err);
                }
            }
        }

        return this.tools;
    }

    /**
     * Get all available tools from enabled servers and WebMCP
     * @returns {Array} List of all tools with server info
     */
    getAllTools() {
        const allTools = [];
        
        for (const server of this.servers.filter(s => s.enabled)) {
            const serverTools = this.tools.get(server.url) || [];
            for (const tool of serverTools) {
                allTools.push({
                    ...tool,
                    serverId: server.id,
                    serverName: server.name,
                    serverUrl: server.url,
                    // Optional per-server Accept header for streaming tool execution.
                    // If absent, we fall back to application/json.
                    serverSseAcceptHeader: server.serverSseAcceptHeader,
                    isDefaultServer: MCPClient.isDefaultServer(server),
                    toolId: `${server.id}:${tool.name}`
                });
            }
        }

        // Add WebMCP browser native tools
        if (typeof window !== 'undefined') {
            const webMcp = window.webMCP || (navigator && navigator.modelContext);
            if (webMcp && typeof webMcp.listTools === 'function') {
                try {
                    const webMcpTools = webMcp.listTools() || [];
                    for (const tool of webMcpTools) {
                        allTools.push({
                            ...tool,
                            serverId: 'webmcp',
                            serverName: 'WebMCP (Browser)',
                            serverUrl: 'webmcp://browser',
                            isWebMCP: true,
                            toolId: `webmcp:${tool.name}`
                        });
                    }
                } catch (e) {
                    console.warn('Error reading WebMCP tools:', e);
                }
            }
        }
        
        return allTools;
    }

    /** The server the page creates itself ("Default", auto); not the
     *  Mobile Actions server, which is also auto but selected explicitly. */
    static isDefaultServer(server) {
        return !!(server && server.auto && !server.mobile && server.name === 'Default');
    }

    /** Coding mode turns the default server's tools on (see chat tools). */
    static codingModeEnabled() {
        try {
            return typeof window !== 'undefined' && typeof window.isCodingMode === 'function'
                && !!window.isCodingMode();
        } catch (e) {
            return false;
        }
    }

    /** Whether a tool is sent to the model (see getSelectedToolsForAPI). */
    _isOffered(tool) {
        return tool.isDefaultServer ? MCPClient.codingModeEnabled() : this.selectedTools.includes(tool.toolId);
    }

    /**
     * Get selected tools for chat completion. The default server's tools
     * are sent while coding mode is on, all of them, and never otherwise;
     * other servers' tools follow the user's selection.
     * @returns {Array} OpenAI-compatible tools array
     */
    getSelectedToolsForAPI() {
        return this.getAllTools()
            .filter(tool => this._isOffered(tool))
            .map(tool => ({
                type: 'function',
                function: {
                    name: tool.name,
                    description: tool.description || '',
                    parameters: tool.inputSchema || tool.parameters || {
                        type: 'object',
                        properties: {},
                        required: []
                    }
                }
            }));
    }

    /**
     * Toggle tool selection
     * @param {string} toolId - Tool ID (serverId:toolName)
     */
    toggleToolSelection(toolId) {
        const index = this.selectedTools.indexOf(toolId);
        if (index > -1) {
            this.selectedTools.splice(index, 1);
        } else {
            this.selectedTools.push(toolId);
        }
        this.saveSelectedTools();
    }

    /**
     * Check if a tool is selected
     * @param {string} toolId - Tool ID
     * @returns {boolean}
     */
    isToolSelected(toolId) {
        return this.selectedTools.includes(toolId);
    }

    /**
     * Convert a single MCP content block into plain text.
     * @param {*} block - MCP content block
     * @returns {string}
     */
    _contentBlockToText(block) {
        if (block === null || block === undefined) return '';
        if (typeof block === 'string') return block;
        if (typeof block !== 'object') return String(block);

        if (block.type === 'text') {
            return typeof block.text === 'string'
                ? block.text
                : JSON.stringify(block.text ?? '');
        }
        if (block.type === 'resource') {
            const resource = block.resource || {};
            return typeof resource.text === 'string'
                ? resource.text
                : JSON.stringify(resource);
        }
        if (block.type === 'image') {
            return `[image${block.mimeType ? `: ${block.mimeType}` : ''}]`;
        }
        return JSON.stringify(block);
    }

    /**
     * Convert a tool response into the string expected by OpenAI-style tool
     * messages. MCP servers return ``{content: [...], isError, structuredContent}``
     * while legacy servers return the raw tool payload. Prefer the structured
     * payload so callers keep access to all fields, then fall back to the
     * textual content blocks.
     * @param {*} result - JSON-RPC result payload
     * @returns {string}
     */
    _formatToolResult(result) {
        if (result && typeof result === 'object' && !Array.isArray(result)) {
            if (Object.prototype.hasOwnProperty.call(result, 'structuredContent') &&
                result.structuredContent !== undefined &&
                result.structuredContent !== null) {
                return typeof result.structuredContent === 'string'
                    ? result.structuredContent
                    : JSON.stringify(result.structuredContent);
            }

            if (Array.isArray(result.content)) {
                return result.content
                    .map(block => this._contentBlockToText(block))
                    .filter(text => text !== '')
                    .join('\n');
            }

            if (Object.prototype.hasOwnProperty.call(result, 'content')) {
                return typeof result.content === 'string'
                    ? result.content
                    : JSON.stringify(result.content);
            }
        }

        return typeof result === 'string' ? result : JSON.stringify(result);
    }

    /**
     * Execute a tool call via MCP server
     * @param {Object} toolCall - Tool call from assistant
     * @returns {Promise<Object>} Tool execution result
     */
    async executeToolCall(toolCall) {
        const toolName = toolCall.function.name;
        // The model must learn what went wrong, and the results of the other
        // calls of the same turn must not get lost.
        const failed = (message) => ({
            tool_call_id: toolCall.id,
            role: 'tool',
            name: toolName,
            content: JSON.stringify({ error: message })
        });
        let args = toolCall.function.arguments;
        if (typeof args === 'string') {
            try {
                // Models send an empty string for a tool without parameters.
                args = args.trim() ? JSON.parse(args) : {};
            } catch (error) {
                return failed(`Invalid JSON in the arguments: ${error.message}`);
            }
        }
        args = args || {};

        // Find which server has this tool. When several do, it is the one
        // whose tool was offered to the model.
        const findTool = (tools) => {
            const matches = tools.filter(t => t.name === toolName);
            return matches.find(t => this._isOffered(t)) || matches[0];
        };
        let allTools = this.getAllTools();
        let tool = findTool(allTools);

        // Tools may not have been fetched yet (e.g. the workspace addon scan
        // runs before refreshMCPTools() finishes). Refresh the tool list once
        // before giving up on the "not found" error.
        if (!tool && typeof this.fetchAllTools === 'function') {
            await this.fetchAllTools();
            allTools = this.getAllTools();
            tool = findTool(allTools);
        }

        if (!tool) {
            return failed(`Tool ${toolName} not found`);
        }

        // Handle WebMCP browser native tool execution
        if (tool.isWebMCP || tool.serverUrl === 'webmcp://browser') {
            try {
                const webMcp = typeof window !== 'undefined' ? (window.webMCP || (navigator && navigator.modelContext)) : null;
                if (!webMcp || typeof webMcp.callTool !== 'function') {
                    throw new Error('WebMCP runtime not found in browser');
                }
                const execResult = await webMcp.callTool(toolName, args);
                if (!execResult.success) {
                    throw new Error(execResult.error || 'WebMCP execution failed');
                }
                return {
                    tool_call_id: toolCall.id,
                    role: 'tool',
                    name: toolName,
                    content: this._formatToolResult(execResult.result)
                };
            } catch (error) {
                console.error(`Error executing WebMCP tool ${toolName}:`, error);
                return {
                    tool_call_id: toolCall.id,
                    role: 'tool',
                    name: toolName,
                    content: JSON.stringify({ error: error.message })
                };
            }
        }

        try {
            const accept = tool.serverSseAcceptHeader || this._getDefaultAcceptHeader();
            const data = await this._requestJsonRpc(
                tool.serverUrl,
                'tools/call',
                {
                    name: toolName,
                    arguments: args
                },
                accept
            );

            // Handle JSON-RPC response
            if (data && data.error) {
                throw new Error(`JSON-RPC error: ${data.error.message}`);
            }

            const result = data.result;
            return {
                tool_call_id: toolCall.id,
                role: 'tool',
                name: toolName,
                content: this._formatToolResult(result)
            };
        } catch (error) {
            console.error(`Error executing tool ${toolName}:`, error);
            return {
                tool_call_id: toolCall.id,
                role: 'tool',
                name: toolName,
                content: JSON.stringify({ error: error.message })
            };
        }
    }

    /**
     * Execute multiple tool calls
     * @param {Array} toolCalls - Array of tool calls
     * @returns {Promise<Array>} Array of tool results
     */
    async executeToolCalls(toolCalls) {
        const promises = toolCalls.map(tc => this.executeToolCall(tc));
        return Promise.all(promises);
    }
}

// Export for use in Node/CommonJS and Browser environments
if (typeof window !== 'undefined') {
    window.MCPClient = MCPClient;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports = MCPClient;
    module.exports.default = MCPClient;
}
