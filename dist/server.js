import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { checkBranchName, currentBranch, isRepo, repoRoot } from "./git.js";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { parseClientMessage, toCard } from "./protocol.js";
const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".json": "application/json",
};
/** The id of a message we could not parse, so the error still reaches the right caller. */
function requestId(raw) {
    try {
        const id = JSON.parse(raw).id;
        return typeof id === "string" ? id.slice(0, 100) : "";
    }
    catch {
        return "";
    }
}
function tokenMatches(given, expected) {
    if (!given)
        return false;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}
/**
 * Serves the board and a WebSocket at /ws on 127.0.0.1.
 * Agents can run code on this machine, so every socket must come from an allowed origin and carry the token.
 */
export function startServer(opts) {
    const { factory } = opts;
    const host = opts.host ?? "127.0.0.1";
    const webRoot = path.resolve(opts.webRoot);
    const serveStatic = async (req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/api/agent") {
            await handleAgent(req, res);
            return;
        }
        const shot = /^\/api\/shots\/([\w-]+)\/([\w.-]+)$/.exec(url.pathname);
        if (shot) {
            // Images on cards. The page passes its token in the query, like the WebSocket does.
            const found = req.method === "GET" && tokenMatches(url.searchParams.get("token"), opts.token) ? factory.shots?.read(shot[1], shot[2]) : undefined;
            if (!found) {
                res.writeHead(404).end("Not found");
                return;
            }
            res.writeHead(200, {
                "content-type": found.type,
                "cache-control": "private, max-age=31536000, immutable",
                "x-content-type-options": "nosniff",
                "content-security-policy": "default-src 'none'; sandbox",
                "referrer-policy": "no-referrer",
            });
            res.end(found.bytes);
            return;
        }
        if (url.pathname === "/api/health") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, version: opts.version }));
            return;
        }
        const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
        const file = path.resolve(webRoot, rel);
        if (!file.startsWith(webRoot + path.sep) || req.method !== "GET") {
            res.writeHead(404).end("Not found");
            return;
        }
        try {
            const body = await readFile(file);
            res.writeHead(200, {
                "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
                "cache-control": "no-cache",
                "x-content-type-options": "nosniff",
                "referrer-policy": "no-referrer",
            });
            res.end(body);
        }
        catch {
            res.writeHead(404).end("Not found");
        }
    };
    /** Board tools for agents: POST {action, args} with the run's token. Used by the board MCP server. */
    const handleAgent = async (req, res) => {
        const reply = (status, body) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        // Browsers send an Origin header; agents don't. Refusing it keeps web pages out.
        if (req.method !== "POST" || req.headers.origin)
            return reply(403, { error: "Forbidden" });
        const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        if (!auth)
            return reply(401, { error: "Missing run token" });
        let raw = "";
        for await (const chunk of req) {
            raw += chunk;
            if (raw.length > 200_000)
                return reply(413, { error: "Too large" });
        }
        try {
            const body = JSON.parse(raw || "{}");
            if (typeof body.action !== "string")
                throw new Error("action is required");
            const args = body.args && typeof body.args === "object" ? body.args : {};
            reply(200, { ok: true, result: await factory.agentAction(auth, body.action, args) });
        }
        catch (err) {
            reply(400, { ok: false, error: err.message });
        }
    };
    const server = createServer((req, res) => {
        serveStatic(req, res).catch(() => res.writeHead(500).end("Server error"));
    });
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
    const agentWss = new WebSocketServer({ noServer: true, maxPayload: 5_000_000 });
    server.on("upgrade", (req, socket, head) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const origin = req.headers.origin;
        const port = server.address()?.port;
        const own = [`http://${host}:${port}`, `http://localhost:${port}`, `http://127.0.0.1:${port}`];
        // An agent's terminal connects with its invite. Terminals send no Origin; refusing one keeps web pages out.
        const inviteMatch = /^\/agent\/([\w-]+)$/.exec(url.pathname);
        if (inviteMatch) {
            const agentId = origin ? undefined : factory.terminals?.agentFor(inviteMatch[1]);
            const agent = agentId ? factory.store.agents().find((a) => a.id === agentId) : undefined;
            if (!agent) {
                socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
                socket.destroy();
                return;
            }
            agentWss.handleUpgrade(req, socket, head, (ws) => factory.terminals.attach(agent.id, agent.name, ws, { demo: factory.demo, board: factory.url ?? "" }));
            return;
        }
        const originOk = !origin || own.includes(origin) || (opts.allowedOrigins ?? []).includes(origin);
        if (url.pathname !== "/ws" || !originOk || !tokenMatches(url.searchParams.get("token"), opts.token)) {
            socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
            socket.destroy();
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });
    const send = (ws, msg) => {
        if (ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify(msg));
    };
    const broadcast = (msg) => {
        const data = JSON.stringify(msg);
        for (const ws of wss.clients)
            if (ws.readyState === WebSocket.OPEN)
                ws.send(data);
    };
    const snapshotMessage = () => {
        const s = factory.snapshot();
        return { type: "snapshot", tasks: s.tasks.map(toCard), agents: s.agents, settings: s.settings, notice: s.notice, limitUntil: s.limitUntil };
    };
    // Coalesce bursts of changes into one snapshot.
    let pending;
    const onChange = () => {
        if (pending)
            return;
        pending = setTimeout(() => {
            pending = undefined;
            broadcast(snapshotMessage());
        }, 30);
    };
    const onLog = (e) => broadcast({ type: "log", taskId: e.taskId, entry: e.entry });
    factory.store.on("change", onChange);
    factory.store.on("log", onLog);
    const handle = async (msg) => {
        switch (msg.type) {
            case "createTask":
                return toCard(factory.createTask(msg));
            case "updateTask":
                return toCard(factory.updateTask(msg.taskId, msg));
            case "moveTask":
                return toCard(await factory.moveTask(msg.taskId, msg.status));
            case "approve":
                return toCard(await factory.approve(msg.taskId));
            case "agentInvite":
                return factory.agentInvite(msg.agentId);
            case "importIssues":
                return { created: (await factory.importIssues()).length };
            case "resumeNow":
                factory.resumeNow();
                return { ok: true };
            case "message":
                return factory.message(msg.taskId, msg.text);
            case "sendBack":
                return toCard(await factory.sendBack(msg.taskId, msg.notes));
            case "requestReview":
                return toCard(factory.requestReview(msg.taskId));
            case "cancel":
                return factory.cancel(msg.taskId);
            case "deleteTask":
                return factory.deleteTask(msg.taskId);
            case "getLog":
                return factory.store.getTask(msg.taskId).log;
            case "addAgent":
                return factory.addAgent(msg);
            case "updateAgent":
                return factory.updateAgent(msg.agentId, msg);
            case "removeAgent":
                return factory.removeAgent(msg.agentId);
            case "addSkill":
                return factory.addSkill(msg.agentId, msg.fileName, msg.content);
            case "removeSkill":
                return factory.removeSkill(msg.agentId, msg.name);
            case "getSkill":
                if (!factory.skills)
                    throw new Error("Skills are not available");
                return factory.skills.read(msg.agentId, msg.name);
            case "updateSettings": {
                const patch = {};
                if (msg.workspaceRoot?.trim())
                    patch.workspaceRoot = path.resolve(msg.workspaceRoot.trim());
                if (msg.permissionMode)
                    patch.permissionMode = msg.permissionMode;
                if (msg.autoApprove !== undefined)
                    patch.autoApprove = msg.autoApprove;
                if (msg.autoMerge !== undefined)
                    patch.autoMerge = msg.autoMerge;
                if (msg.setupCommand !== undefined)
                    patch.setupCommand = msg.setupCommand.trim() || undefined;
                if (msg.issueLabel !== undefined)
                    patch.issueLabel = msg.issueLabel.trim() || undefined;
                if (msg.checkCommand !== undefined)
                    patch.checkCommand = msg.checkCommand.trim() || undefined;
                if (msg.repoPath !== undefined) {
                    const dir = msg.repoPath.trim();
                    if (!dir) {
                        patch.repoPath = undefined;
                        patch.baseBranch = undefined;
                    }
                    else {
                        const abs = path.resolve(dir);
                        if (!(await isRepo(abs)))
                            throw new Error(`Not a git repository: ${abs}`);
                        patch.repoPath = await repoRoot(abs);
                        const base = msg.baseBranch?.trim() || (await currentBranch(patch.repoPath));
                        patch.baseBranch = checkBranchName(base);
                    }
                }
                else if (msg.baseBranch?.trim()) {
                    patch.baseBranch = checkBranchName(msg.baseBranch.trim());
                }
                return factory.store.updateSettings(patch);
            }
        }
    };
    wss.on("connection", (ws) => {
        send(ws, { type: "hello", version: opts.version, claude: opts.claude });
        send(ws, snapshotMessage());
        ws.on("message", async (data) => {
            let msg;
            try {
                msg = parseClientMessage(data.toString());
            }
            catch (err) {
                send(ws, { type: "ack", id: requestId(data.toString()), ok: false, error: err.message });
                return;
            }
            try {
                const result = await handle(msg);
                if (msg.type === "getLog")
                    send(ws, { type: "taskLog", taskId: msg.taskId, log: result });
                send(ws, { type: "ack", id: msg.id, ok: true, result });
            }
            catch (err) {
                send(ws, { type: "ack", id: msg.id, ok: false, error: err.message });
            }
        });
    });
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port ?? 4141, host, () => {
            const port = server.address().port;
            factory.setBoardUrl(`http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
            resolve({
                url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`,
                port,
                server,
                close: () => new Promise((done) => {
                    factory.store.off("change", onChange);
                    factory.store.off("log", onLog);
                    if (pending)
                        clearTimeout(pending);
                    for (const ws of wss.clients)
                        ws.terminate();
                    for (const ws of agentWss.clients)
                        ws.terminate();
                    wss.close();
                    agentWss.close();
                    server.close(() => done());
                }),
            });
        });
    });
}
