import * as os from "node:os";
import * as path from "node:path";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/*
  Permission gate v2.

  Modes:
    bypass (default) - never prompts. Only the credential vault and the
      catastrophic-command floor are enforced.
    guard            - bypass, plus asks once for secret-shaped files, writes
      outside the project root, and other gray-zone actions.
    off              - the gate does nothing.

  User rules apply in every active mode: `deny` regexes block outright and
  `ask` regexes prompt once per command, like the automatic prompts.

  Design rule: determinism before friction. Commands are classified by what each
  pipeline segment does, not by the presence of shell operators. Trust is
  persistent (permissions.json), and headless subagents read the same policy
  instead of inheriting in-memory session state.
*/

type Mode = "off" | "bypass" | "guard";

interface Policy {
  mode: Mode;
  allow: string[];
  deny: string[];
  ask: string[];
  vault: string[];
  safeRoots: string[];
}

const DEFAULT_POLICY: Policy = { mode: "bypass", allow: [], deny: [], ask: [], vault: [], safeRoots: [] };
let vaultExtra: string[] = [];
const policyVault = () => vaultExtra;

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const PATH_TOOLS = new Set([...READ_ONLY_TOOLS, "write", "edit"]);

// Tier A: unambiguously credential-bearing. Denied in every mode except `off`.
const VAULT_DIRS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".config/gcloud", ".kube", ".docker/config.json",
  ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".pgpass", ".vault-token", ".terraform.d",
  ".cloudflare", "Library/Keychains", "Library/Application Support/com.apple.TCC",
];
const VAULT_MARKERS = [
  "id_rsa", "id_ed25519", "id_ecdsa", "keychain", "service-account", "client_secret.json",
  "application_default_credentials.json", "google-services.json", "cookies.sqlite", "auth.json",
  ".tfstate", ".tfvars", ".kdbx", ".p12", ".pem", "secrets.keystore",
];
const SYSTEM_VAULT = ["/etc/sudoers", "/etc/shadow", "/var/root", "/private/etc/sudoers", "/private/var/root"];

// Tier B: normal developer files that can hold secrets. Asked only in guard.
const SENSITIVE_MARKERS = [".env", "secrets.json", "api-key", "apikey", "auth_token", "token.json"];

const GIT_PUSH = /\bgit(?:\s+(?:--\S+|-\S+))*\s+push\b/i;
const PUBLISH = /\b(?:npm|pnpm|yarn|bun|cargo|twine)\s+(?:publish|upload)\b|\b(?:docker|podman)\s+push\b|\bgh\s+(?:pr\s+create|release\s+(?:create|upload))\b/i;

function agentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return path.join(os.homedir(), ".pi", "agent");
  return path.resolve(configured.startsWith("~/") ? path.join(os.homedir(), configured.slice(2)) : configured);
}

const policyPath = () => path.join(agentDir(), "permissions.json");
const auditPath = () => path.join(agentDir(), "permissions-audit.jsonl");

function expand(raw: string): string {
  const trimmed = String(raw).trim();
  if (!trimmed) return "";
  const resolved = trimmed.replace(/\$TMPDIR/g, process.env.TMPDIR ?? os.tmpdir()).replace(/\$HOME/g, os.homedir());
  if (resolved.startsWith("~")) return path.join(os.homedir(), resolved.slice(1));
  return path.resolve(resolved);
}

function loadPolicy(): Policy {
  const file = policyPath();
  if (!existsSync(file)) return DEFAULT_POLICY;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Policy>;
    return {
      mode: raw.mode === "off" || raw.mode === "guard" ? raw.mode : "bypass",
      allow: Array.isArray(raw.allow) ? raw.allow.map(String) : [],
      deny: Array.isArray(raw.deny) ? raw.deny.map(String) : [],
      ask: Array.isArray(raw.ask) ? raw.ask.map(String) : [],
      vault: Array.isArray(raw.vault) ? raw.vault.map(expand) : [],
      safeRoots: Array.isArray(raw.safeRoots) ? raw.safeRoots.map(expand) : [],
    };
  } catch {
    return DEFAULT_POLICY;
  }
}

