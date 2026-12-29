# Secrets

The only secret the harness keeps is the 1Password service-account token. It lives in the OS secret store under the item `studio-op-service-account`: macOS Keychain (`security`) or libsecret on Linux and WSL2 (`secret-tool`, package `libsecret-tools`). Every other secret is read from 1Password at the moment it is needed.

- `studio secrets status` shows the backend (`STUDIO_SECRETS`), the vault, whether the token is present and whether `op whoami` accepts it. It prints no secret values.
- `studio secrets get NAME` prints one secret for command substitution. With `1password-service-account` it runs `op read "op://<STUDIO_OP_VAULT>/NAME/credential"` with the token set only in that child process. With `keychain` it reads `studio-NAME` from the OS store. It refuses to print to a terminal unless you pass `--show`.
- `studio secrets run [--only VAR[,VAR...]] -- COMMAND...` starts the command with the secrets in `config/secrets.map` (`ENV_VAR=secret-name`) as environment variables. Values are never written to disk or put in argv. The command does not start if any secret cannot be read. With `--only`, only the named variables are read and passed; naming one that is not in the map is an error. The channel and the sender use `--only TELEGRAM_BOT_TOKEN`.
- `doctor` warns when the token is missing and fails when `op` rejects it.

`STUDIO_OS=macos|linux` overrides OS detection (used by tests).
