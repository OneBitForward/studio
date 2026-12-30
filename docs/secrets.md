# Secrets

The only secret the harness keeps itself is the 1Password service-account token. It lives in the OS secret store under the item `studio-op-service-account`: macOS Keychain (`security`) or libsecret on Linux and WSL2 (`secret-tool`, package `libsecret-tools`). Every other secret is read from 1Password at the moment it is needed.

- `studio secrets status` shows the backend (`STUDIO_SECRETS`), the vault, whether the token is present and whether `op whoami` accepts it. It prints no secret values.
- `studio secrets get NAME` prints one secret for command substitution. With `1password-service-account` it runs `op read "op://<STUDIO_OP_VAULT>/NAME/credential"` with the token set only in that child process. With `keychain` it reads `studio-NAME` from the OS store. It refuses to print to a terminal unless you pass `--show`.
- `studio secrets run [--only VAR[,VAR...]] -- COMMAND...` starts the command with the secrets in `config/secrets.map` (`ENV_VAR=secret-name`) as environment variables. Values are never written to disk or put in argv. The command does not start if any secret cannot be read. With `--only`, only the named variables are read and passed; naming one that is not in the map is an error. The channel and the sender use `--only TELEGRAM_BOT_TOKEN`.
- `doctor` warns when the token is missing and fails when `op` rejects it.

## Named secrets the harness reads

| Secret name | Used by | How it is passed |
| --- | --- | --- |
| `telegram-bot-token` | the Telegram channel and the sender | `studio secrets run --only TELEGRAM_BOT_TOKEN` (in `config/secrets.map`) |
| `github-admin-read` (optional) | `studio repo check` only | piped to the check's stdin; not in `config/secrets.map`, so `studio secrets run` never hands it to a command |

Each is an item with that exact name and a `credential` field in the `STUDIO_OP_VAULT` vault (keychain backend: `studio-<name>` in the OS secret store). `github-admin-read` is a fine-grained GitHub token with only Administration: Read-only on the managed repositories; how to create, store and renew it is in [repo-health.md](repo-health.md#the-read-only-github-token). `doctor` shows whether it is stored and, from the last repository check, whether GitHub accepts it and when it expires.

`STUDIO_OS=macos|linux` overrides OS detection (used by tests).
