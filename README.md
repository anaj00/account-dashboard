# Deck

A small, local terminal dashboard for switching between your own Codex and OpenCode logins.

It does not implement OAuth, send telemetry, run in the background, rotate accounts automatically, or print tokens. It simply saves local copies of credentials created by the official CLIs, then makes one chosen copy active when you ask it to.

## What you need

- Node.js 18 or newer on Windows, macOS or Linux
- Codex CLI on PATH. On Windows, use the native executable or the official npm package (`npm install -g @openai/codex`).
- An OpenAI account you are permitted to use with Codex
- Optional: OpenCode, if you want the second dashboard tab

## Install

From the project folder:

```powershell
npm install -g .
```

Open the dashboard:

```powershell
deck
```

`account-dashboard` and `codex-account` also open Deck.

## First-time Codex setup

The dashboard uses a separate Codex home (`~/.codex-dashboard`) so signing in or switching accounts here does not change the standard Codex login used by other apps. Use `codex-isolated` for Codex CLI commands that should share this dashboard login.

**Sign in from the dashboard:** open `deck`, open the Usage tab, and press `O`. Enter a new account name, then complete Codex's official login flow. The dashboard saves and activates the login automatically. Each account gets its own Codex home at `~/.codex-dashboard/<name>`, with file-backed credentials enabled for the login command. Existing saved names are protected from overwriting.

For manual setup:

1. Open `~/.codex-dashboard/config.toml` (on Windows, `%USERPROFILE%\.codex-dashboard\config.toml`). Create the file if needed.
2. Add this line anywhere outside a `[section]` block:

   ```toml
   cli_auth_credentials_store = "file"
   ```

3. Log in to the isolated Codex home:

   ```powershell
   codex-isolated login
   ```

4. Save that login under a short name:

   ```powershell
   codex-account save personal
   ```

5. Give each additional account its own Codex home instead of logging out of the previous one. Codex logout can revoke refresh tokens held by saved copies. Example for macOS/Linux:

   ```sh
   profile=work
   profile_home="$HOME/.codex-dashboard/$profile"
   mkdir -p "$profile_home"
   printf 'cli_auth_credentials_store = "file"\n' > "$profile_home/config.toml"
   CODEX_HOME="$profile_home" codex-isolated login
   CODEX_HOME="$profile_home" codex-account save "$profile"
   ```

   In PowerShell, set `$env:CODEX_HOME` to `%USERPROFILE%\.codex-dashboard\work`, create that folder's `config.toml` with the same setting, then run `codex-isolated login` and `codex-account save work` before clearing `$env:CODEX_HOME`.

Use names containing only letters, numbers, dots, dashes, and underscores.

## Everyday use

Start the dashboard with `deck`. It opens in Sessions, with a compact usage panel for the active saved Codex account. Open Usage to see every saved account’s limits together or switch logins. Use PgUp/PgDn to scroll the Usage list when it exceeds the terminal height.

| Key | Action |
| --- | --- |
| Up/Down or J/K | Select an account |
| 1 / 2 / 3 | Open Sessions, Usage or OpenCode |
| Left/Right or Tab | Move between tabs |
| ? | Show all keys for the current tab |
| Enter | Switch accounts or resume the selected session |
| S | Search by title, folder or ID in Sessions |
| R | Refresh sessions and active usage in Sessions, or all accounts in Usage |
| L | Re-login to the selected Codex profile in Usage with the same account. This keeps your current account selected. Restart Codex sessions if you refreshed the active login. |
| O | Log in and save a new Codex account (Usage tab), or start OpenCode's normal login flow (OpenCode tab) |
| A | Save the currently active login under a new name |
| D | Delete the selected saved profile: Y confirms, N / Esc cancels |
| Q | Quit |

For a regular switch with Enter, close running Codex sessions before switching accounts. Launch new sessions with `codex-isolated` or pick a session in the dashboard after switching. OpenCode V2 switches through its background service; no restart is needed. Switch between turns, not while a response is running.

### Switch & Resume in Herdr (experimental)

Use the default `~/.codex-dashboard` on Windows or macOS. Start agents with the updated `codex-isolated` or Deck session picker. Windows needs Node with `node:sqlite`. Mac needs the Heeler Chat hook described below. Run Deck in a separate tab.

1. Save drafts and close other clients using this home, including clients outside Herdr. Deck can only check local managed launchers and recognizable Codex terminals in the local Herdr core.
2. Open Usage and highlight an authorized saved Codex login with quota. Press **B**. Working, blocked, unidentified or unverified agents prevent the batch. After they finish, try B again.
3. Use the arrows and Space to select tabs to reopen. A toggles all. Enter reviews, Esc backs out and Y confirms. **All listed agents exit**, including unchecked ones. Leave the terminals alone while switching.
4. Deck rechecks quota and tabs, requests `/exit` through Herdr with an idle condition, waits for exit, rechecks quota and changes the shared login once. The selected launchers resume their exact thread IDs with the recorded folder. No task prompt is replayed. Per-launch overrides are not replayed either.

Older launchers and already closed terminals cannot participate. The regular Enter switch remains a separate manual action. Usage numbers can change, and cross-account access to a thread depends on Codex and the workspace. Herdr status and exit requests are separate operations, so avoid other switches, queued input and new work during the batch.

If a switch stops partway through, some agents may already have exited. Check Usage and the original terminals before doing anything else. Deck does not retry or roll back automatically. `~/.codex-dashboard/deck-tabs/last.json` holds the last plan's terminal addresses, thread IDs, folders and selections. Resume only missing threads in their original shell with `codex-isolated resume --cd "<folder>" -- <thread-id>`. A timeout means unverified. After a crash, only clear a leftover `deck-tabs/switch` file after confirming its owner and the batch are no longer running.

