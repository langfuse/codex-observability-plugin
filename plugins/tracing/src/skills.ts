import type { Config } from "./config.js";
import type { ToolCall, Turn } from "./types.js";
import { toText } from "./utils.js";

const SKILL_ACCESS_TOOLS = new Set([
  "exec_command",
  "exec",
  "shell",
  "local_shell",
  "bash",
  "js",
  "read_mcp_resource",
]);
const SKILL_ACCESS_FIELDS = ["cmd", "command", "code", "uri"];

const SKILL_DOC = /([A-Za-z0-9._@+-]+)\/SKILL\.md\b/g;
const SKILL_SCRIPT = /\bskills\/(?:\.[A-Za-z0-9._-]+\/)?([A-Za-z0-9._@+-]+)\/scripts\//g;
const SKILL_PROMPT_FRAGMENT = /<skill>\s*<name>([^<\n]+)<\/name>/g;

const MAX_SKILL_NAME_LENGTH = 64;

// Commands that read or execute the path they are given. Commands that only
// stage or move paths (git add, cp, rm, ...) are deliberately absent: a skill
// path in `git add -- .agents/skills/x/SKILL.md` is not a skill invocation.
const SKILL_READ_COMMANDS = new Set([
  "awk",
  "bat",
  "bash",
  "bun",
  "bunx",
  "cargo",
  "cat",
  "code",
  "deno",
  "dotnet",
  "fish",
  "go",
  "grep",
  "head",
  "java",
  "less",
  "more",
  "node",
  "npm",
  "npx",
  "open",
  "perl",
  "php",
  "pnpm",
  "powershell",
  "pwsh",
  "python",
  "python3",
  "rg",
  "ruby",
  "sed",
  "sh",
  "source",
  "tail",
  "uv",
  "uvx",
  "yarn",
  "zsh",
]);
const SHELL_INTERPRETERS = new Set(["bash", "fish", "powershell", "pwsh", "sh", "zsh"]);
const GIT_READ_SUBCOMMANDS = new Set(["blame", "cat-file", "diff", "grep", "log", "show"]);
const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--list-cmds",
  "--namespace",
  "--super-prefix",
  "--work-tree",
]);

const POWERSHELL_OPTIONS_WITH_VALUE = new Set([
  "-configurationname",
  "-ep",
  "-executionpolicy",
  "-f",
  "-file",
  "-if",
  "-inputformat",
  "-of",
  "-outputformat",
  "-settingsfile",
  "-w",
  "-wd",
  "-windowstyle",
  "-workingdirectory",
]);

const WRAPPER_OPTIONS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
  builtin: new Set(),
  command: new Set(),
  env: new Set(["-C", "--chdir", "-P", "-S", "--split-string", "-u", "--unset"]),
  nice: new Set(["-n", "--adjustment"]),
  nohup: new Set(),
  stdbuf: new Set(["-e", "--error", "-i", "--input", "-o", "--output"]),
  sudo: new Set([
    "-C",
    "--close-from",
    "-D",
    "--chdir",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-R",
    "--chroot",
    "-r",
    "--role",
    "-T",
    "--command-timeout",
    "-t",
    "--type",
    "-U",
    "--other-user",
    "-u",
    "--user",
  ]),
  time: new Set(["-f", "--format", "-o", "--output"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  xargs: new Set([
    "-a",
    "--arg-file",
    "-d",
    "--delimiter",
    "-E",
    "-e",
    "-I",
    "-J",
    "-L",
    "--max-lines",
    "-l",
    "-n",
    "--max-args",
    "-P",
    "--max-procs",
    "-R",
    "-S",
    "-s",
    "--max-chars",
  ]),
};
const SHELL_WRAPPERS = new Set(Object.keys(WRAPPER_OPTIONS_WITH_VALUE));

const CODE_MODE_CALL_RE = /^(?:tools\.)?(?:exec_command|exec|shell|local_shell|bash)\s*\(\s*\{/;

type SkillAccessInput = { kind: "text"; text: string } | { kind: "argv"; argv: string[] };

function skillAccessInput(tc: ToolCall): SkillAccessInput | undefined {
  if (!SKILL_ACCESS_TOOLS.has(tc.name)) return undefined;
  if (typeof tc.args === "string") return { kind: "text", text: tc.args };
  if (tc.args == null || typeof tc.args !== "object") return undefined;
  const args = tc.args as Record<string, unknown>;
  for (const field of SKILL_ACCESS_FIELDS) {
    const value = args[field];
    if (typeof value === "string") return { kind: "text", text: value };
    if (Array.isArray(value)) {
      return { kind: "argv", argv: value.map((part) => toText(part)) };
    }
  }
  return undefined;
}

function collect(text: string, patterns: RegExp[]): string[] {
  const names: string[] = [];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1].trim();
      if (
        name.length > 0 &&
        name.length <= MAX_SKILL_NAME_LENGTH &&
        !name.startsWith(".") &&
        !names.includes(name)
      ) {
        names.push(name);
      }
    }
  }
  return names;
}

