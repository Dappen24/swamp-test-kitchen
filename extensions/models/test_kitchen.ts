/**
 * @dappen/test-kitchen: look at and drive Test Kitchen instances for one
 * cookbook folder.
 *
 * Reads `kitchen list --json` and the `.kitchen/<instance>.yml` state files,
 * runs converge, verify, destroy and test on chosen instances, and returns the
 * log tail when something fails. Needs the `kitchen` CLI (Test Kitchen, Cinc
 * Workstation or Chef Workstation) on PATH.
 *
 * @module
 */

import { z } from "npm:zod@4.4.3";
import { parse as parseYaml } from "jsr:@std/yaml@1.0.5";

const GlobalArgs = z.object({
  cookbookDir: z.string().min(1).describe(
    "Folder that holds kitchen.yml (the cookbook root)",
  ),
  kitchenBinary: z.string().default("kitchen").describe(
    "Path to the kitchen command",
  ),
  kitchenYaml: z.string().optional().describe(
    "Config file to use instead of kitchen.yml (sets KITCHEN_YAML)",
  ),
});

/** An instance name or part of one. No leading dash, so it can't be read as a flag. */
const Pattern = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/).describe(
  "Instance name or part of one (Kitchen reads it as a regular expression), e.g. ubuntu-2204 or windows",
);

const Instance = z.object({
  instance: z.string(),
  driver: z.string().nullable(),
  provisioner: z.string().nullable(),
  verifier: z.string().nullable(),
  transport: z.string().nullable(),
  lastAction: z.string().nullable(),
  lastError: z.string().nullable(),
});

