// Starts the user's own shell, with their rc files, plus hooks that report when a command
// starts and finishes and where it ended up. Supports zsh and bash; anything else falls back.

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Hooks run after the user's rc files, so they still work whatever those files set up.
// Keys typed while a command ran that it never read would otherwise wait in the terminal and
// join the front of the next command; before saying it finished, the shell hands them back (T).
// A key can still be on its way, so the shell first asks for an ack (K) and reads up to it: the
// app holds the keys that come after (shellSessions.cjs), so none reach the line editor.
// Each shell reads them its own way into $typed; they go as hex, which no marker can be made of.
const ACK = "\x1b]133;K\x07";
const ASK_ACK = `printf '\\e]133;K;%s\\a' "$_tm_token"`;
const REPORT_TYPEAHEAD = `[[ -n $typed ]] && printf '\\e]133;T;%s;%s\\a' "$_tm_token" "$(printf %s "$typed" | od -An -tx1 | tr -d ' \\n')"`;
const ZSH_HOOKS = `
typeset -g _tm_token="$TERMEEDOR_TOKEN"
ZDOTDIR="$_tm_user_zdotdir"
unset TERMEEDOR_TOKEN TERMEEDOR_ZDOTDIR TERMEEDOR_USER_ZDOTDIR TERMEEDOR_PID _tm_user_zdotdir
_tm_typeahead() {
  local key typed=
  ${ASK_ACK}
  while read -r -s -t 1 -k 1 key 2>/dev/null; do
    typed+=$key
    [[ $typed == *$'\\e]133;K\\a' ]] && { typed=\${typed%$'\\e]133;K\\a'}; break; }
  done
  ${REPORT_TYPEAHEAD}
}
_tm_precmd() {
  local code=$?
  _tm_typeahead
  printf '\\e]133;D;%s;%s;%s\\a\\e]133;A;%s;%s\\a' "$_tm_token" "$code" "$PWD" "$_tm_token" "$PATH"
}
_tm_preexec() { printf '\\e]133;C;%s\\a' "$_tm_token"; }
precmd_functions=(_tm_precmd $precmd_functions)
preexec_functions+=(_tm_preexec)
unsetopt PROMPT_SP PROMPT_CR # these draw before the finish marker, so they would land in the output
`;

// A shell can replace itself with a new one (`exec zsh`, which is what `omz reload` and `omz update`
// do). The new one reads its startup files from the environment's ZDOTDIR, which by then is the
// user's, so it would come up without the hooks and never say that the command finished. So
// `exec` passes on what the new shell needs to start as this one did, to that process only: an
// alias, since only the words before a command set its environment, and a function would undo the
// redirections of an `exec` that has no command. The alias is made before the user's files so that
// their functions get it. The process it replaces may not be the tab's shell (a subshell's, or a
// script's), which TERMEEDOR_PID tells: such a shell gets the user's files and nothing from here.
const ZSH_REPLACED = `if [[ -n $TERMEEDOR_PID && ( $TERMEEDOR_PID != $$ || ! -o interactive ) ]]; then
  if [[ -n $TERMEEDOR_USER_ZDOTDIR ]]; then ZDOTDIR="$TERMEEDOR_USER_ZDOTDIR"; else unset ZDOTDIR; fi
  unset TERMEEDOR_TOKEN TERMEEDOR_ZDOTDIR TERMEEDOR_USER_ZDOTDIR TERMEEDOR_PID
  [[ -r "\${ZDOTDIR:-$HOME}/.zshenv" ]] && . "\${ZDOTDIR:-$HOME}/.zshenv"
  return
fi
typeset -g _tm_dir="$TERMEEDOR_ZDOTDIR"
alias exec='TERMEEDOR_PID=$$ TERMEEDOR_TOKEN="\${_tm_token:-$TERMEEDOR_TOKEN}" TERMEEDOR_ZDOTDIR="$_tm_dir" TERMEEDOR_USER_ZDOTDIR="$ZDOTDIR" ZDOTDIR="$_tm_dir" exec'
`;

