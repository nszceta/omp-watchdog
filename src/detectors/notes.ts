import { registerWatchdogCommand } from "../commands/watchdog.ts";
import type { Detector } from "../runtime.ts";
import { recordDecision, registerLeadTool } from "../tools/lead-tool.ts";

export const notes: Detector = {
  id: "notes",
  roles: ["lead"],
  start(rt) {
    registerLeadTool(rt.host, rt);
    registerWatchdogCommand(rt.host, rt.ledgerDir, rt);
    rt.onToolResult(({ toolName, isError, details }) => {
      if (
        toolName !== "ask" ||
        isError ||
        !details ||
        typeof details !== "object" ||
        ("timedOut" in details && details.timedOut === true) ||
        !("answers" in details) ||
        !Array.isArray(details.answers)
      )
        return;
      const choices: string[] = [];
      for (const field of details.answers) {
        if (
          field &&
          typeof field.question === "string" &&
          typeof field.answer === "string" &&
          field.answer !== ""
        )
          choices.push(`${field.question}: ${field.answer}`);
      }
      if (choices.length) recordDecision(rt, choices.join("\n"), "ask");
    });
  },
};