function baseName(token: string): string {
  return token.split(/[\\/]/).pop() ?? token;
}

function normalizedCommandName(token: string): string {
  return baseName(token)
    .toLowerCase()
    .replace(/\.exe$/, "");
}

function shellSegments(text: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;

  const pushSegment = (end: number) => {
    const segment = text.slice(start, end).trim();
    if (segment.length > 0) segments.push(segment);
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      pushSegment(i);
      start = i + 1;
      continue;
    }
    if (ch === "&" && text[i + 1] === "&") {
      pushSegment(i);
      i += 1;
      start = i + 1;
      continue;
    }
    if (ch === "|") {
      pushSegment(i);
      if (text[i + 1] === "|") i += 1;
      start = i + 1;
    }
  }
  pushSegment(text.length);
  return segments;
}

function tokenizeShell(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      inToken = true;
      continue;
    }
    if (quote !== null) {
      if (ch === "\\" && quote !== "'") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

function unwrapShellTokens(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) {
      index += 1;
      continue;
    }
    const command = normalizedCommandName(tokens[index]);
    if (!SHELL_WRAPPERS.has(command)) break;
    const valueOptions = WRAPPER_OPTIONS_WITH_VALUE[command];
    index += 1;
    while (index < tokens.length && tokens[index].startsWith("-")) {
      const flag = tokens[index];
      if (flag === "--") {
        index += 1;
        break;
      }
      if (!flag.includes("=") && valueOptions?.has(flag)) {
        index += 2;
      } else {
        index += 1;
      }
    }
    if (
      command === "timeout" &&
      index < tokens.length &&
      /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[index])
    ) {
      index += 1;
    }
  }
  return tokens.slice(index);
}

function isSkillPathToken(token: string): boolean {
  return /\/SKILL\.md$/.test(token) || /\/skills\/(?:\.[^/]+\/)?[^/]+\/scripts\//.test(token);
}

function gitSubcommand(commandTokens: string[]): string | undefined {
  for (let i = 1; i < commandTokens.length; i += 1) {
    const token = commandTokens[i];
    if (token === "--") return undefined;
    if (token.startsWith("-")) {
      if (!token.includes("=") && GIT_GLOBAL_OPTIONS_WITH_VALUE.has(token)) {
        i += 1;
      }
      continue;
    }
    return token;
  }
  return undefined;
}

