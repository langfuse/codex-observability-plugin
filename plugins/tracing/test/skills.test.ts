import { describe, expect, it } from "vitest";

import { skillsForPrompt, skillsForToolCall, traceTags } from "../src/skills.js";
import type { ToolCall, Turn } from "../src/types.js";

const HOME = "/Users/dev/.codex";

function toolCall(name: string, args: unknown): ToolCall {
  return { callId: `call-${name}`, name, args, startTime: 0, endTime: 1 };
}

function exec(cmd: string): ToolCall {
  return toolCall("exec_command", {
    cmd,
    workdir: "/repo",
    max_output_tokens: 10_000,
  });
}

function turnWith(toolCalls: ToolCall[], promptSkills: string[] = []): Turn {
  return {
    startTime: 0,
    endTime: 1,
    steps: [{ startTime: 0, endTime: 1, toolCalls }],
    subagentThreadIds: [],
    subagentSpawnCallIds: {},
    promptSkills,
    userImages: [],
    toolDefinitions: [],
    completed: true,
    aborted: false,
  };
}

describe("skillsForToolCall", () => {
  it("detects a SKILL.md read, a skill script, and the real argument shapes", () => {
    expect(skillsForToolCall(exec(`cat ${HOME}/skills/bug-mentor/SKILL.md`))).toEqual([
      "bug-mentor",
    ]);
    expect(
      skillsForToolCall(exec(`node ${HOME}/skills/.system/openai-docs/scripts/fetch.mjs`)),
    ).toEqual(["openai-docs"]);
    expect(
      skillsForToolCall(
        toolCall("local_shell", {
          command: ["sed", "-n", "1,200p", ".agents/skills/security-review/SKILL.md"],
        }),
      ),
    ).toEqual(["security-review"]);
    expect(
      skillsForToolCall(
        toolCall(
          "exec",
          `const r = await tools.exec_command({cmd:"cat ${HOME}/skills/pdf/SKILL.md"});`,
        ),
      ),
    ).toEqual(["pdf"]);
    expect(
      skillsForToolCall(
        toolCall("read_mcp_resource", {
          server: "codex_apps",
          uri: "skill://plugin_connector_68df038e/figma-use/SKILL.md",
        }),
      ),
    ).toEqual(["figma-use"]);
  });

  it("ignores searches, unrelated source paths, and non-command tools", () => {
    expect(skillsForToolCall(exec("find .agents -type f -name 'SKILL.md'"))).toEqual([]);
    expect(
      skillsForToolCall(exec('rg -n "createSkill" web/src/features/skills/generated/')),
    ).toEqual([]);
    expect(
      skillsForToolCall(toolCall("apply_patch", "*** Add File: .agents/skills/new/SKILL.md")),
    ).toEqual([]);
    expect(
      skillsForToolCall(
        toolCall("exec_command", {
          cmd: "ls",
          justification: "following .agents/skills/git-workflow/SKILL.md",
        }),
      ),
    ).toEqual([]);
  });

  it("ignores skill paths that a command only stages, copies, or prints", () => {
    expect(skillsForToolCall(exec("git add -- .agents/skills/not-loaded/SKILL.md"))).toEqual([]);
    expect(
      skillsForToolCall(exec("git add -- .agents/skills/not-loaded/scripts/check.py")),
    ).toEqual([]);
    expect(skillsForToolCall(exec("git status -- .agents/skills/not-loaded/SKILL.md"))).toEqual([]);
    expect(
      skillsForToolCall(exec("cp .agents/skills/not-loaded/SKILL.md /tmp/not-loaded.md")),
    ).toEqual([]);
    expect(skillsForToolCall(exec("echo .agents/skills/not-loaded/SKILL.md"))).toEqual([]);
  });

  it("keeps reads behind wrappers, shell -c, and git read subcommands", () => {
    expect(
      skillsForToolCall(exec("sudo -u root cat .agents/skills/security-review/SKILL.md")),
    ).toEqual(["security-review"]);
    expect(
      skillsForToolCall(exec("env FOO=1 cat .agents/skills/security-review/SKILL.md")),
    ).toEqual(["security-review"]);
    expect(
      skillsForToolCall(exec('bash -c "cat .agents/skills/security-review/SKILL.md"')),
    ).toEqual(["security-review"]);
    expect(skillsForToolCall(exec('bash -c "git add .agents/skills/not-loaded/SKILL.md"'))).toEqual(
      [],
    );
    expect(
      skillsForToolCall(exec("git show HEAD:.agents/skills/security-review/SKILL.md")),
    ).toEqual(["security-review"]);
  });

  it("classifies nested code-mode commands instead of the surrounding program", () => {
    expect(
      skillsForToolCall(
        toolCall(
          "exec",
          'await tools.exec_command({cmd:"git add .agents/skills/not-loaded/SKILL.md"});',
        ),
      ),
    ).toEqual([]);
    expect(
      skillsForToolCall(
        toolCall(
          "exec",
          'await tools.exec_command({cmd:"cat .agents/skills/security-review/SKILL.md"});',
        ),
      ),
    ).toEqual(["security-review"]);
  });

  it("handles quoted operators, git global options, clustered/pwsh flags, per-wrapper options, and unquoted code-mode calls", () => {
    // Quoted operators inside arguments or -c scripts must not split into fake segments.
    expect(skillsForToolCall(exec('rg "foo|bar" .agents/skills/security-review/SKILL.md'))).toEqual(
      ["security-review"],
    );
    expect(skillsForToolCall(exec('echo "ok; cat .agents/skills/not-loaded/SKILL.md"'))).toEqual(
      [],
    );
    expect(
      skillsForToolCall(
        exec('bash -c "cat .agents/skills/alpha/SKILL.md && git add .agents/skills/beta/SKILL.md"'),
      ),
    ).toEqual(["alpha"]);

    // Git global flags with separate arguments must not hide read or non-read subcommands.
    expect(
      skillsForToolCall(exec("git -C /repo show HEAD:.agents/skills/security-review/SKILL.md")),
    ).toEqual(["security-review"]);
    expect(
      skillsForToolCall(
        exec("git -c color.ui=false --no-pager diff -- .agents/skills/security-review/SKILL.md"),
      ),
    ).toEqual(["security-review"]);
    expect(skillsForToolCall(exec("git -C /repo add .agents/skills/not-loaded/SKILL.md"))).toEqual(
      [],
    );

    // Clustered POSIX shell flags (-lc) and PowerShell -Command must inspect the inline script.
    expect(
      skillsForToolCall(exec('bash -lc "git add .agents/skills/not-loaded/SKILL.md"')),
    ).toEqual([]);
    expect(
      skillsForToolCall(exec('bash -lc "cat .agents/skills/security-review/SKILL.md"')),
    ).toEqual(["security-review"]);
    expect(
      skillsForToolCall(
        exec('pwsh -NoProfile -Command "git add .agents/skills/not-loaded/SKILL.md"'),
      ),
    ).toEqual([]);
    expect(
      skillsForToolCall(
        exec(
          'powershell -ExecutionPolicy Bypass -Command "cat .agents/skills/security-review/SKILL.md"',
        ),
      ),
    ).toEqual(["security-review"]);
    expect(
      skillsForToolCall(
        toolCall("local_shell", {
          command: [
            "bash",
            "-lc",
            "cat .agents/skills/alpha/SKILL.md && git add .agents/skills/beta/SKILL.md",
          ],
        }),
      ),
    ).toEqual(["alpha"]);

    // Per-wrapper value flags: -n on sudo takes no value, -p on time takes no value, -C on env takes a value.
    expect(skillsForToolCall(exec("sudo -n cat .agents/skills/security-review/SKILL.md"))).toEqual([
      "security-review",
    ]);
    expect(skillsForToolCall(exec("time -p cat .agents/skills/security-review/SKILL.md"))).toEqual([
      "security-review",
    ]);
    expect(
      skillsForToolCall(exec("env -C /tmp cat .agents/skills/security-review/SKILL.md")),
    ).toEqual(["security-review"]);
    expect(
      skillsForToolCall(exec("stdbuf -o L cat .agents/skills/security-review/SKILL.md")),
    ).toEqual(["security-review"]);

    // Quoted or non-cmd keys must not hijack classification of the real command.
    expect(
      skillsForToolCall(
        exec(
          `cat .agents/skills/real/SKILL.md && echo '{"cmd":"cat .agents/skills/fake/SKILL.md"}'`,
        ),
      ),
    ).toEqual(["real"]);
    expect(
      skillsForToolCall(
        toolCall(
          "exec",
          'await tools.exec_command({subcommand:"cat .agents/skills/fake/SKILL.md"});',
        ),
      ),
    ).toEqual([]);
  });
});