// Each startup file runs the user's file of the same name, keeping ZDOTDIR pointed here
// so that zsh goes on to read the next one from this folder. Ctrl+C cuts the user's file short;
// zsh would then skip every file left, the hooks with them, so the interrupt is cleared (zsh 5.1).
const zshStartupFile = (name, after = "", before = "") => `${before}_tm_user_zdotdir="\${_tm_user_zdotdir:-\${TERMEEDOR_USER_ZDOTDIR:-$HOME}}"
ZDOTDIR="$_tm_user_zdotdir"
# The system's zshrc names the history file after ZDOTDIR while it points here, to a folder that
# is deleted when the app quits. It goes where it would have gone without us.
[[ $HISTFILE == "$TERMEEDOR_ZDOTDIR"/* ]] && HISTFILE="$ZDOTDIR/\${HISTFILE:t}"
{
  [[ -r "$ZDOTDIR/${name}" ]] && . "$ZDOTDIR/${name}"
} always {
  TRY_BLOCK_INTERRUPT=0
  _tm_user_zdotdir="$ZDOTDIR"
  ZDOTDIR="$TERMEEDOR_ZDOTDIR"
}
${after}`;

const BASH_RC = `
if [ -r /etc/profile ]; then . /etc/profile; fi
if [ -r ~/.bash_profile ]; then . ~/.bash_profile
elif [ -r ~/.bash_login ]; then . ~/.bash_login
elif [ -r ~/.profile ]; then . ~/.profile
elif [ -r ~/.bashrc ]; then . ~/.bashrc
fi
_tm_token="$TERMEEDOR_TOKEN"
unset TERMEEDOR_TOKEN
_tm_typeahead() {
  local key typed=
  ${ASK_ACK}
  while IFS= read -r -s -N 1 -t 1 key 2>/dev/null; do
    typed+=$key
    [[ $typed == *$'\\e]133;K\\a' ]] && { typed=\${typed%$'\\e]133;K\\a'}; break; }
  done
  ${REPORT_TYPEAHEAD}
}
_tm_precmd() {
  local code=$?
  _tm_typeahead
  printf '\\e]133;D;%s;%s;%s\\a\\e]133;A;%s;%s\\a' "$_tm_token" "$code" "$PWD" "$_tm_token" "$PATH"
}
PROMPT_COMMAND="_tm_precmd\${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
PS0=$'\\e]133;C;'"$_tm_token"$'\\a'
`;

let integrationDir = null;