function canonicalForms(target: string): string[] {
  const forms = new Set<string>([target]);
  try {
    forms.add(realpathSync(target));
  } catch {
    // The target may not exist yet: resolve the deepest existing ancestor so a
    // symlinked directory still exposes its real location.
    let dir = target;
    const tail: string[] = [];
    while (true) {
      try {
        forms.add(path.join(realpathSync(dir), ...tail));
        break;
      } catch {
        const parent = path.dirname(dir);
        if (parent === dir) break;
        tail.unshift(path.basename(dir));
        dir = parent;
      }
    }
  }
  return [...forms];
}

function within(filePath: string, root: string): boolean {
  const base = root.toLowerCase();
  const folded = filePath.toLowerCase();
  return folded === base || folded.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

function vaultHit(rawPath: unknown, cwd: string): string | null {
  if (typeof rawPath !== "string" || !rawPath.trim()) return null;
  const absolute = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
  const projectRoots = canonicalForms(process.env.PI_PERMISSION_ROOT ?? cwd);
  for (const form of canonicalForms(absolute)) {
    const lowered = form.toLowerCase();
    for (const base of [...VAULT_DIRS, ...policyVault()]) {
      if (within(form, base.startsWith("/") ? base : path.join(os.homedir(), base))) return base;
    }
    for (const system of SYSTEM_VAULT) if (within(form, system)) return system;
    // Filename markers apply everywhere except inside the working project, where
    // files such as src/auth.json are ordinary application data.
    if (projectRoots.some((root) => within(form, root))) continue;
    for (const marker of VAULT_MARKERS) if (lowered.includes(marker)) return marker;
  }
  return null;
}

function isSensitive(rawPath: unknown, cwd: string): boolean {
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const absolute = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
  return SENSITIVE_MARKERS.some((marker) => absolute.toLowerCase().includes(marker));
}

/* ---------------- Bash classification ---------------- */

function stripHeredoc(command: string): string {
  return command.replace(/<<-?(['"]?)([A-Za-z_]+)\1[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, "<<HEREDOC");
}

function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let buffer = "";
  let quote: string | null = null;
  let depth = 0;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (quote) {
      if (character === quote) quote = null;
      buffer += character;
      continue;
    }
    if (character === "'" || character === '"') { quote = character; buffer += character; continue; }
    if (character === "(") { depth += 1; buffer += character; continue; }
    if (character === ")") { depth = Math.max(0, depth - 1); buffer += character; continue; }
    const pair = command.slice(index, index + 2);
    if (depth === 0 && (pair === "&&" || pair === "||")) {
      if (buffer.trim()) segments.push(buffer.trim());
      buffer = "";
      index += 1;
      continue;
    }
    if (depth === 0 && (character === ";" || character === "|" || character === "\n")) {
      if (buffer.trim()) segments.push(buffer.trim());
      buffer = "";
      continue;
    }
    if (depth === 0 && (character === ">" || character === "<")) {
      if (buffer.trim()) segments.push(buffer.trim());
      buffer = "";
      let cursor = index + 1;
      if (command[cursor] === ">") cursor += 1;
      if (command[cursor] === "&") { index = cursor; continue; }
      let target = "";
      while (cursor < command.length && !/[\s;&|<>]/.test(command[cursor])) { target += command[cursor]; cursor += 1; }
      if (target) segments.push(`__redirect__ ${target}`);
      index = cursor - 1;
      continue;
    }
    buffer += character;
  }
  if (buffer.trim()) segments.push(buffer.trim());
  return segments;
}

function segmentTokens(segment: string): string[] {
  return segment.replace(/["']/g, "").split(/\s+/).filter(Boolean);
}

function segmentProgram(segment: string): string {
  const tokens = segmentTokens(segment);
  let program = tokens[0] ?? "";
  while (/^[A-Za-z_][A-Za-z0-9_]*=$/.test(program)) program = tokens.shift() ?? "";
  if (program === "time" || program === "timeout") program = tokens[1] ?? program;
  return program;
}

function commandPaths(command: string, cwd: string): string[] {
  const forms: string[] = [];
  const patterns = [
    /(?:^|\s)(~\/|\/|\.{1,2}\/)[^\s;&|`$()<>]+/g,
    /(["'])((?:~\/|\/|\.{1,2}\/)[^"';&|`$()<>]+)\1/g,
    // Bare relative paths such as `.ssh/config` or `src/data.json` also resolve
    // against cwd, so the vault check must see them.
    /(?:^|\s)((?:[A-Za-z0-9_.-]+\/)+[^\s;&|`$()<>]+)/g,
    /(["'])((?:[A-Za-z0-9_.-]+\/)+[^"';&|`$()<>]+)\1/g,
  ];
  for (const pattern of patterns) {
    for (const match of command.matchAll(pattern)) {
      const raw = match[2] ?? match[1];
      forms.push(raw.startsWith("~") ? expand(raw) : path.resolve(cwd, raw));
    }
  }
  return forms;
}

function isCatastrophic(segments: string[], cwd: string, command: string): string | null {
  if (/:\(\)\s*\{[^}]*\|\s*[^}]*&\s*\}/.test(command)) return "fork bomb is blocked";
  if (/\b(?:curl|wget)\b[^;|&]*\|\s*(?:sudo\s+)?(?:ba|z|d|k)?sh\b/i.test(command)) return "piping a remote script into a shell is blocked";
  for (const segment of segments) {
    const program = segmentProgram(segment);
    const tokens = segmentTokens(segment);
    if (program === "sudo") return "sudo is always blocked";
    if (program === "eval") return "eval is always blocked";
    if (program === "mkfs" || program.startsWith("mkfs.")) return "mkfs is always blocked";
    if (program === "rm") {
      const recursive = tokens.some((token) => /^-[a-z]*r[a-z]*$/i.test(token) || token === "--recursive");
      const targets = tokens.slice(1).filter((token) => !token.startsWith("-"));
      const dangerous = targets.some((target) => {
        if (target === "/" || target === "~" || target === "$HOME" || target === os.homedir()) return true;
        return ["/etc", "/usr", "/var", "/home", "/System", "/Library"].some((root) => within(target, root) && path.resolve(cwd, target) === path.resolve(target));
      });
      if (recursive && dangerous) return "recursive delete of a system or home directory is blocked";
    }
    if (program === "chmod" && tokens.some((token) => /777/.test(token) || /[ug]o\+s/.test(token))) return "world-writable or setuid chmod is blocked";
    if ((program === "dd" || program === "tee") && tokens.some((token) => /\/dev\/(?:sd[a-z]|hd[a-z]|nvme\d|vd[a-z]|xvd[a-z]|mmcblk)/i.test(token))) return "writing to a raw device is blocked";
  }
  return null;
}

function classifyCommand(command: string, cwd: string): { tier: "safe" | "vault" | "catastrophic" | "sensitive"; reason: string } {
  const cleaned = stripHeredoc(command);
  const segments = splitSegments(cleaned);
  const catastrophic = isCatastrophic(segments, cwd, cleaned);
  if (catastrophic) return { tier: "catastrophic", reason: catastrophic };
  for (const candidate of commandPaths(cleaned, cwd)) {
    const hit = vaultHit(candidate, cwd);
    if (hit) return { tier: "vault", reason: `touches credential path ${candidate}` };
  }
  for (const segment of segments) {
    if (segment.startsWith("__redirect__ ")) {
      const target = segment.slice(12);
      if (vaultHit(target, cwd)) return { tier: "vault", reason: `writes to credential path ${target}` };
    }
  }
  if (SENSITIVE_MARKERS.some((marker) => command.toLowerCase().includes(marker))) {
    return { tier: "sensitive", reason: "touches an .env or secret-shaped file" };
  }
  return { tier: "safe", reason: "" };
}

function isMcpToolName(name: string): boolean {
  return name === "mcp" || name === "mcpScript" || /^(?:mcp|mcp-script)(?:__|[_:./-])/i.test(name) || /(?:^|[_:./-])mcp(?:$|[_:./-])/i.test(name);
}

// The MCP adapter registers tools whose names do not contain "mcp", so the
// registration source is the reliable signal.
function isMcpSource(source: Record<string, unknown> | undefined): boolean {
  if (!source) return false;
  const text = Object.entries(source)
    .filter(([, value]) => typeof value === "string")
    .map(([key, value]) => `${key}:${value}`)
    .join(" ")
    .toLowerCase();
  return /(?:^|[\\/:@._-])pi-mcp-adapter(?:$|[\\/:@._-])/.test(text)
    || /(?:^|[\\/:@._-])mcp-adapter(?:$|[\\/:@._-])/.test(text)
    || /(?:^|[\/:._-])mcp(?:$|[/\/:._-])/.test(String(source.source ?? "").toLowerCase());
}

// Browser QA is the one headless MCP exception. Match the configured server,
// including the adapter's qualified tool names, not a generic "browser" alias.
function isBrowserMcpRequest(toolName: string, input: Record<string, unknown>, source?: Record<string, unknown>): boolean {
  const server = "chrome-devtools";
  const qualified = (name: unknown) => typeof name === "string"
    && /^(?:chrome-devtools_|chrome_devtools_|mcp__chrome[-_]devtools__)/.test(name);
  const serverFromSource = (info: Record<string> | undefined) => {
    if (!info) return undefined;
    for (const key of ["server", "serverName", "mcpServer"]) {
      const value = info[key];
      if (typeof value === "string" && value.trim()) return value.trim().toLowerCase();
    }
    return undefined;
  };
  if (toolName !== "mcp") return toolName !== "mcpScript" && (serverFromSource(source) === server || qualified(toolName));
  if (input.action) return false;
  if (input.tool) return input.server ? input.server === server : qualified(input.tool);
  if (input.connect) return input.connect === server;
  if (input.describe) return qualified(input.describe);
  if (input.server) return input.server === server;
  if (input.instructions) return input.instructions === server;
  return true; // Gateway status/search only; no call, connection, or auth action.
}

export default function (pi: ExtensionAPI) {
  const globals = globalThis as Record<string, unknown>;
  let policy = loadPolicy();
  let policyStat = safeStat(policyPath());
  vaultExtra = policy.vault;
  const sessionGrants = new Set<string>();
  const sourceCache = new Map<string, Record<string, unknown> | undefined>();
  const isChild = process.env.PI_SUBAGENT_CHILD === "1";
  const noPublish = process.env.PI_PERMISSION_NO_PUBLISH === "1" && process.env.PI_PERMISSION_ALLOW_PUBLISH !== "1";
  const resourceRoots = (process.env.PI_PERMISSION_RESOURCE_ROOTS ?? "")
    .split(path.delimiter)
    .map((root) => root.trim())
    .filter(Boolean);
  const selfFiles = new Set([
    path.resolve(new URL(import.meta.url).pathname),
    policyPath(),
    auditPath(),
  ]);

  const publishState = () => {
    globals.__permissionGate = { mode: policy.mode, safeOperationsEnabled: policy.mode !== "off" };
    const requestRender = globals.__footerRequestRender;
    if (typeof requestRender === "function") requestRender();
  };
  publishState();

  function safeStat(file: string): number {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  }

  function refreshPolicy() {
    const stat = safeStat(policyPath());
    if (stat !== policyStat) {
      policyStat = stat;
      policy = loadPolicy();
      vaultExtra = policy.vault;
      publishState();
    }
  }

  function record(entry: Record<string, unknown>) {
    try {
      const text = JSON.stringify({ t: new Date().toISOString(), ...entry })
        .replace(/(?:sk|pk|ghp|xox[baprs])-[A-Za-z0-9_-]{6,}/g, "<redacted:token>")
        .replace(/Bearer\s+[A-Za-z0-9._-]{6,}/gi, "Bearer <redacted>")
        .replace(/AKIA[A-Z0-9]{8,}/g, "<redacted:aws>");
      mkdirSync(agentDir(), { recursive: true });
      appendFileSync(auditPath(), `${text}\n`);
      if (safeStat(auditPath()) > 1_000_000) {
        writeFileSync(auditPath(), readFileSync(auditPath(), "utf8").slice(-500_000));
      }
    } catch {
      // Audit is best-effort; telemetry must never break the gate.
    }
  }

  function matchesRule(patterns: string[], text: string): string | null {
    for (const pattern of patterns) {
      try {
        if (new RegExp(pattern, "i").test(text)) return pattern;
      } catch {
        // Invalid rules are skipped rather than crashing the gate.
      }
    }
    return null;
  }

  async function askOnce(label: string, message: string, ctx: ExtensionContext, scope: string): Promise<boolean> {
    if (!ctx.hasUI) return false;
    pi.events.emit("herdr:blocked", { active: true, label });
    try {
      const choice = await ctx.ui.select(`${label}\n\n${message}`, ["Allow once", scope, "Block"]);
      return choice !== null && choice !== "Block";
    } finally {
      pi.events.emit("herdr:blocked", { active: false });
    }
  }

  function safeRootsFor(cwd: string): string[] {
    return [
      process.env.PI_PERMISSION_ROOT ?? cwd,
      agentDir(),
      process.env.TMPDIR ?? os.tmpdir(),
      ...policy.safeRoots,
      ...resourceRoots,
    ];
  }

  function isInSafeRoots(filePath: string, cwd: string): boolean {
    return canonicalForms(filePath).some((form) => safeRootsFor(cwd).some((root) => within(form, root)));
  }

  async function decideBash(command: string, cwd: string, ctx: ExtensionContext): Promise<{ allowed: boolean; reason?: string }> {
    refreshPolicy();
    if (policy.mode === "off") return { allowed: true };

    if (noPublish && (PUBLISH.test(command) || GIT_PUSH.test(command))) {
      record({ mode: policy.mode, tool: "bash", action: "deny", reason: "publish blocked for headless subagent", command });
      return { allowed: false, reason: "Publishing commands are blocked for headless subagents. Set PI_PERMISSION_ALLOW_PUBLISH=1 if this is intentional." };
    }

    const denyRule = matchesRule(policy.deny, command);
    if (denyRule) {
      record({ mode: policy.mode, tool: "bash", action: "deny", reason: "deny rule", command });
      return { allowed: false, reason: `Blocked by permissions.json deny rule: ${denyRule}` };
    }

    const classification = classifyCommand(command, cwd);
    if (classification.tier === "catastrophic") {
      record({ mode: policy.mode, tool: "bash", action: "deny", reason: classification.reason, command });
      return { allowed: false, reason: classification.reason };
    }
    if (classification.tier === "vault") {
      record({ mode: policy.mode, tool: "bash", action: "deny", reason: classification.reason, command });
      return { allowed: false, reason: `Vault: ${classification.reason}` };
    }

    const askRule = matchesRule(policy.ask, command);
    if (askRule) {
      const grantKey = `ask:${command}`;
      if (!sessionGrants.has(grantKey)) {
        const approved = await askOnce("Permission Gate", command.slice(0, 400), ctx, "Allow this command for this session");
        record({ mode: policy.mode, tool: "bash", action: approved ? "ask-rule-allow" : "ask-rule-block", reason: `ask rule ${askRule}`, command });
        if (!approved) return { allowed: false, reason: `Blocked by permissions.json ask rule: ${askRule}` };
        sessionGrants.add(grantKey);
      }
      return { allowed: true };
    }

    if (classification.tier === "safe") return { allowed: true };

    if (policy.mode === "bypass") return { allowed: true };

    const allowRule = matchesRule(policy.allow, command);
    if (allowRule) return { allowed: true };
    if (sessionGrants.has(`bash:${command}`)) return { allowed: true };

    const approved = await askOnce("Permission Gate", command.slice(0, 400), ctx, "Allow this command for this session");
    if (approved) sessionGrants.add(`bash:${command}`);
    record({ mode: policy.mode, tool: "bash", action: approved ? "ask-allow" : "ask-block", reason: classification.reason, command });
    return { allowed: approved, reason: approved ? undefined : classification.reason };
  }

  async function decideTool(pi_: ExtensionAPI, toolName: string, input: Record<string, unknown>, ctx: ExtensionContext) {
    refreshPolicy();
    if (policy.mode === "off") return undefined;

    if (policy.mode !== "bypass" && (toolName === "write" || toolName === "edit")) {
      const target = String(input.path ?? "");
      if (target && selfFiles.has(path.resolve(ctx.cwd, target))) {
        record({ mode: policy.mode, tool: toolName, action: "deny", reason: "self-protection" });
        return { block: true, reason: "The permission gate's own code and policy are edited by the user, not by the agent." };
      }
    }

    if (toolName === "bash") {
      const decision = await decideBash(String(input.command ?? ""), ctx.cwd, ctx);
      return decision.allowed ? undefined : { block: true, reason: decision.reason };
    }

    if (PATH_TOOLS.has(toolName)) {
      const rawPath = input.path;
      if (typeof rawPath === "string" && rawPath.trim()) {
        const hit = vaultHit(rawPath, ctx.cwd);
        if (hit) {
          record({ mode: policy.mode, tool: toolName, action: "deny", reason: `vault path ${hit}` });
          return { block: true, reason: `Vault path is not accessible: ${hit}` };
        }
        const absolute = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
        const mutating = toolName === "write" || toolName === "edit";
        if (mutating && !isInSafeRoots(absolute, ctx.cwd)) {
          if (policy.mode === "guard") {
            if (sessionGrants.has(`dir:${path.dirname(absolute)}`)) return undefined;
            const approved = await askOnce("Write outside project", `${toolName} ${absolute}`, ctx, `Allow writes to ${path.dirname(absolute)} for this session`);
            if (approved) sessionGrants.add(`dir:${path.dirname(absolute)}`);
            record({ mode: policy.mode, tool: toolName, action: approved ? "ask-allow" : "ask-block", reason: "outside project root" });
            return approved ? undefined : { block: true, reason: "Path is outside every safe root" };
          }
        }
        if (policy.mode === "guard" && isSensitive(rawPath, ctx.cwd)) {
          if (sessionGrants.has(`path:${absolute}`)) return undefined;
          const approved = await askOnce("Sensitive file", `${toolName} ${absolute}`, ctx, "Allow this path for this session");
          if (approved) sessionGrants.add(`path:${absolute}`);
          record({ mode: policy.mode, tool: toolName, action: approved ? "ask-allow" : "ask-block", reason: "sensitive file" });
          return approved ? undefined : { block: true, reason: "Sensitive file requires approval" };
        }
      }
    }

    // Headless children keep a fail-closed tool surface. Interactive sessions in
    // bypass mode do not gate MCP tools at all.
    let toolSource = sourceCache.get(toolName);
    if (toolSource === undefined && !sourceCache.has(toolName)) {
      try {
        const tools = pi_.getAllTools?.() ?? [];
        const tool = tools.find((entry: { name: string; sourceInfo?: unknown; source?: unknown }) => entry.name === toolName);
        toolSource = (tool?.sourceInfo ?? tool?.source) as Record<string, unknown> | undefined;
      } catch {
        toolSource = undefined;
      }
      sourceCache.set(toolName, toolSource);
    }
    if (isChild && (isMcpToolName(toolName) || isMcpSource(toolSource))) {
      const browserTester = process.env.PI_SUBAGENT_AGENT === "browser-tester" && process.env.PI_SUBAGENT_AGENT_SOURCE === "user";
      if (browserTester && toolName !== "mcpScript" && isBrowserMcpRequest(toolName, input, toolSource)) {
        return undefined;
      }
      record({ mode: policy.mode, tool: toolName, action: "deny", reason: "MCP blocked for headless child" });
      return { block: true, reason: `MCP tool blocked for headless subagent: ${toolName}` };
    }

    if (isChild) {
      const registered = (() => {
        try {
          return (pi_.getAllTools?.() ?? []).map((tool: { name: string }) => tool.name);
        } catch {
          return [];
        }
      })();
      const known = PATH_TOOLS.has(toolName) || toolName === "bash" || registered.includes(toolName);
      if (!known) return { block: true, reason: `Unknown tool blocked for headless subagent: ${toolName}` };
    }

    return undefined;
  }

  pi.on("session_start", () => {
    sessionGrants.clear();
    refreshPolicy();
    publishState();
  });

  pi.on("session_shutdown", () => {
    globals.__permissionGate = undefined;
  });

  pi.on("user_bash", async (event, ctx) => {
    const decision = await decideBash(event.command, event.cwd, ctx);
    if (decision.allowed) return undefined;
    return { result: { output: decision.reason ?? "Blocked by permission gate", exitCode: 1, cancelled: false, truncated: false } };
  });

  pi.on("tool_call", (event, ctx) => decideTool(pi, event.toolName, event.input as Record<string, unknown>, ctx));

  function persistPolicy(next: Policy) {
    try {
      mkdirSync(agentDir(), { recursive: true });
      writeFileSync(policyPath(), `${JSON.stringify(next, null, 2)}\n`);
      policyStat = safeStat(policyPath());
    } catch {
      // Persisting is best-effort; the session keeps the in-memory policy.
    }
  }

  const MODES: Mode[] = ["bypass", "guard", "off"];
  const MODE_HINTS: Record<Mode, string> = {
    bypass: "bypass - prompts for nothing; vault paths and destructive commands stay blocked",
    guard: "guard - asks once for .env, out-of-project writes and gray-zone commands",
    off: "off - the gate is disabled completely",
  };

  function parseMode(value: string): Mode | null {
    const normalized = value.toLowerCase();
    if (normalized === "b" || normalized === "bypass") return "bypass";
    if (normalized === "g" || normalized === "guard") return "guard";
    if (normalized === "o" || normalized === "off") return "off";
    return null;
  }

  function setMode(mode: Mode, ctx: ExtensionContext) {
    policy = { ...policy, mode };
    persistPolicy(policy);
    publishState();
    ctx.ui.notify(`Permission mode: ${mode.toUpperCase()}`, mode === "off" ? "warning" : "info");
  }

  function cycleMode(ctx: ExtensionContext) {
    const next = MODES[(MODES.indexOf(policy.mode) + 1) % MODES.length];
    setMode(next, ctx);
  }

  function showStatus() {
    pi.sendMessage({
      customType: "permission-gate",
      content: [
        "**Permission Gate**",
        "",
        `- Mode: ${policy.mode}`,
        `- Vault bases: ${VAULT_DIRS.length + vaultExtra.length}`,
        `- Session grants: ${sessionGrants.size}`,
        `- Rules: ${policy.allow.length} allow, ${policy.deny.length} deny, ${policy.ask.length} ask`,
        `- Audit: ${auditPath()}`,
        "",
        "Switch mode: `/bypass`, `/guard`, `/off`, or `ctrl+shift+p` to cycle.",
        "Rules: `/perm allow|deny|ask <regex>`, `/perm vault <path>`, `/perm safe-root <path>`",
        "Other: `/perm grants` · `/perm log [n]` · `/perm clear`",
      ].join("\n"),
      display: true,
    });
  }

  for (const mode of MODES) {
    pi.registerCommand(mode, {
      description: MODE_HINTS[mode],
      handler: async (_args, ctx) => setMode(mode, ctx),
    });
  }

  pi.registerShortcut("ctrl+shift+p", {
    description: "Cycle permission mode: bypass -> guard -> off",
    handler: async (ctx) => cycleMode(ctx),
  });

  const permissionsHandler = async (args: string, ctx: ExtensionContext) => {
    const action = String(args ?? "").trim();
    if (!action) {
      showStatus();
      return;
    }

    const mode = parseMode(action);
    if (mode) {
      setMode(mode, ctx);
      return;
    }
    if (action === "cycle" || action === "toggle") {
      cycleMode(ctx);
      return;
    }

    if (action === "grants") {
      const grants = [...sessionGrants];
      pi.sendMessage({ customType: "permission-gate", content: grants.length ? grants.join("\n") : "No session grants.", display: true });
      return;
    }

    if (action === "clear") {
      sessionGrants.clear();
      ctx.ui.notify("Session grants cleared", "info");
      return;
    }

    if (action.startsWith("log")) {
      const count = Number(action.split(/\s+/)[1]) || 20;
      try {
        const tail = readFileSync(auditPath(), "utf8").trim().split("\n").slice(-count);
        pi.sendMessage({ customType: "permission-gate", content: tail.length ? tail.join("\n") : "No audit entries.", display: true });
      } catch {
        ctx.ui.notify("No audit log yet", "info");
      }
      return;
    }

    const rule = /^(allow|deny|ask|vault|safe-root)\s+(.+)$/.exec(action);
    if (rule) {
      const kind = rule[1];
      const value = rule[2];
      if (kind === "vault" || kind === "safe-root") {
        const key = kind === "vault" ? "vault" : "safeRoots";
        policy = { ...policy, [key]: [...policy[key as "vault" | "safeRoots"], expand(value)] };
        vaultExtra = policy.vault;
      } else {
        try {
          new RegExp(value);
        } catch (error) {
          ctx.ui.notify(`Invalid regex: ${(error as Error).message}`, "error");
          return;
        }
        policy = { ...policy, [kind as "allow" | "deny" | "ask"]: [...policy[kind as "allow" | "deny" | "ask"], value] };
      }
      persistPolicy(policy);
      ctx.ui.notify(`Saved ${kind} rule: ${value}`, "info");
      return;
    }

    ctx.ui.notify("Unknown /permissions action. Try /bypass, /guard, /off.", "warning");
  };

  pi.registerCommand("permissions", { description: "Show or change permission-gate mode and rules", handler: permissionsHandler });
  pi.registerCommand("perm", { description: "Short form of /permissions", handler: permissionsHandler });
}
