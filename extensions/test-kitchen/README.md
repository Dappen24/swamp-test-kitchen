# @dappen/test-kitchen

Look at and drive [Test Kitchen](https://kitchen.ci/) instances for one cookbook
folder. It wraps the `kitchen` command and reads the `.kitchen/` state files.

## Methods

| Method       | What it does                                                                 |
| ------------ | ---------------------------------------------------------------------------- |
| `list`       | Instances in the cookbook, their driver, and the last action or error        |
| `connection` | Host, user, port and key path for a created instance, plus an `ssh` command  |
| `run`        | `create`, `converge`, `verify`, `destroy` or `test` on the instances matching a pattern. Saves the exit code, InSpec totals and each instance's state |
| `logs`       | The end of an instance's Kitchen log, to see why a run failed                |

`connection` never returns a password or key contents. For Windows instances it
says whether a password is stored in the state file (`passwordInState`) and
gives no `ssh` command. Read the password with `kitchen login` or your own tool.

Log tails can contain anything the run printed, so they are saved as sensitive
output.

## Setup

Needs the `kitchen` command (Test Kitchen, Cinc Workstation or Chef
Workstation) on PATH.

```bash
swamp behavior create @dappen/test-kitchen my-cookbook \
  --global-arg cookbookDir=/path/to/cookbook
```

Optional: `kitchenBinary` (path to `kitchen`) and `kitchenYaml` (a config file
other than `kitchen.yml`).

## Use

```bash
swamp behavior run my-cookbook list
swamp behavior run my-cookbook run --input action=converge --input pattern=ubuntu
swamp behavior run my-cookbook run --input action=verify --input pattern=ubuntu-2204
swamp behavior run my-cookbook connection --input instance=ubuntu-2204
swamp behavior run my-cookbook logs --input instance=ubuntu-2204 --input lines=120
```

`pattern` is part of an instance name; Kitchen reads it as a regular expression.
`run` with `action=test` also takes `destroy` (`passing`, `always` or `never`).
When Kitchen exits with an error, `run` still saves the result, then fails with
a pointer to `logs`.

Cloud drivers (such as EC2) need their usual credentials in your environment.