/** Writes the files that are missing from a folder, making the folder if it is gone too. */
function writeMissing(dir, files) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) {
    // Never over one that is there: a shell may be reading it.
    try {
      fs.writeFileSync(path.join(dir, name), typeof content === "function" ? content() : content, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

/**
 * Hook files go in a private temp folder, one per app run. The system clears temp files that
 * nobody has read for days, even under an app that is still open, and a shell started without
 * them never says it is ready. So every start puts back the ones that are gone.
 */
function ensureIntegrationFiles() {
  integrationDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "termeedor-shell-"));
  // The hooks go last: a login shell's last file is .zlogin, any other's is .zshrc.
  writeMissing(integrationDir, {
    ".zshenv": zshStartupFile(".zshenv", "", ZSH_REPLACED),
    ".zprofile": zshStartupFile(".zprofile"),
    ".zshrc": zshStartupFile(".zshrc", '[[ -o login ]] || . "$TERMEEDOR_ZDOTDIR/hooks.zsh"\n'),
    ".zlogin": zshStartupFile(".zlogin", '. "$TERMEEDOR_ZDOTDIR/hooks.zsh"\n'),
    "hooks.zsh": ZSH_HOOKS,
    bashrc: BASH_RC,
  });
  return integrationDir;
}

function removeIntegrationFiles() {
  if (integrationDir) fs.rmSync(integrationDir, { recursive: true, force: true });
  integrationDir = null;
}

/** PS0, which marks a command starting, needs bash 4.4. macOS ships 3.2. */
function bashIsSupported(file) {
  const { stdout } = spawnSync(file, ["-c", "echo ${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"], { encoding: "utf8", timeout: 3000 });
  const [major, minor] = (stdout ?? "").trim().split(" ").map(Number);
  return major > 4 || (major === 4 && minor >= 4);
}

/** The shell to use: the given one if it is supported, otherwise zsh, then bash. */
function chooseShell(preferred = process.env.SHELL) {
  const usable = (file) => {
    if (!file || !path.isAbsolute(file) || !fs.existsSync(file)) return false;
    const name = path.basename(file);
    return name === "zsh" || (name === "bash" && bashIsSupported(file));
  };
  return [preferred, "/bin/zsh", "/usr/bin/zsh", "/bin/bash", "/usr/bin/bash"].find(usable) ?? null;
}

/** The hidden completion shell's startup files, in their own folder: it gets none of the command hooks. */
function ensureCompletionFiles() {
  const dir = path.join(ensureIntegrationFiles(), "completion");
  writeMissing(dir, {
    ".zshenv": zshStartupFile(".zshenv"),
    ".zprofile": zshStartupFile(".zprofile"),
    ".zshrc": zshStartupFile(".zshrc"),
    ".zlogin": zshStartupFile(".zlogin", '. "$TERMEEDOR_ZDOTDIR/hooks.zsh"\n'),
    "hooks.zsh": () => fs.readFileSync(path.join(__dirname, "zshCompletion.zsh"), "utf8"),
  });
  return dir;
}

/** The same shell as a tab's, with the same startup files, reporting to a socket instead of a terminal. */
function completionLaunch(shell, baseEnv, socketPath) {
  const dir = ensureCompletionFiles();
  const { file, args, env } = shellLaunch(shell, baseEnv);
  delete env.TERMEEDOR_TOKEN;
  Object.assign(env, {
    TERMEEDOR_ZDOTDIR: dir,
    ZDOTDIR: dir,
    TERMEEDOR_COMPLETE_SOCKET: socketPath,
    TERMEEDOR_COMPLETER: "1", // so that a startup file can skip what makes no sense here
    GIT_OPTIONAL_LOCKS: "0",
    DISABLE_AUTO_UPDATE: "true", // Oh My Zsh would ask, and no one could answer
  });
  return { file, args, env };
}

/** Short and private: a socket's path has a low length limit. */
const completionSocketPath = () => path.join(ensureIntegrationFiles(), `c${crypto.randomBytes(4).toString("hex")}`);

/** Everything needed to start a shell: { file, args, env, token }. */
function shellLaunch(shell, baseEnv = process.env) {
  const dir = ensureIntegrationFiles();
  const token = crypto.randomBytes(16).toString("hex");
  const env = { ...baseEnv };
  for (const name of Object.keys(env)) if (name.startsWith("ELECTRON_")) delete env[name];

  Object.assign(env, {
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "Termeedor",
    TERMEEDOR_TOKEN: token,
    // The output area already scrolls. A pager would just get in the way.
    PAGER: "cat",
    GIT_PAGER: "cat",
    LANG: baseEnv.LANG || "en_US.UTF-8", // apps opened from the Finder don't get one
  });

  delete env.TERMEEDOR_PID; // the app itself was started by a tab's `exec`: its shells are new ones

  if (path.basename(shell) === "zsh") {
    if (baseEnv.ZDOTDIR) env.TERMEEDOR_USER_ZDOTDIR = baseEnv.ZDOTDIR;
    env.TERMEEDOR_ZDOTDIR = dir;
    env.ZDOTDIR = dir;
    return { file: shell, args: ["-il"], env, token };
  }
  return { file: shell, args: ["--rcfile", path.join(dir, "bashrc"), "-i"], env, token };
}

module.exports = { ACK, chooseShell, completionLaunch, completionSocketPath, removeIntegrationFiles, shellLaunch };
