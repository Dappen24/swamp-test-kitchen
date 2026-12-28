import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import {
  model,
  parseList,
  parseState,
  parseSummary,
  tail,
} from "./test_kitchen.ts";

const LIST = JSON.stringify([
  {
    instance: "ubuntu-2204",
    driver: "Ec2",
    provisioner: "ChefZero",
    verifier: "Inspec",
    transport: "Ssh",
    last_action: "converge",
    last_error: null,
  },
  {
    instance: "windows-2019",
    driver: "Ec2",
    provisioner: "ChefZero",
    verifier: "Inspec",
    transport: "Winrm",
    last_action: null,
    last_error: null,
  },
]);

/** A cookbook folder with a fake `kitchen` that prints LIST and logs its arguments. */
async function fakeCookbook(exitCode = 0, extraOutput = "") {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/.kitchen/logs`, { recursive: true });
  const bin = `${dir}/kitchen`;
  await Deno.writeTextFile(
    bin,
    `#!/bin/sh
echo "$@" >> "${dir}/calls.txt"
if [ "$1" = "list" ]; then cat <<'JSON'
${LIST}
JSON
exit 0; fi
echo '${extraOutput}'
exit ${exitCode}
`,
  );
  await Deno.chmod(bin, 0o755);
  return { dir, bin };
}

function ctx(
  dir: string,
  bin: string,
  written: Record<string, unknown>[] = [],
) {
  return {
    globalArgs: { cookbookDir: dir, kitchenBinary: bin },
    logger: { info: () => {}, warn: () => {} },
    writeResource: (
      spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      written.push({ spec, name, ...data });
      return Promise.resolve({ name });
    },
  };
}

Deno.test("parseList keeps the fields we use", () => {
  const rows = parseList(LIST);
  assertEquals(rows[0].lastAction, "converge");
  assertEquals(rows[1].transport, "Winrm");
});

Deno.test("parseList rejects something that is not a list", () => {
  try {
    parseList("{}");
    throw new Error("should have thrown");
  } catch (e) {
    assertStringIncludes(String(e), "did not return a list");
  }
});

Deno.test("parseSummary reads InSpec totals", () => {
  assertEquals(
    parseSummary(
      "Profile Summary: 1 successful\nTest Summary: 12 successful, 2 failures, 1 skipped",
    ),
    { successful: 12, failures: 2, skipped: 1 },
  );
  assertEquals(parseSummary("nothing here"), null);
});

Deno.test("parseState never returns the password", () => {
  const state = parseState(
    "hostname: 192.0.2.10\nusername: ubuntu\nssh_key: /k.pem\nserver_id: i-1\npassword: hunter2\n",
  );
  assertEquals(state.passwordInState, true);
  assertEquals(JSON.stringify(state).includes("hunter2"), false);
  assertEquals(state.hostname, "192.0.2.10");
});

Deno.test("tail returns the last lines", () => {
  assertEquals(tail("a\nb\nc\nd\n", 2), "c\nd");
});

Deno.test("list saves the instances", async () => {
  const { dir, bin } = await fakeCookbook();
  const written: Record<string, unknown>[] = [];
  try {
    await model.methods.list.execute({}, ctx(dir, bin, written));
    assertEquals((written[0].instances as unknown[]).length, 2);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("connection builds an ssh command from the state file", async () => {
  const { dir, bin } = await fakeCookbook();
  await Deno.writeTextFile(
    `${dir}/.kitchen/ubuntu-2204.yml`,
    "hostname: 192.0.2.10\nusername: ubuntu\nssh_key: /tmp/k.pem\nserver_id: i-1\n",
  );
  const written: Record<string, unknown>[] = [];
  try {
    await model.methods.connection.execute(
      { instance: "ubuntu-2204" },
      ctx(dir, bin, written),
    );
    assertEquals(written[0].command, "ssh ubuntu@192.0.2.10 -i /tmp/k.pem");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("connection gives no ssh command for a Windows instance", async () => {
  const { dir, bin } = await fakeCookbook();
  await Deno.writeTextFile(
    `${dir}/.kitchen/windows-2019.yml`,
    "hostname: 192.0.2.11\nusername: Administrator\npassword: secret\n",
  );
  const written: Record<string, unknown>[] = [];
  try {
    await model.methods.connection.execute(
      { instance: "windows-2019" },
      ctx(dir, bin, written),
    );
    assertEquals(written[0].command, null);
    assertEquals(written[0].passwordInState, true);
    assertEquals(JSON.stringify(written[0]).includes("secret"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("connection fails clearly for an instance with no state", async () => {
  const { dir, bin } = await fakeCookbook();
  try {
    await assertRejects(
      () =>
        model.methods.connection.execute(
          { instance: "ubuntu-2204" },
          ctx(dir, bin),
        ),
      Error,
      "no state file",
    );
    await assertRejects(
      () =>
        model.methods.connection.execute({ instance: "../etc" }, ctx(dir, bin)),
      Error,
      "Not an instance name",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("run passes the action, pattern and concurrency to kitchen", async () => {
  const { dir, bin } = await fakeCookbook(
    0,
    "Test Summary: 3 successful, 0 failures, 0 skipped",
  );
  const written: Record<string, unknown>[] = [];
  try {
    await model.methods.run.execute(
      {
        action: "verify",
        pattern: "ubuntu",
        concurrency: 2,
        timeoutSeconds: 60,
      },
      ctx(dir, bin, written),
    );
    assertStringIncludes(
      await Deno.readTextFile(`${dir}/calls.txt`),
      "verify ubuntu --concurrency 2",
    );
    assertEquals(written[0].success, true);
    assertEquals((written[0].tests as { successful: number }).successful, 3);
    assertEquals((written[0].instances as unknown[]).length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("run throws when kitchen fails, and points at logs", async () => {
  const { dir, bin } = await fakeCookbook(1);
  try {
    await assertRejects(
      () =>
        model.methods.run.execute(
          {
            action: "converge",
            pattern: "ubuntu",
            concurrency: 1,
            timeoutSeconds: 60,
          },
          ctx(dir, bin),
        ),
      Error,
      "logs method",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("run rejects destroy for a non-test action and flag-like patterns", async () => {
  const { dir, bin } = await fakeCookbook();
  try {
    await assertRejects(
      () =>
        model.methods.run.execute(
          {
            action: "converge",
            pattern: "ubuntu",
            concurrency: 1,
            destroy: "never",
            timeoutSeconds: 60,
          },
          ctx(dir, bin),
        ),
      Error,
      "only applies to action test",
    );
    // The Pattern schema is what blocks a leading dash.
    assertEquals(
      model.methods.run.arguments.safeParse({
        action: "converge",
        pattern: "--help",
      }).success,
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("logs returns the end of the log", async () => {
  const { dir, bin } = await fakeCookbook();
  await Deno.writeTextFile(
    `${dir}/.kitchen/logs/ubuntu-2204.log`,
    "one\ntwo\nthree\n",
  );
  const written: Record<string, unknown>[] = [];
  try {
    await model.methods.logs.execute(
      { instance: "ubuntu-2204", lines: 2 },
      ctx(dir, bin, written),
    );
    assertEquals(written[0].text, "two\nthree");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("run stops and says so when kitchen runs too long", async () => {
  const { dir } = await fakeCookbook();
  const slow = `${dir}/slow`;
  await Deno.writeTextFile(slow, "#!/bin/sh\nsleep 5\n");
  await Deno.chmod(slow, 0o755);
  try {
    await assertRejects(
      () =>
        model.methods.run.execute(
          {
            action: "converge",
            pattern: "ubuntu",
            concurrency: 1,
            timeoutSeconds: 1,
          },
          ctx(dir, slow),
        ),
      Error,
      "timed out after 1s",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