function shellInterpreterInlineScript(
  command: string,
  commandTokens: string[],
): { found: true; script: string } | { found: false } {
  if (command === "powershell" || command === "pwsh") {
    for (let i = 1; i < commandTokens.length; i += 1) {
      const lower = commandTokens[i].toLowerCase();
      if (lower === "--" || (!lower.startsWith("-") && !lower.startsWith("/"))) break;
      if (
        lower === "-c" ||
        lower === "-cmd" ||
        lower === "-command" ||
        lower === "/c" ||
        lower === "/command"
      ) {
        return { found: true, script: commandTokens.slice(i + 1).join(" ") };
      }
      if (lower.startsWith("-command=") || lower.startsWith("-cmd=")) {
        const inline = commandTokens[i].slice(commandTokens[i].indexOf("=") + 1);
        const rest = commandTokens.slice(i + 1);
        return { found: true, script: rest.length > 0 ? [inline, ...rest].join(" ") : inline };
      }
      if (lower === "-f" || lower === "-file") {
        return { found: false };
      }
      if (!lower.includes("=") && POWERSHELL_OPTIONS_WITH_VALUE.has(lower)) {
        i += 1;
      }
    }
    return { found: false };
  }

  for (let i = 1; i < commandTokens.length; i += 1) {
    const flag = commandTokens[i];
    if (flag === "--" || (!flag.startsWith("-") && !flag.startsWith("+"))) break;
    if (flag === "-o" || flag === "+o") {
      i += 1;
      continue;
    }
    if (flag === "--command") {
      return { found: true, script: commandTokens[i + 1] ?? "" };
    }
    if (flag.startsWith("--command=")) {
      return { found: true, script: flag.slice("--command=".length) };
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag)) {
      return { found: true, script: commandTokens[i + 1] ?? "" };
    }
  }
  return { found: false };
}

function scanQuotedJsString(
  text: string,
  startQuoteIndex: number,
): { value: string; endIndex: number } | undefined {
  const quote = text[startQuoteIndex];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  let value = "";
  for (let i = startQuoteIndex + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === undefined) break;
      if (next === "n") value += "\n";
      else if (next === "r") value += "\r";
      else if (next === "t") value += "\t";
      else value += next;
      i += 1;
      continue;
    }
    if (ch === quote) {
      return { value, endIndex: i + 1 };
    }
    value += ch;
  }
  return undefined;
}

function skipJsStringOrComment(text: string, index: number): number | undefined {
  const ch = text[index];
  if (ch === '"' || ch === "'" || ch === "`") {
    const str = scanQuotedJsString(text, index);
    return str ? str.endIndex : text.length;
  }
  if (ch === "/" && text[index + 1] === "/") {
    const nl = text.indexOf("\n", index + 2);
    return nl >= 0 ? nl + 1 : text.length;
  }
  if (ch === "/" && text[index + 1] === "*") {
    const close = text.indexOf("*/", index + 2);
    return close >= 0 ? close + 2 : text.length;
  }
  return undefined;
}

function extractCommandFromObjectLiteral(
  text: string,
  openBraceIndex: number,
): { command?: string; endIndex: number } {
  let depth = 1;
  let i = openBraceIndex + 1;
  let expectKey = true;
  let command: string | undefined;

  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (depth === 1) {
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === ",") {
        expectKey = true;
        i += 1;
        continue;
      }
      if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        i = skipJsStringOrComment(text, i) ?? i + 1;
        continue;
      }
      if (expectKey && ch !== "}") {
        let key: string | undefined;
        let keyEnd = i;
        if (ch === '"' || ch === "'") {
          const quotedKey = scanQuotedJsString(text, i);
          if (quotedKey) {
            key = quotedKey.value;
            keyEnd = quotedKey.endIndex;
          }
        } else if (/[A-Za-z_$]/.test(ch)) {
          const identMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(i));
          if (identMatch) {
            key = identMatch[0];
            keyEnd = i + key.length;
          }
        }
        if (key !== undefined) {
          let afterKey = keyEnd;
          while (afterKey < text.length && /\s/.test(text[afterKey])) afterKey += 1;
          if (text[afterKey] === ":") {
            let valueStart = afterKey + 1;
            while (valueStart < text.length && /\s/.test(text[valueStart])) valueStart += 1;
            if (key === "cmd" || key === "command") {
              const strVal = scanQuotedJsString(text, valueStart);
              if (strVal) {
                command = strVal.value;
                i = strVal.endIndex;
                expectKey = false;
                continue;
              }
            }
          }
        }
        expectKey = false;
      }
    }

    const skipped = skipJsStringOrComment(text, i);
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === ")" || ch === "]") {
      depth -= 1;
    }
    i += 1;
  }

  return { command, endIndex: i };
}