interface MethodContext {
  globalArgs: z.infer<typeof GlobalArgs>;
  logger: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warn: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

interface Run {
  success: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

/** Run the kitchen CLI in the cookbook folder. No shell is used. */
async function kitchen(
  context: MethodContext,
  args: string[],
  timeoutSeconds = 120,
): Promise<Run> {
  const g = context.globalArgs;
  const env: Record<string, string> = {};
  if (g.kitchenYaml) env.KITCHEN_YAML = g.kitchenYaml;
  // The kitchen CLI is the interface here.
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(g.kitchenBinary, {
    args,
    cwd: g.cookbookDir,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const finished = child.output();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutSeconds * 1000);
  });
  const result = await Promise.race([finished, timedOut]);
  clearTimeout(timer);
  if (result === null) {
    // Stop kitchen. Its own child processes may keep the pipes open for a
    // while, so don't wait for them.
    try {
      child.kill("SIGTERM");
    } catch (_error) {
      // Already gone.
    }
    finished.catch(() => {});
    throw new Error(
      `kitchen ${args[0]} timed out after ${timeoutSeconds}s and was stopped`,
    );
  }
  return {
    success: result.success,
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** The instances in `kitchen list --json`, in a fixed shape. */
export function parseList(json: string): z.infer<typeof Instance>[] {
  const rows = JSON.parse(json);
  if (!Array.isArray(rows)) {
    throw new Error("kitchen list did not return a list");
  }
  return rows.map((row: Record<string, unknown>) => ({
    instance: String(row.instance),
    driver: text(row.driver),
    provisioner: text(row.provisioner),
    verifier: text(row.verifier),
    transport: text(row.transport),
    lastAction: text(row.last_action),
    lastError: text(row.last_error),
  }));
}

/** Test totals from InSpec or Cinc Auditor output, or null when none were printed. */
export function parseSummary(
  output: string,
): { successful: number; failures: number; skipped: number } | null {
  const match =
    /Test Summary:\s*(\d+) successful,\s*(\d+) failures?,\s*(\d+) skipped/i
      .exec(output);
  return match
    ? {
      successful: Number(match[1]),
      failures: Number(match[2]),
      skipped: Number(match[3]),
    }
    : null;
}

/** What the state file says about reaching an instance. Never the password. */
export function parseState(yaml: string): {
  hostname: string | null;
  username: string | null;
  port: number | null;
  sshKey: string | null;
  serverId: string | null;
  passwordInState: boolean;
} {
  const state = (parseYaml(yaml) ?? {}) as Record<string, unknown>;
  return {
    hostname: text(state.hostname),
    username: text(state.username),
    port: typeof state.port === "number" ? state.port : null,
    sshKey: text(state.ssh_key),
    serverId: text(state.server_id),
    passwordInState: typeof state.password === "string" &&
      state.password !== "",
  };
}

/** The last `count` lines of a log. */
export function tail(log: string, count: number): string {
  return log.split("\n").slice(-count - 1).join("\n").trimEnd();
}

/** Check a name is a real instance and not a path. */
function safeName(name: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) {
    throw new Error(`Not an instance name: ${name}`);
  }
  return name;
}

async function listInstances(context: MethodContext) {
  const run = await kitchen(context, ["list", "--json"]);
  if (!run.success) {
    throw new Error(
      `kitchen list failed (exit ${run.code}): ${run.stderr.trim()}`,
    );
  }
  return parseList(run.stdout);
}

/** Look at and drive Test Kitchen instances. */
export const model = {
  type: "@dappen/test-kitchen",
  version: "2026.12.28.1",
  globalArguments: GlobalArgs,
  resources: {
    "instances": {
      description: "The instances in a cookbook and where each one stands",
      schema: z.object({
        cookbookDir: z.string(),
        instances: z.array(Instance),
        fetchedAt: z.string(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    "connection": {
      description:
        "How to reach one created instance (no password or key contents)",
      schema: z.object({
        instance: z.string(),
        transport: z.string().nullable(),
        hostname: z.string().nullable(),
        username: z.string().nullable(),
        port: z.number().nullable(),
        sshKey: z.string().nullable(),
        serverId: z.string().nullable(),
        passwordInState: z.boolean(),
        command: z.string().nullable(),
        fetchedAt: z.string(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
    "run_result": {
      description: "The outcome of a converge, verify, destroy or test run",
      schema: z.object({
        action: z.string(),
        pattern: z.string(),
        success: z.boolean(),
        exitCode: z.number(),
        tests: z.object({
          successful: z.number(),
          failures: z.number(),
          skipped: z.number(),
        }).nullable(),
        instances: z.array(Instance),
        seconds: z.number(),
        ranAt: z.string(),
      }),
      lifetime: "30d",
      garbageCollection: 20,
    },
    "log_tail": {
      description: "The end of an instance's Kitchen log",
      schema: z.object({
        instance: z.string(),
        lines: z.number(),
        text: z.string(),
        fetchedAt: z.string(),
      }),
      lifetime: "7d",
      garbageCollection: 5,
      sensitiveOutput: true,
    },
  },
  methods: {
    list: {
      description: "List the cookbook's instances and their last action",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        context.logger.info("Listing instances in {dir}", {
          dir: context.globalArgs.cookbookDir,
        });
        const instances = await listInstances(context);
        context.logger.info("Found {count} instances", {
          count: instances.length,
        });
        const handle = await context.writeResource("instances", "instances", {
          cookbookDir: context.globalArgs.cookbookDir,
          instances,
          fetchedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
    connection: {
      description:
        "Show how to log in to a created instance: host, user, port and key path",
      arguments: z.object({
        instance: z.string().describe("Exact instance name, from list"),
      }),
      execute: async (args: { instance: string }, context: MethodContext) => {
        const name = safeName(args.instance);
        const known = (await listInstances(context)).find((i) =>
          i.instance === name
        );
        if (!known) throw new Error(`No instance named ${name}`);
        let yaml: string;
        try {
          yaml = await Deno.readTextFile(
            `${context.globalArgs.cookbookDir}/.kitchen/${name}.yml`,
          );
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) {
            throw new Error(
              `${name} has no state file. Create it first (run with action create or converge).`,
            );
          }
          throw error;
        }
        const state = parseState(yaml);
        if (!state.hostname) {
          throw new Error(`${name} has no hostname yet. Is it created?`);
        }
        const windows = /winrm/i.test(known.transport ?? "");
        const command = windows
          ? null
          : `ssh ${state.username ?? "<user>"}@${state.hostname}${
            state.port ? ` -p ${state.port}` : ""
          }${state.sshKey ? ` -i ${state.sshKey}` : ""}`;
        const handle = await context.writeResource("connection", name, {
          instance: name,
          transport: known.transport,
          ...state,
          command,
          fetchedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
    run: {
      description:
        "Run create, converge, verify, destroy or test on the instances that match a pattern",
      arguments: z.object({
        action: z.enum(["create", "converge", "verify", "destroy", "test"]),
        pattern: Pattern,
        concurrency: z.number().int().min(1).max(10).default(1).describe(
          "How many instances to run at once",
        ),
        destroy: z.enum(["passing", "always", "never"]).optional().describe(
          "For action test: when to destroy afterwards (default: passing)",
        ),
        timeoutSeconds: z.number().int().min(1).default(3600).describe(
          "Stop the run after this many seconds",
        ),
      }),
      execute: async (
        args: {
          action: string;
          pattern: string;
          concurrency: number;
          destroy?: string;
          timeoutSeconds: number;
        },
        context: MethodContext,
      ) => {
        if (args.destroy && args.action !== "test") {
          throw new Error("destroy only applies to action test");
        }
        const cli = [
          args.action,
          args.pattern,
          "--concurrency",
          String(args.concurrency),
        ];
        if (args.destroy) cli.push(`--destroy=${args.destroy}`);
        context.logger.info("Running kitchen {action} on {pattern}", {
          action: args.action,
          pattern: args.pattern,
        });
        const started = Date.now();
        const run = await kitchen(context, cli, args.timeoutSeconds);
        const seconds = Math.round((Date.now() - started) / 1000);
        const instances = (await listInstances(context)).filter((i) =>
          args.pattern === "all" || new RegExp(args.pattern).test(i.instance)
        );
        context.logger.info("Finished {action} in {seconds}s, exit {code}", {
          action: args.action,
          seconds,
          code: run.code,
        });
        const handle = await context.writeResource(
          "run_result",
          `${args.action}_${args.pattern.replace(/[^A-Za-z0-9.-]/g, "_")}`,
          {
            action: args.action,
            pattern: args.pattern,
            success: run.success,
            exitCode: run.code,
            tests: parseSummary(run.stdout + run.stderr),
            instances,
            seconds,
            ranAt: new Date().toISOString(),
          },
        );
        if (!run.success) {
          throw new Error(
            `kitchen ${args.action} failed (exit ${run.code}). Run the logs method for the details.`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
    logs: {
      description:
        "Show the end of an instance's Kitchen log, to see why a run failed",
      arguments: z.object({
        instance: z.string().describe("Exact instance name, from list"),
        lines: z.number().int().min(1).max(2000).default(80),
      }),
      execute: async (
        args: { instance: string; lines: number },
        context: MethodContext,
      ) => {
        const name = safeName(args.instance);
        let log: string;
        try {
          log = await Deno.readTextFile(
            `${context.globalArgs.cookbookDir}/.kitchen/logs/${name}.log`,
          );
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) {
            throw new Error(`No log for ${name} yet`);
          }
          throw error;
        }
        const handle = await context.writeResource("log_tail", name, {
          instance: name,
          lines: args.lines,
          text: tail(log, args.lines),
          fetchedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
