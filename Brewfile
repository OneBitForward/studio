# Machine-level dependencies for OneBit Studio. Applied by `bin/studio bootstrap`.
# Homebrew runs on macOS and Linux (Windows through WSL2). Casks are macOS only.
# claude-code and codex are casks without Linux formulae; `bin/studio` installs them with npm on Linux.
brew "git"
brew "gh"
brew "node"
brew "bun"
brew "tmux"
brew "uv"
brew "ollama"
brew "shellcheck"
brew "jq"
# fonttools (pyftsubset): only for preparing the design system's fonts in the platform repo. Its
# fonts-prepare script accepts exactly the version it pins (see packages/design-system/fonts/README.md);
# nothing at run time or in CI needs it. studio doctor only warns when it is missing.
brew "fonttools"

if OS.mac?
  cask "1password"
  cask "1password-cli"
  cask "claude-code"
  cask "codex"
  cask "cmux"
  cask "google-chrome"
  cask "visual-studio-code"
  cask "tailscale-app"
end