function nestedCodeModeCommands(text: string): string[] {
  const commands: string[] = [];
  for (let i = 0; i < text.length;) {
    const skipped = skipJsStringOrComment(text, i);
    if (skipped !== undefined) {
      i = skipped;
      continue;
    }
    const prev = i > 0 ? text[i - 1] : "";
    if (!/[A-Za-z0-9_$.]/.test(prev)) {
      const match = CODE_MODE_CALL_RE.exec(text.slice(i));
      if (match) {
        const braceIndex = i + match[0].length - 1;
        const { command, endIndex } = extractCommandFromObjectLiteral(text, braceIndex);
        if (command) commands.push(command);
        i = endIndex;
        continue;
      }
    }
    i += 1;
  }
  return commands;
}

function skillsFromTokens(tokens: string[], rawSegment: string): string[] {
  const commandTokens = unwrapShellTokens(tokens);
  if (commandTokens.length === 0) return [];
  // Codex sometimes records a bare script path (no interpreter). That is an
  // execution, unlike a path passed to a command that only stages it.
  if (commandTokens.length === 1) {
    return isSkillPathToken(commandTokens[0])
      ? collect(commandTokens[0], [SKILL_DOC, SKILL_SCRIPT])
      : [];
  }

  const command = normalizedCommandName(commandTokens[0]);
  if (command === "git") {
    const subcommand = gitSubcommand(commandTokens);
    if (subcommand !== undefined && GIT_READ_SUBCOMMANDS.has(subcommand)) {
      return collect(rawSegment, [SKILL_DOC, SKILL_SCRIPT]);
    }
    return [];
  }
  if (SHELL_INTERPRETERS.has(command)) {
    const inline = shellInterpreterInlineScript(command, commandTokens);
    if (inline.found) {
      return skillsFromShellText(inline.script);
    }
    return collect(rawSegment, [SKILL_DOC, SKILL_SCRIPT]);
  }
  return SKILL_READ_COMMANDS.has(command) ? collect(rawSegment, [SKILL_DOC, SKILL_SCRIPT]) : [];
}

function skillsFromShellText(text: string): string[] {
  const names: string[] = [];
  for (const segment of shellSegments(text)) {
    for (const name of skillsFromTokens(tokenizeShell(segment), segment)) {
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

function uniqueNames(groups: string[][]): string[] {
  const names: string[] = [];
  for (const group of groups) {
    for (const name of group) {
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

/** Skills a tool call picked up by reading a `SKILL.md` or running a skill script. */
export function skillsForToolCall(tc: ToolCall): string[] {
  const input = skillAccessInput(tc);
  if (!input) return [];
  if (input.kind === "argv") {
    const raw = input.argv.join(" ");
    if (tc.name === "read_mcp_resource") return collect(raw, [SKILL_DOC, SKILL_SCRIPT]);
    return skillsFromTokens(input.argv, raw);
  }
  const { text } = input;
  if (!text) return [];
  if (tc.name === "read_mcp_resource") return collect(text, [SKILL_DOC, SKILL_SCRIPT]);

  // Code-mode calls carry a nested `exec_command({cmd: "..."})`; classify the
  // nested command instead of trusting the surrounding program text.
  const nestedCommands = nestedCodeModeCommands(text);
  if (nestedCommands.length > 0) {
    return uniqueNames(nestedCommands.map(skillsFromShellText));
  }
  return skillsFromShellText(text);
}

/** Skills explicitly invoked with the prompt, from Codex's injected `<skill>` fragments. */
export function skillsForPrompt(text: string): string[] {
  return text.includes("<skill>") ? collect(text, [SKILL_PROMPT_FRAGMENT]) : [];
}

/** Configured tags plus one `skill:<name>` per skill the turn used. */
export function traceTags(config: Pick<Config, "tags" | "skill_tags">, turn: Turn): string[] {
  const tags = [...(config.tags ?? [])];
  if (!config.skill_tags) return tags;

  const names = [...turn.promptSkills];
  for (const step of turn.steps) {
    for (const tc of step.toolCalls) {
      for (const name of skillsForToolCall(tc)) {
        if (!names.includes(name)) names.push(name);
      }
    }
  }
  for (const name of names) {
    const tag = `skill:${name}`;
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}