describe("skillsForPrompt", () => {
  it("reads the name out of Codex's injected skill fragment", () => {
    const injected =
      "<skill>\n<name>bug-mentor</name>\n<path>/Users/dev/.codex/skills/bug-mentor/SKILL.md</path>\n---\nname: bug-mentor\n---\n\n# Bug Mentor\n</skill>";
    expect(skillsForPrompt(injected)).toEqual(["bug-mentor"]);
    expect(skillsForPrompt("read .agents/skills/code-review/SKILL.md please")).toEqual([]);
  });
});

describe("traceTags", () => {
  const turn = turnWith(
    [
      exec(`cat ${HOME}/skills/bug-mentor/SKILL.md`),
      exec("ls"),
      exec(".agents/skills/code/scripts/x.py"),
    ],
    ["git-workflow"],
  );

  it("appends explicitly invoked and command-detected skills to the configured tags", () => {
    expect(traceTags({ tags: ["lane:review"], skill_tags: true }, turn)).toEqual([
      "lane:review",
      "skill:git-workflow",
      "skill:bug-mentor",
      "skill:code",
    ]);
  });

  it("leaves the skills out when skill_tags is off", () => {
    expect(traceTags({ tags: ["lane:review"], skill_tags: false }, turn)).toEqual(["lane:review"]);
  });
});