`codex-isolated` starts interactive Codex sessions with `--no-daemon` so they don't reuse the shared background server. If your Codex version doesn't support that flag, update Codex before launching an isolated session. Commands like `codex-isolated login` are unchanged.

You can also use the Codex commands directly:

```powershell
codex-account list
codex-account switch personal
codex-account limits
codex-account limits work
codex-account delete work --force
codex-account paths
```

## Shared sessions and resources

All dashboard accounts run in one Codex home, normally `~/.codex-dashboard`.
Use the **Sessions** tab or run:

```powershell
deck resume
```

The dashboard lists saved and archived conversations in that home across accounts and working directories. Press **S** to search. Press **Enter** to continue with the active account. Selecting an archived conversation restores it before opening it. Use the dashboard picker for cross-account history. Codex's in-session `/resume` picker applies its own account filter.

Run `account-dashboard resources` to see the paths used for skills and global instructions. Run `account-dashboard resources init` to create setup directories and an empty `AGENTS.md` if needed. Existing content is preserved. Put personal skills in `~/.agents/skills` or put dashboard-specific skills in the displayed Codex home skills directory. Put the global instructions shared by dashboard accounts in the displayed `AGENTS.md`.

On Windows, the same commands work in PowerShell and the default paths are under `%USERPROFILE%`. For a custom dashboard home, set `$env:CODEX_HOME` to its directory before running the dashboard and `codex-isolated`.

## Heeler on macOS

For Heeler Chat in Herdr, use the default isolated home (`~/.codex-dashboard`), Node with `process.execve`, `hc` at `~/.local/bin/hc`, and `jq` at `/usr/bin/jq`. Deck and `codex-isolated` keep interactive Codex in the foreground with `--no-daemon`.

To link conversations automatically, review the files under [integrations/heeler](integrations/heeler) and run these commands from the repository root.

```sh
mkdir -p "$HOME/.codex-dashboard"
cp -n integrations/heeler/heeler-chat.sh integrations/heeler/hooks.json "$HOME/.codex-dashboard/"
```

The copy skips existing files. If you already have a hooks file, merge the example's `SessionStart` entry into it once. Start `codex-isolated`, review and trust the hook in `/hooks`, then restart or resume through Deck.

The hook checks that the foreground Codex process holds the session lock before setting the terminal's `heeler.chat` label. It does nothing outside Herdr. To disable it, remove just that entry from the isolated profile's hooks file.

## Usage limits

The Codex tab can show each saved account's remaining usage, meter, and reset time. Refreshing limits makes a read-only request to Codex's usage service for that specific saved account. When an access token is expiring or rejected, the dashboard uses Codex's OAuth refresh token and saves any rotated tokens back to that profile.

Usage results are shown only in the terminal and never written to disk. If a profile's refresh token itself is expired or revoked, sign in again using that profile's `CODEX_HOME`, then replace the saved profile. Avoid logging out of another profile to do this; use a separate home for each account as shown above:

```powershell
codex-account save personal --force
```

The usage endpoint is internal and may change. The dashboard never guesses quota data when the service does not return it.

## OpenCode tab

The OpenCode tab requires OpenCode V2. It reads the active OpenAI credential from the OpenCode service using `opencode api` and lists profiles saved in OpenCode's local account folder. It shows only saved/active state—never made-up quota data.

Use the dashboard's OpenCode tab to set up, save, switch, and delete those profiles. Press `O` to start OpenCode's own `auth login` flow; after it finishes, press `A` to save the new login under an account name. New profiles store a credential ID, not a copy of the tokens. Enter activates that credential through the service without restarting OpenCode.

Existing V1 profiles still work: switching reuses a matching V2 credential or imports the legacy credentials once. The original profile data is preserved and linked to its V2 credential so future switches use the service's refreshed tokens. Deleting a dashboard profile only removes the local profile; it does not log out or delete the service credential. If a service credential has been removed, log in again and save a new profile. API failures are reported rather than falling back to editing `auth.json`.

## Where credentials are stored

On Windows, `~` means `%USERPROFILE%`.

| Purpose | Default location |
| --- | --- |
| Active dashboard Codex login | `~/.codex-dashboard/auth.json` |
| Additional isolated Codex homes | `~/.codex-dashboard/<name>/auth.json` |
| Saved Codex profiles | `~/.codex-account/accounts/<name>/auth.json` |
| Active OpenCode login | OpenCode V2 service credential store (via `opencode api`) |
| Saved OpenCode profiles | `~/.local/share/opencode/accounts/<name>.json` |

The exact paths can differ if you use environment variables such as `CODEX_HOME`, `CODEX_ACCOUNT_HOME`, `XDG_DATA_HOME`, or `OPENCODE_ACCOUNT_HOME`. `OPENCODE_AUTH_FILE` is no longer used: OpenCode V2 credentials come from the service. Run this to check Codex paths:

```powershell
codex-account paths
```

The standard Codex home (`~/.codex`) is left alone. Dashboard credentials are stored separately in the locations above. These files contain plaintext credentials, just like Codex's file-backed login. Do not commit, share, upload, or sync them. Keep them outside this repository.

## Safety notes

- Codex and OpenCode authentication remain separate.
- Dashboard login launches the official CLI's login flow. Limits refreshes can renew saved OAuth tokens and persist rotated credentials to the saved profile.
- Credentials are never printed or logged during a limits refresh.
- Existing profiles require `--force` to overwrite; deletion requires `--force` in the command-line interface.
- Account names are restricted to prevent path traversal.

## Development

```powershell
npm test
```

The test suite uses synthetic credentials in a temporary directory and does not inspect your real login files.

## License

MIT
